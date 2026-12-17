// Chat model shared by the background worker (which owns and runs chats) and the
// side panel (which displays them). Plain data only: everything here is serializable.
import type { PermissionMode } from "@/lib/settings";
import type { ToolCallView } from "@/agent/loop";
import type { PermissionDecision, PermissionRequest, PlanRequest, TodoItem } from "@/agent/tools";

/** A file the agent shared; its bytes live in storage under fileKey(id). */
export interface SharedFile {
  id: string;
  name: string;
  mime: string;
  size: number;
  description?: string;
}

export const fileKey = (id: string) => `file:${id}`;

export type Part =
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "tool"; call: ToolCallView }
  | { kind: "file"; file: SharedFile };

/** Where uploaded files go in the sandbox. */
export const UPLOAD_DIR = "/workspace/user_uploads";

/** A file the user attached; its bytes are staged in storage under uploadKey(id) until uploaded. */
export interface StagedUpload {
  id: string;
  name: string;
  size: number;
  mime: string;
}

export const uploadKey = (id: string) => `upload:${id}`;

/** An attached file as shown on the user's message. */
export interface UserFile {
  name: string;
  size: number;
  mime: string;
  status: "uploading" | "uploaded" | "failed";
  /** Path in the sandbox once uploaded. */
  path?: string;
  error?: string;
}

/** Ways out of an HTTP 413 (request too large). */
export type RecoverAction = "strip-images" | "compact" | "new-chat-summary" | "new-chat";

export type Item =
  /** h: index of this message in the API history; absent once the chat was compacted past it (no edit/regenerate). */
  | { id: string; role: "user"; text: string; files?: UserFile[]; h?: number }
  | { id: string; role: "assistant"; parts: Part[] }
  | { id: string; role: "notice"; tone: "error" | "info"; text: string; actions?: { id: RecoverAction; label: string }[] };

export type ChatStatus = "idle" | "running" | "interrupted";

/** Everything the panel needs to draw one chat (no API history, which can be large). */
export interface ChatView {
  id: string;
  title: string;
  updatedAt: number;
  status: ChatStatus;
  mode: PermissionMode;
  items: Item[];
  todos: TodoItem[];
  permission: PermissionRequest | null;
  plan: PlanRequest | null;
}

export interface ChatSummary {
  id: string;
  title: string;
  updatedAt: number;
  status: ChatStatus;
}

// ---------- panel <-> background protocol (over a chrome.runtime port named "panel") ----------

export type PanelToBg =
  | { type: "open"; chatId: string | null }
  | { type: "new" }
  | { type: "send"; chatId: string | null; text: string; tabId: number; mode: PermissionMode; uploads?: StagedUpload[] }
  | { type: "stop"; chatId: string }
  /** Replace one of the user's messages and rerun from there. */
  | { type: "edit"; chatId: string; itemId: string; text: string; tabId: number; mode: PermissionMode }
  /** Choice from the options shown after an HTTP 413. */
  | { type: "recover"; chatId: string; noticeId: string; action: RecoverAction; tabId: number; mode: PermissionMode }
  /** Drop the last reply and run the last user message again. */
  | { type: "regenerate"; chatId: string; tabId: number; mode: PermissionMode }
  | { type: "mode"; chatId: string | null; mode: PermissionMode }
  | { type: "permission"; chatId: string; decision: PermissionDecision }
  | { type: "plan"; chatId: string; approved: boolean }
  | { type: "delete"; chatId: string };

export type BgToPanel =
  | { type: "chat"; chat: ChatView | null }
  /** Incremental: replace or append one item of the open chat. */
  | { type: "item"; chatId: string; item: Item }
  | { type: "meta"; chatId: string; patch: Partial<Omit<ChatView, "items" | "id">> }
  | { type: "chats"; chats: ChatSummary[] };

// ---------- applying agent events to items ----------

export const uid = () => crypto.randomUUID();

/** Returns the open assistant item (creating it) and its index. */
export function lastAssistant(items: Item[]): { item: Extract<Item, { role: "assistant" }>; index: number } {
  const last = items[items.length - 1];
  if (last?.role === "assistant") return { item: last, index: items.length - 1 };
  const item = { id: uid(), role: "assistant" as const, parts: [] as Part[] };
  items.push(item);
  return { item, index: items.length - 1 };
}

export function appendStream(items: Item[], kind: "text" | "thinking", delta: string): Item {
  const { item } = lastAssistant(items);
  const last = item.parts[item.parts.length - 1];
  if (last?.kind === kind) last.text += delta;
  else item.parts.push({ kind, text: delta });
  return item;
}

export function upsertTool(items: Item[], call: ToolCallView): Item {
  const { item } = lastAssistant(items);
  const i = item.parts.findIndex((p) => p.kind === "tool" && p.call.id === call.id);
  if (i >= 0) item.parts[i] = { kind: "tool", call };
  else item.parts.push({ kind: "tool", call });
  return item;
}

export function titleFrom(text: string): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > 60 ? `${t.slice(0, 57)}…` : t || "New chat";
}
