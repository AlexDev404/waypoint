import { isValidElement, useEffect, useState, type ReactNode } from "react";
import { Textarea } from "@/components/ui/textarea";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  CheckIcon, ChevronDownIcon, CopyIcon, DownloadIcon, PaperclipIcon, PencilIcon, XIcon, ExternalLinkIcon, FileIcon, FileSpreadsheetIcon, ChevronRightIcon, CircleDashedIcon, CircleIcon, CircleXIcon, ListTodoIcon,
  Loader2Icon, MapIcon, PauseCircleIcon, ShieldAlertIcon, CompassIcon, TriangleAlertIcon,
} from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { xlsxPreview } from "@/lib/xlsx-preview";
import { ScrollArea } from "@/components/ui/scroll-area";
import type { ToolCallView } from "@/agent/loop";
import type { PermissionDecision, PermissionRequest, PlanRequest, TodoItem } from "@/agent/tools";

// ---------- chat items ----------

export type { Item, Part } from "@/shared/chat";
import { fileKey, type Part, type RecoverAction, type SharedFile, type UserFile } from "@/shared/chat";

// ---------- copy ----------

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Clipboard API can be refused without focus: fall back to a hidden textarea.
    const t = document.createElement("textarea");
    t.value = text;
    t.style.position = "fixed";
    t.style.opacity = "0";
    document.body.append(t);
    t.select();
    document.execCommand("copy");
    t.remove();
  }
}

export function CopyButton({ text, label = "Copy", className }: { text: string; label?: string; className?: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      size="icon-xs"
      variant="ghost"
      className={cn("text-muted-foreground", className)}
      title={done ? "Copied" : label}
      data-copy={label}
      onClick={() => copyText(text).then(() => {
        setDone(true);
        setTimeout(() => setDone(false), 1500);
      })}
    >
      {done ? <CheckIcon /> : <CopyIcon />}
    </Button>
  );
}

/** Plain text of rendered Markdown children (for copying code blocks). */
function nodeText(n: ReactNode): string {
  if (n === null || n === undefined || typeof n === "boolean") return "";
  if (typeof n === "string" || typeof n === "number") return String(n);
  if (Array.isArray(n)) return n.map(nodeText).join("");
  if (isValidElement(n)) return nodeText((n.props as { children?: ReactNode }).children);
  return "";
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const code = nodeText(children).replace(/\n$/, "");
  const child = Array.isArray(children) ? children[0] : children;
  const lang = isValidElement(child) ? String((child.props as { className?: string }).className ?? "").replace(/^language-/, "") : "";
  return (
    <div className="not-prose my-2 overflow-hidden rounded-lg border bg-muted/40" data-codeblock>
      <div className="flex items-center justify-between border-b px-2.5 py-0.5 text-[11px] text-muted-foreground">
        <span>{lang || "code"}</span>
        <CopyButton text={code} label="Copy code" />
      </div>
      <ScrollArea horizontal viewportClassName="max-h-96">
        <pre className="m-0 w-max min-w-full bg-transparent p-2.5 text-xs leading-relaxed">
          <code>{code}</code>
        </pre>
      </ScrollArea>
    </div>
  );
}

// ---------- messages ----------

export function UserMessage({ text, files, onEdit }: { text: string; files?: UserFile[]; onEdit?: (text: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(text);
  const submit = () => {
    if (!draft.trim() && !files?.length) return;
    setEditing(false);
    onEdit?.(draft);
  };
  return (
    <div className="group flex flex-col items-end gap-1.5" data-user-message>
      {files && files.length > 0 && (
        <div className="flex max-w-[85%] flex-wrap justify-end gap-1.5">
          {files.map((f, i) => (
            <FileChip key={i} name={f.name} size={f.size} status={f.status} detail={f.status === "failed" ? f.error : f.path} />
          ))}
        </div>
      )}
      {editing ? (
        <div className="w-full max-w-[85%] rounded-2xl border bg-card p-2">
          <Textarea
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submit();
              }
              if (e.key === "Escape") setEditing(false);
            }}
            rows={2}
            className="max-h-60 min-h-0 resize-none border-none bg-transparent shadow-none focus-visible:ring-0"
          />
          <div className="flex justify-end gap-1.5 pt-1">
            <Button size="xs" variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>
            <Button size="xs" onClick={submit} title="Send the edited message and regenerate the reply">Send</Button>
          </div>
        </div>
      ) : (
        text.trim() && <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-secondary px-3.5 py-2 text-sm text-secondary-foreground">{text}</div>
      )}
      {!editing && (
        <div className="flex gap-0.5 opacity-60 transition-opacity group-hover:opacity-100">
          {text.trim() && <CopyButton text={text} label="Copy message" />}
          {onEdit && (
            <Button size="icon-xs" variant="ghost" className="text-muted-foreground" title="Edit message" onClick={() => { setDraft(text); setEditing(true); }}>
              <PencilIcon />
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

/** A compact file badge: used for attachments in the composer and on sent messages. */
export function FileChip({ name, size, status, detail, onRemove }: {
  name: string;
  size: number;
  status?: UserFile["status"];
  detail?: string;
  onRemove?: () => void;
}) {
  return (
    <div
      className={cn("flex max-w-56 items-center gap-1.5 rounded-lg border bg-card px-2 py-1 text-xs", status === "failed" && "border-destructive/50")}
      title={detail ?? name}
      data-upload={name}
      data-status={status ?? "attached"}
    >
      {status === "uploading" ? (
        <Loader2Icon className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
      ) : status === "failed" ? (
        <CircleXIcon className="size-3.5 shrink-0 text-destructive" />
      ) : status === "uploaded" ? (
        <CheckIcon className="size-3.5 shrink-0 text-brand" />
      ) : (
        <PaperclipIcon className="size-3.5 shrink-0 text-muted-foreground" />
      )}
      <span className="min-w-0 truncate">{name}</span>
      <span className="shrink-0 text-muted-foreground">{formatSize(size)}</span>
      {onRemove && (
        <button type="button" className="shrink-0 rounded text-muted-foreground hover:text-foreground" title={`Remove ${name}`} onClick={onRemove}>
          <XIcon className="size-3.5" />
        </button>
      )}
    </div>
  );
}

function host(u: unknown): string {
  try {
    return new URL(/^[a-z]+:/i.test(String(u)) ? String(u) : `https://${u}`).hostname.replace(/^www\./, "");
  } catch {
    return String(u);
  }
}

/** Past-tense label for a finished action, and present-tense label while it runs. */
function toolLabels(c: ToolCallView): { done: React.ReactNode; active: string } {
  const i = c.input;
  const strong = (t: string) => <span className="text-foreground">{t}</span>;
  switch (c.name) {
    case "computer":
      switch (i.action) {
        case "screenshot": return { done: "Captured page", active: "Looking at the page" };
        case "zoom": return { done: "Zoomed in", active: "Zooming in" };
        case "left_click": return { done: "Clicked", active: "Clicking" };
        case "right_click": return { done: "Right-clicked", active: "Right-clicking" };
        case "double_click": return { done: "Double-clicked", active: "Double-clicking" };
        case "triple_click": return { done: "Triple-clicked", active: "Selecting" };
        case "type": return { done: "Typed", active: "Typing" };
        case "key": return { done: <>Pressed {strong(String(i.text ?? ""))}</>, active: `Pressing ${i.text ?? ""}` };
        case "scroll": return { done: `Scrolled ${i.scroll_direction ?? "down"}`, active: "Scrolling" };
        case "scroll_to": return { done: "Scrolled to element", active: "Scrolling" };
        case "left_click_drag": return { done: "Dragged", active: "Dragging" };
        case "hover": return { done: "Hovered", active: "Hovering" };
        case "wait": return { done: `Waited ${i.duration ?? 1}s`, active: "Waiting" };
      }
      return { done: String(i.action), active: String(i.action) };
    case "navigate":
      if (i.url === "back" || i.url === "forward") return { done: `Went ${i.url}`, active: `Going ${i.url}` };
      return { done: <>Opened {strong(host(i.url))}</>, active: `Opening ${host(i.url)}` };
    case "tabs_create": return i.url ? { done: <>Opened {strong(host(i.url))}</>, active: `Opening ${host(i.url)}` } : { done: "Opened a new tab", active: "Opening a tab" };
    case "read_page": return { done: "Read page", active: "Reading page" };
    case "get_page_text": return { done: "Read page text", active: "Reading page" };
    case "find": return { done: <>Found {strong(`"${i.query}"`)}</>, active: "Searching the page" };
    case "form_input": return { done: "Filled in a field", active: "Filling in a field" };
    case "tabs_context": return { done: "Checked tabs", active: "Checking tabs" };
    case "javascript_tool": return i.sandbox_path ? { done: <>Ran {strong(String(i.sandbox_path))} on the page</>, active: "Running a script" } : { done: "Ran a script", active: "Running a script" };
    case "update_plan": return { done: "Proposed a plan", active: "Planning" };
    case "TodoWrite": return { done: "Updated tasks", active: "Updating tasks" };
    case "sandbox_exec": return { done: <>Ran {strong(`\`${String(i.command ?? "").slice(0, 48)}${String(i.command ?? "").length > 48 ? "…" : ""}\``)} in sandbox</>, active: "Running in sandbox" };
    case "sandbox_write_file": return { done: <>Wrote {strong(String(i.path ?? ""))}</>, active: "Writing a file" };
    case "view_image": return { done: <>Viewed {strong(String(i.path ?? "").split("/").pop() ?? "an image")}</>, active: "Viewing an image" };
    case "sandbox_read_file": return { done: <>Read {strong(String(i.path ?? ""))}</>, active: "Reading a file" };
    case "sandbox_expose_port": return { done: <>Published port {strong(String(i.port ?? ""))}</>, active: "Publishing a port" };
    case "web_fetch": return { done: <>Fetched {strong(host(i.url))}</>, active: `Fetching ${host(i.url)}` };
    case "web_search": return { done: <>Searched {strong(`"${String(i.query ?? "")}"`)}</>, active: "Searching the web" };
    case "tabs_close": return { done: "Closed a tab", active: "Closing a tab" };
    case "share_file": return { done: <>Shared {strong(String(i.file_name ?? "a file"))}</>, active: "Preparing a file" };
    case "upload_file": return { done: <>Attached {strong(String(i.file_name ?? "a file"))}</>, active: "Attaching a file" };
    case "handle_dialog": return { done: i.action === "accept" ? "Accepted a dialog" : "Dismissed a dialog", active: "Handling a dialog" };
    case "read_console_messages": return { done: "Read the console", active: "Reading the console" };
  }
  return { done: c.name, active: c.name };
}

/** Spinning wheel + shimmering status while a task runs. */
function Activity({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-2 text-sm text-muted-foreground">
      <CompassIcon className="size-4 animate-spin text-brand [animation-duration:2.2s]" />
      <span className="animate-pulse">{label}…</span>
    </div>
  );
}

export function AssistantMessage({ parts, running, waiting, footer }: { parts: Part[]; running: boolean; waiting: boolean; footer?: ReactNode }) {
  // Everything up to the last action goes in the log; text after it is the reply.
  let lastTool = -1;
  parts.forEach((p, i) => p.kind === "tool" && (lastTool = i));
  // Shared files are shown as cards, never hidden inside the log.
  const files = parts.flatMap((p) => (p.kind === "file" ? [p.file] : []));
  const log = parts.slice(0, lastTool + 1).filter((p) => p.kind !== "file");
  const rest = parts.slice(lastTool + 1).filter((p) => p.kind !== "file");
  // What "Copy" copies: the reply text (all of it, if the agent wrote between actions too).
  const replyText = (rest.some((p) => p.kind === "text" && p.text.trim()) ? rest : parts)
    .flatMap((p) => (p.kind === "text" && p.text.trim() ? [p.text.trim()] : []))
    .join("\n\n");
  const actions = log.filter((p) => p.kind === "tool").length;

  let activity: string | null = null;
  if (running) {
    const last = parts[parts.length - 1];
    if (waiting) activity = "Waiting for your approval";
    else if (last?.kind === "tool" && last.call.status === "running") activity = toolLabels(last.call).active;
    else if (last?.kind === "text" && last.text.trim()) activity = null; // text is streaming in view
    else activity = "Thinking";
  }

  return (
    <div className="space-y-3 text-sm">
      {actions > 0 && <ActionLog parts={log} count={actions} />}
      {files.map((f) => (
        <FileCard key={f.id} file={f} />
      ))}
      {rest.map((p, i) =>
        p.kind === "text" ? (
          <Reply key={i} text={p.text} />
        ) : p.kind === "thinking" ? (
          <ThoughtRow key={i} text={p.text} standalone />
        ) : null,
      )}
      {activity && <Activity label={activity} />}
      {!running && (replyText || footer) && (
        <div className="-mt-1 flex items-center gap-0.5" data-assistant-actions>
          {replyText && <CopyButton text={replyText} label="Copy reply" />}
          {footer}
        </div>
      )}
    </div>
  );
}

// ---------- shared files ----------

function parseCsv(text: string, maxRows: number): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < text.length && rows.length < maxRows; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') (cell += '"'), i++;
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") row.push(cell), (cell = "");
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell), rows.push(row), (row = []), (cell = "");
    } else cell += c;
  }
  if ((cell || row.length) && rows.length < maxRows) row.push(cell), rows.push(row);
  return rows;
}

const formatSize = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

const TEXT_EXT = /\.(csv|tsv|txt|md|markdown|json|jsonl|xml|html?|css|js|mjs|ts|tsx|py|sh|ya?ml|log|ini|toml|sql)$/i;
const VIEWABLE = /^(text\/|image\/|application\/(pdf|json)$)/;

function FileCard({ file }: { file: SharedFile }) {
  const [blob, setBlob] = useState<Blob | null>(null);
  const [preview, setPreview] = useState<{ rows?: string[][]; caption?: string; text?: string } | null>(null);
  const [missing, setMissing] = useState(false);
  const isCsv = /^text\/(csv|tab-separated-values)$/.test(file.mime) || /\.(csv|tsv)$/i.test(file.name);
  const isXlsx = /spreadsheetml\.sheet/.test(file.mime) || /\.xlsx$/i.test(file.name);
  const isText = isCsv || TEXT_EXT.test(file.name) || /^text\/|^application\/(json|xml|javascript)$/.test(file.mime);
  const isImage = file.mime.startsWith("image/");

  useEffect(() => {
    let alive = true;
    chrome.storage.local.get(fileKey(file.id)).then(async (r) => {
      const stored = r[fileKey(file.id)] as { base64: string } | undefined;
      if (!stored) return alive && setMissing(true);
      const bin = atob(stored.base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      if (!alive) return;
      setBlob(new Blob([bytes], { type: file.mime }));
      try {
        if (isXlsx) {
          const x = await xlsxPreview(bytes);
          alive && setPreview({ rows: x.rows, caption: x.sheet });
        } else if (isText) {
          const text = new TextDecoder().decode(bytes);
          alive && setPreview(isCsv ? { rows: parseCsv(text, 9) } : { text: text.slice(0, 2000) });
        }
      } catch {
        /* no preview for this file */
      }
    });
    return () => {
      alive = false;
    };
  }, [file.id, file.mime, isCsv, isXlsx, isText]);

  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!blob) return;
    const u = URL.createObjectURL(blob);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [blob]);

  // Chrome ignores <a download> names in the side panel; the downloads API keeps the name.
  const download = () => url && chrome.downloads.download({ url, filename: file.name.replace(/[\\/:*?"<>|]/g, "_") });
  const open = async () => {
    if (!url) return;
    if (VIEWABLE.test(file.mime)) return chrome.tabs.create({ url });
    // Not viewable in the browser (e.g. .xlsx): download it, then open it with its app.
    const id = await chrome.downloads.download({ url, filename: file.name.replace(/[\\/:*?"<>|]/g, "_") });
    const done = (delta: chrome.downloads.DownloadDelta) => {
      if (delta.id !== id || delta.state?.current !== "complete") return;
      chrome.downloads.onChanged.removeListener(done);
      chrome.downloads.open(id);
    };
    chrome.downloads.onChanged.addListener(done);
  };

  const Icon = isCsv || isXlsx ? FileSpreadsheetIcon : FileIcon;
  const rows = preview?.rows;

  return (
    <Card size="sm" className="overflow-hidden" data-file={file.name}>
      <CardHeader className="flex flex-row items-center gap-3">
        <Icon className="size-5 shrink-0 text-brand" />
        <div className="min-w-0 flex-1">
          <CardTitle className="truncate text-sm">{file.name}</CardTitle>
          <CardDescription className="truncate text-xs">{[file.description, formatSize(file.size)].filter(Boolean).join(" · ")}</CardDescription>
        </div>
      </CardHeader>
      {(rows?.length || (isImage && url) || preview?.text) && (
        <CardContent>
          {rows?.length ? (
            <div className="overflow-hidden rounded-md border">
              <ScrollArea horizontal viewportClassName="max-h-56">
              <table className="w-max min-w-full text-xs">
                <tbody>
                  {rows.map((r, i) => (
                    <tr key={i} className={cn("border-b last:border-0", i === 0 && "bg-muted font-medium")}>
                      {r.map((c, j) => (
                        <td key={j} className="max-w-56 truncate px-2 py-1">{c}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
              </ScrollArea>
              {preview?.caption && <div className="border-t px-2 py-1 text-[11px] text-muted-foreground">{preview.caption}</div>}
            </div>
          ) : isImage && url ? (
            <img src={url} alt={file.name} className="max-h-56 rounded-md border" />
          ) : (
            <ScrollArea className="rounded-md border bg-muted/40" viewportClassName="max-h-40">
              <pre className="p-2 text-xs whitespace-pre-wrap">{preview?.text}</pre>
            </ScrollArea>
          )}
        </CardContent>
      )}
      <CardFooter className="gap-2">
        {missing ? (
          <span className="text-xs text-muted-foreground">This file is no longer stored.</span>
        ) : (
          <>
            <Button size="sm" onClick={download} disabled={!url}>
              <DownloadIcon /> Download
            </Button>
            <Button size="sm" variant="outline" onClick={open} disabled={!url}>
              <ExternalLinkIcon /> Open
            </Button>
          </>
        )}
      </CardFooter>
    </Card>
  );
}

function Reply({ text }: { text: string }) {
  return (
    <div className="md leading-relaxed">
      <Markdown remarkPlugins={[remarkGfm]} components={{ a: (props) => <a {...props} target="_blank" rel="noreferrer" />, pre: ({ children }) => <CodeBlock>{children}</CodeBlock> }}>
        {text}
      </Markdown>
    </div>
  );
}

function ActionLog({ parts, count }: { parts: Part[]; count: number }) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-sm text-muted-foreground hover:text-foreground">
        Used Waypoint ({count} action{count === 1 ? "" : "s"})
        <ChevronDownIcon className={cn("size-4 transition-transform", open && "rotate-180")} />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="mt-2 divide-y overflow-hidden rounded-lg border bg-card/40">
          {parts.map((p, i) =>
            p.kind === "tool" ? <ActionRow key={p.call.id} call={p.call} /> :
            p.kind === "text" ? (p.text.trim() ? <NoteRow key={i} text={p.text} /> : null) :
            p.kind === "thinking" ? <ThoughtRow key={i} text={p.text} /> : null,
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function ActionRow({ call }: { call: ToolCallView }) {
  const [open, setOpen] = useState(false);
  const { done, active } = toolLabels(call);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-muted-foreground hover:bg-muted/50">
        {call.status === "running" && <Loader2Icon className="size-3.5 shrink-0 animate-spin" />}
        {call.status === "error" && <CircleXIcon className="size-3.5 shrink-0 text-destructive" />}
        <span className="min-w-0 flex-1 truncate">{call.status === "running" ? `${active}…` : done}</span>
        {call.image && <img src={call.image} alt="" className="h-6 w-10 shrink-0 rounded-sm border object-cover object-top" />}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="space-y-2 bg-muted/30 px-3 py-2">
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all text-[11px] text-muted-foreground">{JSON.stringify(call.input, null, 2)}</pre>
          {call.summary && (
            <pre className={cn("max-h-48 overflow-auto whitespace-pre-wrap break-words text-[11px]", call.status === "error" && "text-destructive")}>{call.summary}</pre>
          )}
          {call.image && <img src={call.image} alt="Screenshot" className="w-full rounded border" />}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** Text Claude wrote between actions: one line, expandable. */
function NoteRow({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-muted-foreground hover:bg-muted/50">
        <span className={cn("min-w-0 flex-1", !open && "truncate")}>{open ? "" : text.replace(/\s+/g, " ")}</span>
        <ChevronRightIcon className={cn("size-4 shrink-0 transition-transform", open && "rotate-90")} />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="px-3 pb-2">
          <Reply text={text} />
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function ThoughtRow({ text, standalone = false }: { text: string; standalone?: boolean }) {
  const [open, setOpen] = useState(false);
  if (!text.trim()) return null;
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger
        className={cn(
          "flex w-full items-center gap-2 text-left text-sm text-muted-foreground hover:text-foreground",
          standalone ? "" : "px-3 py-2 hover:bg-muted/50",
        )}
      >
        <span className="flex-1">Thought</span>
        <ChevronRightIcon className={cn("size-4 transition-transform", open && "rotate-90")} />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <p className={cn("whitespace-pre-wrap text-xs text-muted-foreground", standalone ? "mt-1 border-l-2 pl-3" : "px-3 pb-2")}>{text}</p>
      </CollapsibleContent>
    </Collapsible>
  );
}

export function Notice({ tone, text, actions, onAction }: {
  tone: "error" | "info";
  text: string;
  actions?: { id: RecoverAction; label: string }[];
  onAction?: (id: RecoverAction) => void;
}) {
  return (
    <Alert variant={tone === "error" ? "destructive" : "default"}>
      {tone === "error" ? <TriangleAlertIcon /> : <PauseCircleIcon />}
      <AlertDescription className="text-xs">
        <span>{text}</span>
        {actions && actions.length > 0 && (
          <span className="mt-2 flex flex-wrap gap-1.5">
            {actions.map((a, i) => (
              <Button key={a.id} size="xs" variant={i === 0 ? "default" : "outline"} onClick={() => onAction?.(a.id)}>
                {a.label}
              </Button>
            ))}
          </span>
        )}
      </AlertDescription>
    </Alert>
  );
}

// ---------- interactive cards ----------

export function PermissionCard({ req, onDecide }: { req: PermissionRequest; onDecide: (d: PermissionDecision) => void }) {
  return (
    <Card size="sm" className="border-amber-500/50">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-sm">
          <ShieldAlertIcon className="size-4 text-amber-600" /> Allow this action?
        </CardTitle>
        <CardDescription>
          Waypoint wants to <span className="font-medium text-foreground">{req.action}</span> on <Badge variant="secondary">{req.domain || "this page"}</Badge>
        </CardDescription>
      </CardHeader>
      <CardFooter className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => onDecide("once")}>Allow once</Button>
        <Button size="sm" variant="secondary" onClick={() => onDecide("site")}>Allow on this site</Button>
        <Button size="sm" variant="ghost" onClick={() => onDecide("deny")}>Deny</Button>
      </CardFooter>
    </Card>
  );
}

export function PlanCard({ plan, onDecide }: { plan: PlanRequest; onDecide: (ok: boolean) => void }) {
  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-sm">
          <MapIcon className="size-4" /> Proposed plan
        </CardTitle>
        <CardDescription>{plan.summary}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-2 text-xs">
        {plan.sitesToVisit.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {plan.sitesToVisit.map((s) => <Badge key={s} variant="outline">{s}</Badge>)}
          </div>
        )}
        <ol className="list-decimal space-y-0.5 pl-4">{plan.approach.map((a, i) => <li key={i}>{a}</li>)}</ol>
        {plan.checkInConditions.length > 0 && (
          <p className="text-muted-foreground">Will check in: {plan.checkInConditions.join("; ")}</p>
        )}
      </CardContent>
      <CardFooter className="gap-2">
        <Button size="sm" onClick={() => onDecide(true)}>Approve plan</Button>
        <Button size="sm" variant="ghost" onClick={() => onDecide(false)}>Change it</Button>
      </CardFooter>
    </Card>
  );
}

const TODO_ICON: Record<TodoItem["status"], React.ReactNode> = {
  pending: <CircleIcon className="size-3.5 text-muted-foreground" />,
  in_progress: <Loader2Icon className="size-3.5 animate-spin text-primary" />,
  completed: <CheckIcon className="size-3.5 text-green-600" />,
  interrupted: <PauseCircleIcon className="size-3.5 text-amber-600" />,
  cancelled: <CircleDashedIcon className="size-3.5 text-muted-foreground" />,
};

export function TodoCard({ todos }: { todos: TodoItem[] }) {
  const [open, setOpen] = useState(true);
  const done = todos.filter((t) => t.status === "completed").length;
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="rounded-lg border bg-card">
      <CollapsibleTrigger className="flex w-full items-center gap-2 px-3 py-2 text-xs font-medium">
        <ListTodoIcon className="size-3.5" /> Tasks
        <span className="text-muted-foreground">{done}/{todos.length}</span>
        <ChevronRightIcon className={cn("ml-auto size-3.5 transition-transform", open && "rotate-90")} />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul className="space-y-1 px-3 pb-2 text-xs">
          {todos.map((t, i) => (
            <li key={i} className="flex items-start gap-2">
              <span className="mt-0.5">{TODO_ICON[t.status]}</span>
              <span className={cn(t.status === "completed" && "text-muted-foreground line-through", t.status === "cancelled" && "text-muted-foreground")}>
                {t.status === "in_progress" && t.activeForm ? t.activeForm : t.content}
                {t.statusContext && <span className="text-muted-foreground"> — {t.statusContext}</span>}
              </span>
            </li>
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  );
}

// ---------- empty state ----------

export interface ChipSet { app: string; prompts: { title: string; prompt: string }[] }

export function EmptyState({ chips, onPick }: { chips: ChipSet | null; onPick: (prompt: string) => void }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 px-4 py-10 text-center">
      <img src="/icons/48.png" alt="" className="size-12" />
      <div>
        <h2 className="font-medium">What should I do in this tab?</h2>
        <p className="text-xs text-muted-foreground">I can read pages, click, type and navigate across tabs.</p>
      </div>
      {chips && (
        <div className="flex w-full max-w-sm flex-col gap-2">
          <p className="text-xs text-muted-foreground">Try on {chips.app}</p>
          {chips.prompts.map((p) => (
            <Button key={p.title} variant="outline" className="h-auto justify-start whitespace-normal py-2 text-left" onClick={() => onPick(p.prompt)}>
              {p.title}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}

export function SetupNeeded() {
  return (
    <div className="flex h-full items-center justify-center p-6">
      <Alert>
        <ShieldAlertIcon />
        <AlertTitle>Add an API key to start</AlertTitle>
        <AlertDescription>
          <p className="mb-3">Waypoint uses your Anthropic API key, or an Anthropic-compatible server.</p>
          <Button size="sm" onClick={() => chrome.runtime.openOptionsPage()}>Open settings</Button>
        </AlertDescription>
      </Alert>
    </div>
  );
}
