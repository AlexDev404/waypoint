// Runs and stores chats in the background service worker, so tasks keep going when
// the side panel closes and conversations survive restarts. Panels connect over a
// port named "panel" and only display state.
import type Anthropic from "@anthropic-ai/sdk";
import { describeError, makeClient } from "@/lib/anthropic";
import { loadSettings, sandboxConfigured, type PermissionMode, type Settings } from "@/lib/settings";
import { SandboxSession, sandboxOptions, sharedSession } from "@/sandbox/session";
import { deleteSandbox, describeSandboxError, makeDockerClient, uploadSandboxFile } from "@/sandbox/docker";
import { runAgent, type AgentEvents } from "@/agent/loop";
import type { PermissionDecision, PlanRequest, ToolContext } from "@/agent/tools";
import { setIndicator, TabSession } from "@/browser/page";
import { detachTabs } from "@/browser/cdp";
import {
  appendStream, fileKey, lastAssistant, titleFrom, uid, upsertTool, uploadKey, UPLOAD_DIR,
  type StagedUpload, type UserFile,
  type BgToPanel, type ChatSummary, type ChatView, type Item, type PanelToBg,
} from "@/shared/chat";

interface ChatRecord extends ChatView {
  history: Anthropic.MessageParam[];
  allowedDomains: string[];
  tabs: ReturnType<TabSession["toJSON"]> | null;
  /** Per-chat Docker sandbox ("sandboxes/<uid>"), if one was created. */
  sandboxName?: string | null;
}

interface Running {
  controller: AbortController;
  session: TabSession;
  allowed: Set<string>;
  resolvePermission?: (d: PermissionDecision) => void;
  resolvePlan?: (ok: boolean) => void;
}

const INDEX_KEY = "chats";
const recordKey = (id: string) => `chat:${id}`;
const MAX_CHATS = 50;
const RECENT_MS = 30 * 60 * 1000;

const cache = new Map<string, ChatRecord>();
const running = new Map<string, Running>();
const ports = new Map<chrome.runtime.Port, { chatId: string | null }>();

// ---------- storage ----------

async function index(): Promise<ChatSummary[]> {
  return ((await chrome.storage.local.get(INDEX_KEY))[INDEX_KEY] as ChatSummary[] | undefined) ?? [];
}

async function getChat(id: string): Promise<ChatRecord | null> {
  if (cache.has(id)) return cache.get(id)!;
  const rec = (await chrome.storage.local.get(recordKey(id)))[recordKey(id)] as ChatRecord | undefined;
  if (rec) cache.set(id, rec);
  return rec ?? null;
}

const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();

async function saveNow(rec: ChatRecord): Promise<void> {
  clearTimeout(saveTimers.get(rec.id));
  saveTimers.delete(rec.id);
  rec.updatedAt = Date.now();
  let list = (await index()).filter((c) => c.id !== rec.id);
  list.unshift({ id: rec.id, title: rec.title, updatedAt: rec.updatedAt, status: rec.status });
  const dropped = list.slice(MAX_CHATS);
  list = list.slice(0, MAX_CHATS);
  await chrome.storage.local.set({ [recordKey(rec.id)]: rec, [INDEX_KEY]: list });
  if (dropped.length) await chrome.storage.local.remove(dropped.map((c) => recordKey(c.id)));
  broadcastChats(list);
}

/** Debounced save for streaming updates. */
function saveSoon(rec: ChatRecord): void {
  if (saveTimers.has(rec.id)) return;
  saveTimers.set(rec.id, setTimeout(() => saveNow(rec), 1500));
}

function viewOf(rec: ChatRecord): ChatView {
  const { history: _h, allowedDomains: _a, tabs: _t, ...view } = rec;
  return view;
}

// ---------- broadcasting ----------

function post(port: chrome.runtime.Port, msg: BgToPanel) {
  try {
    port.postMessage(msg);
  } catch {
    ports.delete(port);
  }
}

function toViewers(chatId: string, msg: BgToPanel) {
  for (const [port, st] of ports) if (st.chatId === chatId) post(port, msg);
}

function broadcastChats(list: ChatSummary[]) {
  for (const port of ports.keys()) post(port, { type: "chats", chats: list });
}

// Streaming deltas are coalesced: changed items are flushed at most every 60 ms.
const dirty = new Map<string, Map<string, Item>>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
function itemChanged(chatId: string, item: Item) {
  if (!dirty.has(chatId)) dirty.set(chatId, new Map());
  dirty.get(chatId)!.set(item.id, item);
  flushTimer ??= setTimeout(() => {
    flushTimer = null;
    for (const [cid, items] of dirty) for (const it of items.values()) toViewers(cid, { type: "item", chatId: cid, item: it });
    dirty.clear();
  }, 60);
}

function meta(rec: ChatRecord, patch: Partial<Omit<ChatView, "items" | "id">>) {
  Object.assign(rec, patch);
  toViewers(rec.id, { type: "meta", chatId: rec.id, patch });
}

function addItem(rec: ChatRecord, item: Item) {
  rec.items.push(item);
  itemChanged(rec.id, item);
}

// ---------- keepalive while tasks run ----------

let keepalive: ReturnType<typeof setInterval> | null = null;
function updateKeepalive() {
  if (running.size && !keepalive) keepalive = setInterval(() => chrome.runtime.getPlatformInfo(), 20_000);
  if (!running.size && keepalive) {
    clearInterval(keepalive);
    keepalive = null;
  }
}

// ---------- running a turn ----------

// ---------- file uploads ----------

const safeName = (n: string) => n.replace(/[\/\\\0]/g, "_").replace(/^\.+$/, "_").trim().slice(0, 200) || "file";

/** "report.csv" → "report (1).csv" if taken. */
function uniqueName(name: string, taken: Set<string>): string {
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let i = 1; ; i++) if (!taken.has(`${stem} (${i})${ext}`)) return `${stem} (${i})${ext}`;
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Upload staged files into the sandbox's upload folder, updating the message's file chips. */
async function uploadFiles(rec: ChatRecord, item: Extract<Item, { role: "user" }>, uploads: StagedUpload[], sandbox: SandboxSession | undefined) {
  const files = item.files ?? [];
  const fail = (error: string) => {
    for (const f of files) if (f.status === "uploading") Object.assign(f, { status: "failed", error });
    itemChanged(rec.id, item);
  };
  try {
    if (!sandbox) return fail("Docker sandboxes aren't set up (Settings → Docker sandboxes).");
    const sbx = await sandbox.get();
    const dir = UPLOAD_DIR;
    const listed = await sbx.run(["sh", "-c", 'mkdir -p "$1" && ls -1A "$1"', "sh", dir]);
    const taken = new Set(listed.stdout.split("\n").filter(Boolean));
    for (let i = 0; i < uploads.length; i++) {
      const u = uploads[i];
      const f = files[i];
      try {
        const stored = (await chrome.storage.local.get(uploadKey(u.id)))[uploadKey(u.id)] as { base64: string } | undefined;
        if (!stored) throw new Error("The file's data was not found.");
        const name = uniqueName(safeName(u.name), taken);
        taken.add(name);
        const path = `${dir}/${name}`;
        await uploadSandboxFile(sandbox.client, sbx, path, base64ToBytes(stored.base64));
        Object.assign(f, { status: "uploaded", path, name });
      } catch (e) {
        Object.assign(f, { status: "failed", error: describeSandboxError(e) });
      }
      itemChanged(rec.id, item);
    }
  } catch (e) {
    fail(describeSandboxError(e));
  } finally {
    await chrome.storage.local.remove(uploads.map((u) => uploadKey(u.id)));
    saveSoon(rec);
  }
}

const formatBytes = (n: number) => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`);

/** The user's turn as the model sees it: their text plus a list of what they uploaded. */
function userContent(text: string, files: UserFile[] | undefined): string {
  if (!files?.length) return text;
  const ok = files.filter((f) => f.status === "uploaded");
  const failed = files.filter((f) => f.status === "failed");
  const lines = [
    ...ok.map((f) => `- ${f.path} (${formatBytes(f.size)}, ${f.mime || "unknown type"})`),
    ...failed.map((f) => `- ${f.name}: upload failed (${f.error ?? "unknown error"})`),
  ];
  const note = `<user_uploads>\nThe user uploaded ${files.length} file${files.length === 1 ? "" : "s"} with this message${ok.length ? ` into the Docker sandbox at ${UPLOAD_DIR}/` : ""}:\n${lines.join("\n")}\n</user_uploads>`;
  return text.trim() ? `${text}\n\n${note}` : `(The user sent files without a message.)\n\n${note}`;
}

async function startRun(rec: ChatRecord, text: string, tabId: number, opts: { uploads?: StagedUpload[]; files?: UserFile[] } = {}) {
  const settings = await loadSettings();
  const session = rec.tabs ? TabSession.restore(rec.tabs) : new TabSession(tabId);
  if (!session.has(tabId)) await session.add(tabId);
  await session.group();
  rec.tabs = session.toJSON();

  const files: UserFile[] | undefined =
    opts.files?.map((f) => ({ ...f })) ?? opts.uploads?.map((u) => ({ name: u.name, size: u.size, mime: u.mime, status: "uploading" as const }));
  const userItem: Extract<Item, { role: "user" }> = { id: uid(), role: "user", text, ...(files?.length ? { files } : {}) };
  addItem(rec, userItem);
  if (rec.title === "New chat") rec.title = titleFrom(text.trim() || files?.map((f) => f.name).join(", ") || "Files");

  const run: Running = { controller: new AbortController(), session, allowed: new Set(rec.allowedDomains) };
  running.set(rec.id, run);
  updateKeepalive();
  meta(rec, { status: "running", title: rec.title });
  await saveNow(rec);

  for (const t of await session.list()) await setIndicator(t.tabId, true);

  // A sandbox misconfiguration shouldn't block the task: note it and continue without one.
  let sandbox: SandboxSession | undefined;
  try {
    sandbox = sandboxFor(rec, settings);
  } catch (e) {
    addItem(rec, { id: uid(), role: "notice", tone: "error", text: `Docker sandbox unavailable: ${describeSandboxError(e)}` });
  }

  // Attached files go into the sandbox before the agent starts, so it can use them right away.
  if (opts.uploads?.length) await uploadFiles(rec, userItem, opts.uploads, sandbox);
  rec.history.push({ role: "user", content: userContent(text, userItem.files) });

  const ctx: ToolContext = {
    tabs: session,
    get mode() {
      return rec.mode;
    },
    allowedDomains: run.allowed,
    signal: run.controller.signal,
    sandbox,
    shareFile: async ({ name, mime, base64, description }) => {
      const id = uid();
      await chrome.storage.local.set({ [fileKey(id)]: { name, mime, base64 } });
      const { item } = lastAssistant(rec.items);
      item.parts.push({ kind: "file", file: { id, name, mime, size: Math.round((base64.length * 3) / 4), description } });
      itemChanged(rec.id, item);
      saveSoon(rec);
    },
    setTodos: (todos) => {
      meta(rec, { todos });
      saveSoon(rec);
    },
    askPermission: (req) =>
      new Promise((resolve) => {
        run.resolvePermission = (d) => {
          run.resolvePermission = undefined;
          meta(rec, { permission: null });
          resolve(d);
        };
        run.controller.signal.addEventListener("abort", () => run.resolvePermission?.("deny"), { once: true });
        meta(rec, { permission: req });
        saveSoon(rec);
      }),
    askPlanApproval: (plan: PlanRequest) =>
      new Promise((resolve) => {
        run.resolvePlan = (ok) => {
          run.resolvePlan = undefined;
          meta(rec, { plan: null });
          resolve(ok);
        };
        run.controller.signal.addEventListener("abort", () => run.resolvePlan?.(false), { once: true });
        meta(rec, { plan });
        saveSoon(rec);
      }),
  };

  const events: AgentEvents = {
    onTurnStart: () => {},
    onText: (d) => {
      itemChanged(rec.id, appendStream(rec.items, "text", d));
      saveSoon(rec);
    },
    onThinking: (d) => itemChanged(rec.id, appendStream(rec.items, "thinking", d)),
    onToolStart: (call) => itemChanged(rec.id, upsertTool(rec.items, call)),
    onToolEnd: (call) => {
      itemChanged(rec.id, upsertTool(rec.items, call));
      rec.tabs = session.toJSON();
      saveSoon(rec);
    },
    onStop: (reason, detail) => {
      const notes: Record<string, string> = {
        refusal: `Claude declined this request.${detail ? ` ${detail}` : ""}`,
        cancelled: "Stopped.",
        max_tokens: detail ?? "The reply hit the output token limit (raise Max tokens in Settings).",
      };
      if (notes[reason]) addItem(rec, { id: uid(), role: "notice", tone: reason === "cancelled" ? "info" : "error", text: notes[reason] });
    },
  };

  try {
    await runAgent({ client: makeClient(settings), settings, model: settings.model, history: rec.history, ctx, events });
  } catch (err) {
    addItem(rec, { id: uid(), role: "notice", tone: "error", text: describeError(err) });
  } finally {
    running.delete(rec.id);
    updateKeepalive();
    rec.allowedDomains = [...run.allowed];
    rec.tabs = session.toJSON();
    if (ctx.sandbox && settings.sandboxScope === "chat" && settings.sandboxDeleteAfterTask && rec.sandboxName) {
      await ctx.sandbox.destroy().catch((e) => addItem(rec, { id: uid(), role: "notice", tone: "error", text: `Couldn't delete the sandbox: ${describeSandboxError(e)}` }));
    }
    meta(rec, { status: "idle", permission: null, plan: null });
    await saveNow(rec);
    const ids = session.ids();
    for (const id of ids) await setIndicator(id, false);
    await detachTabs(ids);
  }
}

/** The sandbox session for a chat: shared, per-chat, or none. */
function sandboxFor(rec: ChatRecord, s: Settings): SandboxSession | undefined {
  if (!sandboxConfigured(s)) return undefined;
  if (s.sandboxScope === "shared") return sharedSession(s);
  return new SandboxSession(makeDockerClient(s), sandboxOptions(s, rec.id), {
    load: async () => rec.sandboxName ?? null,
    save: async (name) => {
      rec.sandboxName = name;
      await saveNow(rec);
    },
  });
}

function newRecord(mode: PermissionMode): ChatRecord {
  return {
    id: uid(), title: "New chat", updatedAt: Date.now(), status: "idle", mode,
    items: [], todos: [], permission: null, plan: null,
    history: [], allowedDomains: [], tabs: null,
  };
}

// ---------- panel messages ----------

async function onPanelMessage(port: chrome.runtime.Port, msg: PanelToBg) {
  const state = ports.get(port);
  if (!state) return;
  switch (msg.type) {
    case "open": {
      let id = msg.chatId;
      if (!id) {
        // Reopening the panel: resume the latest chat if it's running or recent.
        const latest = (await index())[0];
        if (latest && (latest.status === "running" || Date.now() - latest.updatedAt < RECENT_MS)) id = latest.id;
      }
      const rec = id ? await getChat(id) : null;
      state.chatId = rec?.id ?? null;
      post(port, { type: "chats", chats: await index() });
      post(port, { type: "chat", chat: rec ? viewOf(rec) : null });
      return;
    }
    case "new":
      state.chatId = null;
      post(port, { type: "chat", chat: null });
      return;
    case "send": {
      let rec = msg.chatId ? await getChat(msg.chatId) : null;
      if (!rec) {
        rec = newRecord(msg.mode);
        cache.set(rec.id, rec);
      }
      if (running.has(rec.id)) return;
      rec.mode = msg.mode;
      state.chatId = rec.id;
      post(port, { type: "chat", chat: viewOf(rec) });
      startRun(rec, msg.text, msg.tabId, { uploads: msg.uploads });
      return;
    }
    case "stop":
      running.get(msg.chatId)?.controller.abort();
      return;
    case "regenerate": {
      const rec = await getChat(msg.chatId);
      if (!rec || running.has(rec.id)) return;
      // The last message the user typed: in items, and in history (a user message without tool results).
      const itemIdx = rec.items.map((it) => it.role).lastIndexOf("user");
      const histIdx = rec.history.findLastIndex(
        (m) => m.role === "user" && (typeof m.content === "string" || !m.content.some((b) => b.type === "tool_result")),
      );
      if (itemIdx < 0 || histIdx < 0) return;
      const { text, files } = rec.items[itemIdx] as Extract<Item, { role: "user" }>;
      // Files shared by the replaced reply go with it.
      const dropped = rec.items.slice(itemIdx).flatMap((it) => (it.role === "assistant" ? it.parts.flatMap((p) => (p.kind === "file" ? [fileKey(p.file.id)] : [])) : []));
      if (dropped.length) await chrome.storage.local.remove(dropped);
      rec.items = rec.items.slice(0, itemIdx);
      rec.history = rec.history.slice(0, histIdx);
      rec.mode = msg.mode;
      state.chatId = rec.id;
      post(port, { type: "chat", chat: viewOf(rec) });
      // Files already in the sandbox are listed again, not re-uploaded.
      startRun(rec, text, msg.tabId, { files: files?.filter((f) => f.status === "uploaded") });
      return;
    }
    case "mode": {
      if (!msg.chatId) return;
      const rec = await getChat(msg.chatId);
      if (rec) {
        meta(rec, { mode: msg.mode });
        saveSoon(rec);
      }
      return;
    }
    case "permission":
      running.get(msg.chatId)?.resolvePermission?.(msg.decision);
      return;
    case "plan":
      running.get(msg.chatId)?.resolvePlan?.(msg.approved);
      return;
    case "delete": {
      running.get(msg.chatId)?.controller.abort();
      // A per-chat sandbox goes with its chat (the shared one is managed in Settings).
      const doomed = await getChat(msg.chatId);
      if (doomed?.sandboxName) {
        const s = await loadSettings();
        if (s.dockerId && s.dockerPat) deleteSandbox(makeDockerClient(s), doomed.sandboxName).catch(() => {});
      }
      const fileIds = (doomed?.items ?? []).flatMap((it) => (it.role === "assistant" ? it.parts.flatMap((p) => (p.kind === "file" ? [fileKey(p.file.id)] : [])) : []));
      if (fileIds.length) await chrome.storage.local.remove(fileIds);
      cache.delete(msg.chatId);
      const list = (await index()).filter((c) => c.id !== msg.chatId);
      await chrome.storage.local.set({ [INDEX_KEY]: list });
      await chrome.storage.local.remove(recordKey(msg.chatId));
      for (const [p, st] of ports) {
        if (st.chatId === msg.chatId) {
          st.chatId = null;
          post(p, { type: "chat", chat: null });
        }
      }
      broadcastChats(list);
      return;
    }
  }
}

// ---------- wiring ----------

export function installHost(): void {
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== "panel") return;
    ports.set(port, { chatId: null });
    port.onMessage.addListener((m) => onPanelMessage(port, m as PanelToBg));
    port.onDisconnect.addListener(() => ports.delete(port));
  });

  // "Stop" on the page overlay stops whichever task is using that tab.
  chrome.runtime.onMessage.addListener((msg, sender) => {
    if (msg?.type !== "stop-from-page" || sender.tab?.id === undefined) return;
    for (const run of running.values()) if (run.session.has(sender.tab.id)) run.controller.abort();
  });

  // Navigation wipes the overlay; put it back on tabs a task is using.
  chrome.tabs.onUpdated.addListener((tabId, info) => {
    if (info.status !== "complete") return;
    for (const run of running.values()) if (run.session.has(tabId)) setIndicator(tabId, true);
  });

  // A worker restart (browser restart, update) kills in-flight tasks: mark them interrupted.
  (async () => {
    const list = await index();
    for (const c of list.filter((x) => x.status === "running")) {
      const rec = await getChat(c.id);
      if (!rec || running.has(rec.id)) continue;
      rec.status = "interrupted";
      rec.permission = null;
      rec.plan = null;
      rec.items.push({ id: uid(), role: "notice", tone: "error", text: "This task was interrupted because the browser or extension restarted. Send a message to continue." });
      await saveNow(rec);
    }
  })();
}
