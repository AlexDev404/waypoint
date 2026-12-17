import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDownIcon, ArrowUpIcon, HistoryIcon, PaperclipIcon, RotateCcwIcon, SettingsIcon, SquareIcon, SquarePenIcon, Trash2Icon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ModelPicker } from "./model-picker";
import { Textarea } from "@/components/ui/textarea";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { listModels, type ModelInfo } from "@/lib/anthropic";
import { sandboxConfigured, type PermissionMode } from "@/lib/settings";
import { uploadKey, uid, type RecoverAction, type StagedUpload } from "@/shared/chat";
import { useSettings } from "@/lib/use-settings";
import { modelDisplayName } from "@/agent/system";
import prompts from "@/prompts/prompts.json";
import { AssistantMessage, EmptyState, FileChip, Notice, PermissionCard, PlanCard, SetupNeeded, TodoCard, UserMessage, type ChipSet } from "./parts";
import { useChat } from "./use-chat";

const CHIPS = (prompts as { chips: Record<string, ChipSet> }).chips;

function chipsFor(url: string | undefined): ChipSet | null {
  if (!url) return null;
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    const key = Object.keys(CHIPS).find((d) => host === d || host.endsWith(`.${d}`));
    return key ? CHIPS[key] : null;
  } catch {
    return null;
  }
}

async function activeTab(): Promise<chrome.tabs.Tab | undefined> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function ago(ts: number): string {
  const m = Math.round((Date.now() - ts) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}

const INPUT_HISTORY_KEY = "inputHistory";

export function App() {
  const [settings, saveSettings] = useSettings();
  const { chat, chats, post } = useChat();
  const [input, setInput] = useState("");
  const [attachments, setAttachments] = useState<StagedUpload[]>([]);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  // Up/Down arrow recall of sent messages (oldest first), persisted across sessions.
  const [sent, setSent] = useState<string[]>([]);
  const browse = useRef<{ index: number; draft: string } | null>(null);
  useEffect(() => {
    chrome.storage.local.get(INPUT_HISTORY_KEY).then((r) => setSent((r[INPUT_HISTORY_KEY] as string[] | undefined) ?? []));
  }, []);

  function remember(text: string) {
    const max = Math.max(0, settings?.inputHistorySize ?? 50);
    const next = [...sent.filter((t) => t !== text), text].slice(-max);
    setSent(next);
    chrome.storage.local.set({ [INPUT_HISTORY_KEY]: next });
  }

  /** Up on the first line / Down on the last line step through sent messages. */
  function recall(e: React.KeyboardEvent<HTMLTextAreaElement>): boolean {
    const el = e.currentTarget;
    const before = el.value.slice(0, el.selectionStart);
    const after = el.value.slice(el.selectionEnd);
    if (e.key === "ArrowUp" && !before.includes("\n") && sent.length && (el.value === "" || browse.current)) {
      const cur = browse.current ?? { index: sent.length, draft: el.value };
      if (cur.index === 0) return true;
      browse.current = { ...cur, index: cur.index - 1 };
      setInput(sent[cur.index - 1]);
      return true;
    }
    if (e.key === "ArrowDown" && !after.includes("\n") && browse.current) {
      const cur = browse.current;
      if (cur.index >= sent.length - 1) {
        browse.current = null;
        setInput(cur.draft);
      } else {
        browse.current = { ...cur, index: cur.index + 1 };
        setInput(sent[cur.index + 1]);
      }
      return true;
    }
    return false;
  }
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [draftMode, setDraftMode] = useState<PermissionMode>("ask");
  const [chips, setChips] = useState<ChipSet | null>(null);
  const bottom = useRef<HTMLDivElement>(null);
  // Follow new content only while the user is at the bottom; scrolling up stops it.
  const pinned = useRef(true);
  const [showJump, setShowJump] = useState(false);
  // The chat's scrolling element: the viewport that contains the bottom marker.
  const viewport = () => bottom.current?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? null;
  const toBottom = (smooth = false) => {
    pinned.current = true;
    setShowJump(false);
    const v = viewport();
    // Animate only when visible: a hidden page doesn't draw frames, so a smooth scroll wouldn't move.
    if (v) v.scrollTo({ top: v.scrollHeight, behavior: smooth && document.visibilityState === "visible" ? "smooth" : "auto" });
  };

  const running = chat?.status === "running";
  const mode = chat?.mode ?? draftMode;

  useEffect(() => {
    if (settings) setDraftMode(settings.permissionMode);
  }, [settings?.permissionMode]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!settings?.apiKey) return;
    listModels(settings).then(setModels).catch(() => setModels([]));
  }, [settings?.apiKey, settings?.baseUrl]); // eslint-disable-line react-hooks/exhaustive-deps

  // Suggestion chips follow the active tab.
  useEffect(() => {
    const refresh = () => {
      activeTab().then((t) => setChips(chipsFor(t?.url)));
    };
    const onUpdated = (_id: number, info: { url?: string }) => {
      if (info.url) refresh();
    };
    refresh();
    chrome.tabs.onActivated.addListener(refresh);
    chrome.tabs.onUpdated.addListener(onUpdated);
    return () => {
      chrome.tabs.onActivated.removeListener(refresh);
      chrome.tabs.onUpdated.removeListener(onUpdated);
    };
  }, []);

  // Track whether the user is at the bottom. Scroll events don't bubble and don't reach React
  // handlers on the ScrollArea, so listen on the document in the capture phase.
  useEffect(() => {
    const onScroll = (e: Event) => {
      const v = viewport();
      if (!v || e.target !== v) return; // code blocks and previews scroll too
      const atBottom = v.scrollHeight - v.scrollTop - v.clientHeight < 80;
      pinned.current = atBottom;
      setShowJump(!atBottom);
    };
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => document.removeEventListener("scroll", onScroll, { capture: true });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // New content: keep following only if the user hasn't scrolled up.
  useEffect(() => {
    if (pinned.current) bottom.current?.scrollIntoView({ block: "end" });
  }, [chat?.items, chat?.permission, chat?.plan, chat?.todos]);

  // Opening another chat starts at its latest message.
  useEffect(() => {
    requestAnimationFrame(() => toBottom());
  }, [chat?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const modelOptions = useMemo(() => {
    const list = models.length ? models : settings ? [{ id: settings.model, name: settings.model }] : [];
    return list.map((m) => ({ value: m.id, label: m.name !== m.id ? m.name : modelDisplayName(m.id) }));
  }, [models, settings]);

  async function editMessage(itemId: string, text: string) {
    if (!chat) return;
    const tab = await activeTab();
    if (!tab?.id) return;
    post({ type: "edit", chatId: chat.id, itemId, text, tabId: tab.id, mode });
  }

  async function recover(noticeId: string, action: RecoverAction) {
    if (!chat) return;
    const tab = await activeTab();
    if (!tab?.id) return;
    post({ type: "recover", chatId: chat.id, noticeId, action, tabId: tab.id, mode });
  }

  async function regenerate() {
    if (!chat) return;
    const tab = await activeTab();
    if (!tab?.id) return;
    post({ type: "regenerate", chatId: chat.id, tabId: tab.id, mode });
  }

  // Attached files are staged in storage right away (the worker uploads them on send).
  async function attach(list: FileList | File[]) {
    const staged: StagedUpload[] = [];
    for (const file of Array.from(list)) {
      const base64 = await new Promise<string>((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ""));
        r.onerror = () => reject(r.error);
        r.readAsDataURL(file);
      });
      const up: StagedUpload = { id: uid(), name: file.name || "pasted-file", size: file.size, mime: file.type || "application/octet-stream" };
      await chrome.storage.local.set({ [uploadKey(up.id)]: { base64 } });
      staged.push(up);
    }
    setAttachments((a) => [...a, ...staged]);
  }

  function unattach(id: string) {
    chrome.storage.local.remove(uploadKey(id));
    setAttachments((a) => a.filter((u) => u.id !== id));
  }

  async function send(text: string) {
    if ((!text.trim() && attachments.length === 0) || running) return;
    const tab = await activeTab();
    if (tab?.id === undefined) return;
    setInput("");
    browse.current = null;
    toBottom();
    if (text.trim()) remember(text);
    const uploads = attachments;
    setAttachments([]);
    post({ type: "send", chatId: chat?.id ?? null, text, tabId: tab.id, mode, ...(uploads.length ? { uploads } : {}) });
  }

  function setMode(m: PermissionMode) {
    setDraftMode(m);
    if (chat) post({ type: "mode", chatId: chat.id, mode: m });
  }

  if (!settings) return null;
  if (!settings.apiKey) return <SetupNeeded />;

  const items = chat?.items ?? [];
  const regenerateButton = (
    <Button size="xs" variant="ghost" className="text-muted-foreground" title="Run your last message again" onClick={regenerate}>
      <RotateCcwIcon /> Regenerate
    </Button>
  );
  const canUpload = sandboxConfigured(settings);

  return (
    <div className="flex h-screen flex-col bg-background text-foreground">
      <header className="flex items-center gap-1 border-b px-2 py-1.5">
        <img src="/icons/32.png" alt="" className="mx-1 size-5" />
        <div className="min-w-0 flex-1">
          <ModelPicker options={modelOptions} value={settings.model} onChange={(id) => saveSettings({ model: id })} disabled={running} className="max-w-full" />
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button size="icon-sm" variant="ghost" title="Chat history" />}>
            <HistoryIcon />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-72">
            <DropdownMenuGroup>
              <DropdownMenuLabel>Chats</DropdownMenuLabel>
              {chats.length === 0 && <div className="px-2 py-1.5 text-xs text-muted-foreground">No saved chats yet</div>}
              {chats.map((c) => (
                <DropdownMenuItem key={c.id} onClick={() => post({ type: "open", chatId: c.id })} className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm">{c.title}</div>
                    <div className="text-xs text-muted-foreground">
                      {c.status === "running" ? "Running" : c.status === "interrupted" ? "Interrupted" : ago(c.updatedAt)}
                    </div>
                  </div>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    title="Delete chat"
                    onClick={(e) => {
                      e.stopPropagation();
                      post({ type: "delete", chatId: c.id });
                    }}
                  >
                    <Trash2Icon />
                  </Button>
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => post({ type: "new" })}>
              <SquarePenIcon /> New chat
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <Button size="icon-sm" variant="ghost" title="New chat" onClick={() => post({ type: "new" })}>
          <SquarePenIcon />
        </Button>
      </header>

      <div className="relative flex min-h-0 flex-1 flex-col">
      <ScrollArea className="min-h-0 flex-1">
        {items.length === 0 ? (
          <EmptyState chips={chips} onPick={send} />
        ) : (
          <div className="space-y-4 p-3">
            {items.map((it, i) =>
              it.role === "user" ? (
                <UserMessage key={it.id} text={it.text} files={it.files} onEdit={!running && it.h !== undefined ? (text) => editMessage(it.id, text) : undefined} />
              ) :
              it.role === "assistant" ? (
                <AssistantMessage
                  key={it.id}
                  parts={it.parts}
                  running={running && i === items.length - 1}
                  waiting={!!(chat?.permission || chat?.plan)}
                  footer={!running && i === items.length - 1 ? regenerateButton : undefined}
                />
              ) : (
                <Notice key={it.id} tone={it.tone} text={it.text} actions={it.actions} onAction={(a) => recover(it.id, a)} />
              ),
            )}
            {running && items[items.length - 1]?.role !== "assistant" && <AssistantMessage parts={[]} running waiting={false} />}
            {!running && chat && items.some((it) => it.role === "user") && items[items.length - 1]?.role === "notice" && <div className="flex">{regenerateButton}</div>}
          </div>
        )}
        <div ref={bottom} />
      </ScrollArea>
      {showJump && (
        <Button
          size="xs"
          variant="secondary"
          className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full shadow-md"
          title="Scroll to the latest message"
          onClick={() => toBottom(true)}
        >
          <ArrowDownIcon /> {running ? "Jump to latest" : "Scroll to bottom"}
        </Button>
      )}
      </div>

      <footer className="space-y-2 border-t p-3">
        {chat?.permission && <PermissionCard req={chat.permission} onDecide={(decision) => post({ type: "permission", chatId: chat.id, decision })} />}
        {chat?.plan && <PlanCard plan={chat.plan} onDecide={(approved) => post({ type: "plan", chatId: chat.id, approved })} />}
        {chat && chat.todos.length > 0 && <TodoCard todos={chat.todos} />}
        <div
          className={`rounded-xl border bg-card focus-within:ring-2 focus-within:ring-ring/40 ${dragging ? "ring-2 ring-brand" : ""}`}
          onDragOver={(e) => {
            if (!canUpload || !e.dataTransfer.types.includes("Files")) return;
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            setDragging(false);
            if (!canUpload || !e.dataTransfer.files.length) return;
            e.preventDefault();
            attach(e.dataTransfer.files);
          }}
        >
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-1.5 px-2.5 pt-2.5">
              {attachments.map((u) => (
                <FileChip key={u.id} name={u.name} size={u.size} onRemove={() => unattach(u.id)} />
              ))}
            </div>
          )}
          <Textarea
            value={input}
            onChange={(e) => {
              browse.current = null;
              setInput(e.target.value);
            }}
            onPaste={(e) => {
              if (!canUpload || !e.clipboardData.files.length) return;
              e.preventDefault();
              attach(e.clipboardData.files);
            }}
            onKeyDown={(e) => {
              if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && !e.altKey && recall(e)) {
                e.preventDefault();
                return;
              }
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                send(input);
              }
            }}
            placeholder={running ? "Working… it keeps going if you close this panel" : "Ask Waypoint to do something in this tab"}
            rows={2}
            className="max-h-40 min-h-0 resize-none border-none bg-transparent shadow-none focus-visible:ring-0"
          />
          <div className="flex items-center gap-1 px-2 pb-2">
            <Select
              items={[{ value: "ask", label: "Ask before acting" }, { value: "auto", label: "Act without asking" }]}
              value={mode}
              onValueChange={(v) => v && setMode(v as PermissionMode)}
            >
              <SelectTrigger size="sm" className="border-none text-xs shadow-none">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="ask">Ask before acting</SelectItem>
                <SelectItem value="auto">Act without asking</SelectItem>
              </SelectContent>
            </Select>
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                if (e.target.files?.length) attach(e.target.files);
                e.target.value = "";
              }}
            />
            <Button
              size="icon-sm"
              variant="ghost"
              title={canUpload ? "Attach files (uploaded to the sandbox)" : "Turn on Docker sandboxes in Settings to upload files"}
              disabled={!canUpload}
              onClick={() => fileInput.current?.click()}
            >
              <PaperclipIcon />
            </Button>
            <Button size="icon-sm" variant="ghost" title="Settings" onClick={() => chrome.runtime.openOptionsPage()}>
              <SettingsIcon />
            </Button>
            <div className="flex-1" />
            {running ? (
              <Button size="icon-sm" variant="secondary" title="Stop" onClick={() => chat && post({ type: "stop", chatId: chat.id })}>
                <SquareIcon className="fill-current" />
              </Button>
            ) : (
              <Button size="icon-sm" title="Send" disabled={!input.trim() && attachments.length === 0} onClick={() => send(input)}>
                <ArrowUpIcon />
              </Button>
            )}
          </div>
        </div>
      </footer>
    </div>
  );
}
