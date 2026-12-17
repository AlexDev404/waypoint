import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import prompts from "@/prompts/prompts.json";
import * as cdp from "@/browser/cdp";
import { callPage, movePointer, waitForLoad, withOverlayHidden, type TabSession } from "@/browser/page";
import type { SandboxSession } from "@/sandbox/session";
import { describeSandboxError, exposePort, resolvePath, writeSandboxFile } from "@/sandbox/docker";
import { PYTHON_SETUP } from "./system";

// ---------- shared types ----------

export interface TodoItem {
  content: string;
  status: "pending" | "in_progress" | "completed" | "interrupted" | "cancelled";
  activeForm?: string;
  statusContext?: string;
}

export interface PlanRequest {
  summary: string;
  sitesToVisit: string[];
  approach: string[];
  checkInConditions: string[];
}

export interface PermissionRequest {
  tool: string;
  /** Plain-language description of what will happen. */
  action: string;
  domain: string;
}

export type PermissionDecision = "once" | "site" | "deny";

export interface ToolContext {
  tabs: TabSession;
  mode: "ask" | "auto";
  allowedDomains: Set<string>;
  askPermission(req: PermissionRequest): Promise<PermissionDecision>;
  askPlanApproval(plan: PlanRequest): Promise<boolean>;
  setTodos(todos: TodoItem[]): void;
  signal: AbortSignal;
  /** Hand the user a file in the chat (download/open card). */
  shareFile(file: { name: string; mime: string; base64: string; description?: string }): Promise<void>;
  /** Set by compact_conversation: the loop compacts before the next request. */
  compactRequested?: boolean;
  /** Describe an image with a separate model call (the vision helper); absent to show images directly. */
  describeImage?(image: { mediaType: string; base64: string }, opts: { path: string; question?: string }): Promise<string>;
  /** Docker sandbox for running code; absent when sandboxes are off or not configured. */
  sandbox?: SandboxSession;
}

export type ToolOutput = string | Anthropic.ToolResultBlockParam["content"];

// ---------- prompt-file tool descriptions ----------

type PromptTool = { description: string; properties: Record<string, string> };
const promptTools = (prompts as { tools: Record<string, PromptTool> }).tools;
const pd = (tool: string, prop: string, fallback: string) => promptTools[tool]?.properties[prop] ?? fallback;

// ---------- schemas ----------

const tabId = z.number().int().optional().describe("ID of the tab to act on (from tabs_context). Defaults to the tab the chat started in.");
const coord = z.tuple([z.number(), z.number()]);

const schemas = {
  computer: z.object({
    action: z
      .enum(["screenshot", "left_click", "right_click", "double_click", "triple_click", "type", "key", "scroll", "left_click_drag", "hover", "wait", "zoom", "scroll_to"])
      .describe("What to do. Coordinates are pixels in the most recent screenshot of this tab."),
    coordinate: coord.optional().describe("(x, y) target in screenshot pixels. For left_click_drag this is the end point."),
    ref: z.string().optional().describe("Element reference from read_page/find (e.g. ref_12). Preferred over coordinates for clicks and hover; required for scroll_to."),
    text: z.string().optional().describe("For type: the text to type. For key: space-separated keys or chords, e.g. \"Enter\", \"ctrl+a Backspace\"."),
    modifiers: z.string().optional().describe("Modifier keys held during a click, e.g. \"ctrl\", \"shift\", \"ctrl+shift\"."),
    scroll_direction: z.enum(["up", "down", "left", "right"]).optional(),
    scroll_amount: z.number().int().min(1).max(10).optional().describe("Scroll wheel ticks (default 3)."),
    start_coordinate: coord.optional().describe("Start point for left_click_drag."),
    region: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional().describe("(x0, y0, x1, y1) area to zoom into, in screenshot pixels."),
    duration: z.number().min(0).max(10).optional().describe("Seconds to wait (wait action)."),
    repeat: z.number().int().min(1).max(100).optional().describe("Times to repeat a key action."),
    tabId,
  }),
  navigate: z.object({
    url: z.string().describe('URL to open in the tab, or "back" / "forward" for history.'),
    tabId,
  }),
  read_page: z.object({
    tabId,
    filter: z.enum(["all", "interactive"]).optional().describe('"interactive" lists only buttons, links and inputs. Default: all.'),
    ref_id: z.string().optional().describe("Only read this element and its children."),
    depth: z.number().int().min(1).max(40).optional().describe("Maximum tree depth (default 15)."),
    max_chars: z.number().int().min(1000).optional().describe("Truncate output at this many characters (default 50000)."),
  }),
  find: z.object({
    query: z.string().describe('Plain description of the element, e.g. "search button", "email field", "Archive".'),
    tabId,
  }),
  get_page_text: z.object({
    tabId,
    max_chars: z.number().int().min(1000).optional().describe("Truncate output at this many characters (default 50000)."),
    save_to_sandbox_path: z.string().optional().describe("Write the full text to this file in the Docker sandbox instead of returning it (for large pages you'll process with a script)."),
  }),
  form_input: z.object({
    ref: z.string().describe("Element reference from read_page/find."),
    value: z.union([z.string(), z.boolean(), z.number()]).describe("Text for inputs, option text/value for selects, true/false for checkboxes."),
    tabId,
  }),
  tabs_context: z.object({}),
  tabs_create: z.object({
    url: z.string().optional().describe("Optional URL to open; omitted opens an empty tab."),
  }),
  javascript_tool: z.object({
    code: z.string().optional().describe("JavaScript run in the page as the body of an async function; use `return` to send back a value (JSON-serializable)."),
    sandbox_path: z.string().optional().describe("Instead of code: path of a script file in the Docker sandbox to run in the page (same async-function-body rules)."),
    save_to_sandbox_path: z.string().optional().describe("Write the script's result to this file in the Docker sandbox instead of returning it (for large data)."),
    timeout_seconds: z.number().int().min(1).max(600).optional().describe("How long to wait for the script (default 30, max 600). Raise it for long batch jobs."),
    tabId,
  }),
  sandbox_exec: z.object({
    command: z.string().describe("Shell command, run with `sh -c` in the sandbox (Linux)."),
    working_dir: z.string().optional().describe("Directory to run in. Default: the image's working directory."),
    timeout_seconds: z.number().int().min(1).max(600).optional().describe("Give up after this many seconds (default 120, max 600)."),
  }),
  sandbox_write_file: z.object({
    path: z.string().describe("Absolute path in the sandbox, e.g. /workspace/script.js (keep files you need again under /workspace, not /tmp). Parent directories are created."),
    content: z.string().describe("Full file contents."),
    executable: z.boolean().optional().describe("Make the file executable (chmod +x)."),
  }),
  sandbox_read_file: z.object({
    path: z.string().describe("Absolute path in the sandbox."),
    max_chars: z.number().int().min(100).optional().describe("Truncate at this many characters (default 50000)."),
  }),
  view_image: z.object({
    path: z.string().describe("Exact path of an image file in the Docker sandbox, e.g. /workspace/user_uploads/photo.jpg or /workspace/chart.png."),
    question: z.string().optional().describe("What you need to know from the image (focuses the description), e.g. 'read the table in the top half' or 'is there an error message?'."),
    detail: z.enum(["normal", "high"]).optional().describe("normal (default): about 1200 px, ~150 KB. high: up to 1568 px, ~600 KB; only when small text is unreadable."),
    direct: z.boolean().optional().describe("See the image yourself instead of getting a description. It then counts toward the conversation size limit; use only when a description isn't enough (e.g. exact layout)."),
  }),
  compact_conversation: z.object({
    reason: z.string().optional().describe("Why you're compacting (for the log)."),
  }),
  sandbox_expose_port: z.object({
    port: z.number().int().min(1).max(65535).describe("Port a server in the sandbox is listening on."),
  }),
  web_fetch: z.object({
    url: z.string().describe("http(s) URL to fetch."),
    max_chars: z.number().int().min(500).optional().describe("Truncate at this many characters (default 40000)."),
  }),
  share_file: z.object({
    file_name: z.string().describe("File name with extension, e.g. spam_review.csv, report.html, data.json, chart.png."),
    content: z.string().optional().describe("Text content of the file (CSV, HTML, Markdown, JSON, code...)."),
    sandbox_path: z.string().optional().describe("Instead of content: a file in the Docker sandbox (binary files such as .xlsx, .pdf, .png work)."),
    mime_type: z.string().optional().describe("MIME type; guessed from the name if omitted."),
    description: z.string().optional().describe("One line about what the file contains."),
  }),
  tabs_close: z.object({
    tabId: z.number().int().describe("Tab to close (from tabs_context)."),
  }),
  upload_file: z.object({
    ref: z.string().describe("Ref of the file input (or an element containing it) from read_page/find."),
    file_name: z.string().describe("File name the page will see, e.g. report.csv."),
    content: z.string().optional().describe("Text content of the file."),
    sandbox_path: z.string().optional().describe("Instead of content: a file in the Docker sandbox (binary files work)."),
    mime_type: z.string().optional().describe("MIME type, e.g. text/csv, image/png. Guessed from the name if omitted."),
    tabId,
  }),
  handle_dialog: z.object({
    action: z.enum(["accept", "dismiss"]).describe("accept = OK, dismiss = Cancel."),
    prompt_text: z.string().optional().describe("Text to enter for a prompt() dialog."),
    tabId,
  }),
  read_console_messages: z.object({
    tabId,
    pattern: z.string().optional().describe("Only messages matching this regular expression."),
    only_errors: z.boolean().optional().describe("Only errors and uncaught exceptions."),
    limit: z.number().int().min(1).max(500).optional().describe("Most recent N messages (default 100)."),
    clear: z.boolean().optional().describe("Clear the captured messages after reading."),
  }),
  update_plan: z.object({
    summary: z.string().describe(pd("update_plan", "summary", "Brief overview of the plan.")),
    sitesToVisit: z.array(z.string()).describe(pd("update_plan", "sitesToVisit", "Websites you plan to visit.")),
    approach: z.array(z.string()).describe(pd("update_plan", "approach", "Ordered steps.")),
    checkInConditions: z.array(z.string()).optional().describe(pd("update_plan", "checkInConditions", "When you'll ask the user for input.")),
  }),
  TodoWrite: z.object({
    sessionId: z.string().describe(pd("TodoWrite", "sessionId", "Stable ID for this todo list.")),
    overallStatus: z.enum(["in_progress", "completed"]).describe(pd("TodoWrite", "overallStatus", "Overall status.")),
    todos: z
      .array(
        z.object({
          content: z.string().describe(pd("TodoWrite", "todos[].content", "What needs to be achieved.")),
          status: z.enum(["pending", "in_progress", "completed", "interrupted", "cancelled"]).describe(pd("TodoWrite", "todos[].status", "Task status.")),
          activeForm: z.string().optional().describe(pd("TodoWrite", "todos[].activeForm", "Present continuous form.")),
          statusContext: z.string().optional().describe(pd("TodoWrite", "todos[].statusContext", "Why the task has this status.")),
        }),
      )
      .min(1),
  }),
} as const;

type ToolName = keyof typeof schemas;

const descriptions: Record<ToolName, string> = {
  computer:
    "Control the browser tab with a mouse and keyboard, and see it with screenshots. Take a screenshot to see the page; coordinates refer to the latest screenshot of that tab. Prefer `ref` (from read_page or find) for clicks and hover. Actions: screenshot, left_click, right_click, double_click, triple_click, type, key, scroll, left_click_drag, hover, wait, zoom (sharper view of a region), scroll_to (bring a ref into view).",
  navigate: 'Go to a URL in a tab (https:// is added if missing), or "back"/"forward" in its history. Waits for the page to load.',
  read_page:
    "Read the page as an accessibility tree. Every element gets a stable reference like ref_12 that the computer, form_input and scroll_to tools accept. Use filter \"interactive\" for a compact list of controls.",
  find: "Find elements on the page matching a plain-language description. Returns matching elements with their refs and on-screen positions.",
  get_page_text: "Get the readable text of the page (article or main content when present). Best for reading long pages without scrolling.",
  form_input: "Set the value of a form field by ref: text inputs and textareas, selects (by option text or value), checkboxes and radio buttons (true/false), and rich-text editors.",
  tabs_context: "List the tabs in this chat's tab group with their IDs, titles and URLs, and which one the user started in.",
  tabs_create: "Open a new tab in this chat's tab group. Returns its tab ID.",
  javascript_tool:
    "Run JavaScript in the page (main world, not blocked by the page's Content Security Policy). The code is the body of an async function; `return` a JSON-serializable value. Use for reading data, dropdowns and anything awkward with clicks. With a Docker sandbox, pass sandbox_path to run a script file you wrote there.",
  sandbox_exec:
    "Run a shell command in your Docker cloud sandbox (an isolated Linux machine, separate from the user's computer and browser). Use it to install tools, write and test scripts, process data or run servers. Returns the exit code, stdout and stderr.",
  sandbox_write_file: "Create or overwrite a file in the Docker sandbox.",
  sandbox_read_file: "Read a text file from the Docker sandbox.",
  view_image:
    "Look at an image file in the Docker sandbox: uploaded photos, screenshots and scans, or charts and images you generated. Images are scaled and compressed to stay small. Depending on the user's settings you get either a detailed description from a vision helper (a separate model call that looks at the image for you; the result says so) or the image itself. Pass question to get what you need from it.",
  compact_conversation:
    "Summarize the conversation so far and restart from the summary, to stay under the request size limit and save tokens. Use it when the conversation has many large tool results or images, or before starting a long new phase of work. Images and full tool outputs are dropped; the summary keeps the task, progress, decisions, paths and next steps.",
  sandbox_expose_port: "Publish a port of a server running in the Docker sandbox and get a public URL for it, which you can open in a browser tab with navigate.",
  web_fetch: "Fetch a URL directly (without a tab) and return its readable text: HTML is reduced to text, JSON and plain text are returned as-is. Good for docs, APIs and reading pages you don't need to interact with. No cookies are sent.",
  share_file:
    "Give the user a file in the chat, shown as a card they can preview, download or open: spreadsheets (CSV), reports (HTML or Markdown), JSON, code, images, or anything you made in the Docker sandbox (e.g. .xlsx or .pdf via sandbox_path). Use it whenever the user asks for a file, spreadsheet, export, download or artifact, instead of pasting long data into the reply.",
  tabs_close: "Close a tab in this chat's tab group.",
  upload_file: "Attach a file to a file-upload field on the page, from text content or a file in the Docker sandbox.",
  handle_dialog: "Accept or dismiss a JavaScript alert/confirm/prompt dialog that is blocking the page. Tools report when one is open.",
  read_console_messages: "Read the tab's console output and uncaught errors (captured from when Waypoint first worked in the tab). Useful for debugging scripts you run in the page.",
  update_plan: promptTools.update_plan?.description ?? "Present a plan to the user for approval before proceeding.",
  TodoWrite: promptTools.TodoWrite?.description ?? "Create and update a task list for multi-step work.",
};

function inputSchema(s: z.ZodType): Anthropic.Tool.InputSchema {
  const { $schema: _drop, ...rest } = z.toJSONSchema(s) as Record<string, unknown>;
  return rest as Anthropic.Tool.InputSchema;
}

const SANDBOX_TOOLS = new Set<ToolName>(["sandbox_exec", "sandbox_write_file", "sandbox_read_file", "sandbox_expose_port", "view_image"]);

/** Tool definitions sent to the model: sandbox tools only with a sandbox; optional server-side web search. */
export function toolDefinitions(opts: { sandbox: boolean; webSearch: boolean }): Anthropic.ToolUnion[] {
  const tools: Anthropic.ToolUnion[] = (Object.keys(schemas) as ToolName[])
    .filter((name) => opts.sandbox || !SANDBOX_TOOLS.has(name))
    .map((name) => ({ name, description: descriptions[name], input_schema: inputSchema(schemas[name]) }));
  if (opts.webSearch) tools.push({ type: "web_search_20260318", name: "web_search", max_uses: 8 } as unknown as Anthropic.ToolUnion);
  return tools;
}

// ---------- helpers ----------

function hostOf(url: string): string {
  try {
    return new URL(url).hostname || url;
  } catch {
    return url;
  }
}

async function resolveTab(ctx: ToolContext, id: number | undefined, opts: { allowDialog?: boolean } = {}): Promise<chrome.tabs.Tab> {
  const tabIdv = id ?? ctx.tabs.initialTabId;
  if (!ctx.tabs.has(tabIdv)) throw new Error(`Tab ${tabIdv} isn't in this chat's tab group. Call tabs_context to see the available tabs.`);
  let tab: chrome.tabs.Tab;
  try {
    tab = await chrome.tabs.get(tabIdv);
  } catch {
    throw new Error(`Tab ${tabIdv} was closed. Call tabs_context to see the available tabs.`);
  }
  const dialog = cdp.openDialog(tabIdv);
  if (dialog && !opts.allowDialog) throw new Error(`A ${dialog.type} dialog is open in tab ${tabIdv}: "${dialog.message}". The page is paused until it's handled; use handle_dialog.`);
  return tab;
}

/** After an action, mention a dialog it opened. */
function withDialogNote(tabId: number, text: string): string {
  const d = cdp.openDialog(tabId);
  return d ? `${text}\nThis opened a ${d.type} dialog: "${d.message}". Use handle_dialog to respond.` : text;
}

const MIME: Record<string, string> = {
  txt: "text/plain", csv: "text/csv", json: "application/json", html: "text/html", md: "text/markdown", xml: "application/xml",
  pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
  zip: "application/zip", js: "text/javascript", py: "text/x-python",
};

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function htmlToText(html: string): { title: string; text: string } {
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim() ?? "";
  const text = html
    .replace(/<(script|style|noscript|svg|template|head)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/(p|div|section|article|li|tr|h[1-6]|pre|blockquote|header|footer)>|<br\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(Number(d)))
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title, text };
}

async function saveToSandbox(ctx: ToolContext, path: string, text: string): Promise<string> {
  const sbx = await sandboxFor(ctx);
  path = await resolvePath(sbx, path);
  await writeSandboxFile(sbx, path, text);
  return `Saved ${text.length} characters to ${path} in the sandbox. Preview:\n${text.slice(0, 400)}${text.length > 400 ? "…" : ""}`;
}

async function permit(ctx: ToolContext, tool: string, action: string, domain: string): Promise<void> {
  if (ctx.mode === "auto" || ctx.allowedDomains.has(domain)) return;
  const decision = await ctx.askPermission({ tool, action, domain });
  if (decision === "deny") throw new Error("The user denied permission for this action. Ask them how they'd like to proceed.");
  if (decision === "site") ctx.allowedDomains.add(domain);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const SANDBOX_DOMAIN = "Docker Sandboxes";

/** The chat's sandbox, asking first (in ask mode) before one is created and billed. */
async function sandboxFor(ctx: ToolContext) {
  if (!ctx.sandbox) throw new Error("No Docker sandbox is set up. The user can enable one in Waypoint's Settings.");
  if (!(await ctx.sandbox.exists())) await permit(ctx, "sandbox", "start a Docker cloud sandbox (billed to your Docker subscription)", SANDBOX_DOMAIN);
  try {
    return await ctx.sandbox.get();
  } catch (e) {
    throw new Error(describeSandboxError(e));
  }
}
const truncate = (s: string, max: number) => (s.length > max ? s.slice(0, max) + `\n…[truncated at ${max} of ${s.length} characters]` : s);

// ---------- view_image ----------

const API_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
/** Size targets: everything viewed counts toward the request size limit (about 3 MB). */
const IMAGE_TARGETS = {
  normal: { maxEdge: 1200, maxBytes: 150_000 },
  high: { maxEdge: 1568, maxBytes: 600_000 },
} as const;
type ImageTarget = (typeof IMAGE_TARGETS)[keyof typeof IMAGE_TARGETS];

function sniffImageType(b: Uint8Array): string | null {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "image/gif";
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  if (b[0] === 0x42 && b[1] === 0x4d) return "image/bmp";
  if (b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0) return "image/x-icon";
  if ((b[0] === 0x49 && b[1] === 0x49) || (b[0] === 0x4d && b[1] === 0x4d)) return "image/tiff";
  const head = new TextDecoder().decode(b.subarray(0, 256)).trimStart();
  if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) return "image/svg+xml";
  if (new TextDecoder().decode(b.subarray(4, 12)).includes("ftyphei") || new TextDecoder().decode(b.subarray(4, 12)).includes("ftypmif1")) return "image/heic";
  return null;
}

/** An image file as API image content: passed through when it fits the target, else decoded, scaled and compressed. */
async function imageForModel(bytes: Uint8Array, path: string, target: ImageTarget): Promise<{ mediaType: string; base64: string; note: string }> {
  const { maxEdge, maxBytes } = target;
  const type = sniffImageType(bytes);
  if (!type) throw new Error(`${path} doesn't look like an image file. Check it with \`file ${path}\` in the sandbox.`);
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(new Blob([bytes as Uint8Array<ArrayBuffer>], { type }));
  } catch {
    /* can't decode in the browser (e.g. SVG, TIFF, HEIC) */
  }
  if (!bitmap) {
    if (API_IMAGE_TYPES.has(type) && bytes.length <= maxBytes)
      return { mediaType: type, base64: bytesToBase64(bytes), note: `${path} (${type}, ${(bytes.length / 1024).toFixed(0)} KB)` };
    throw new Error(`Can't display ${path} (${type}) directly. Convert it to PNG in the sandbox first (e.g. with ImageMagick: convert in.ext out.png, or Python's Pillow), then view the PNG.`);
  }
  const { width, height } = bitmap;
  const fits = Math.max(width, height) <= maxEdge && bytes.length <= maxBytes && API_IMAGE_TYPES.has(type);
  if (fits) {
    bitmap.close();
    return { mediaType: type, base64: bytesToBase64(bytes), note: `${path} (${width}×${height}, ${type}, ${Math.round(bytes.length / 1024)} KB)` };
  }
  // Scale to the target edge, then compress: PNG if that's already small (sharp text), else
  // JPEG at falling quality, then smaller sizes, until it fits the byte target.
  let scale = Math.min(1, maxEdge / Math.max(width, height));
  let blob: Blob | null = null;
  let w = width, h = height;
  for (let attempt = 0; attempt < 6; attempt++) {
    w = Math.max(1, Math.round(width * scale));
    h = Math.max(1, Math.round(height * scale));
    const canvas = new OffscreenCanvas(w, h);
    const g = canvas.getContext("2d")!;
    g.fillStyle = "#fff"; // JPEG has no transparency
    g.fillRect(0, 0, w, h);
    g.drawImage(bitmap, 0, 0, w, h);
    blob = await canvas.convertToBlob({ type: "image/png" });
    if (blob.size > maxBytes) blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.75 });
    if (blob.size > maxBytes) blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.55 });
    if (blob.size <= maxBytes || Math.max(w, h) <= 400) break;
    scale *= 0.75;
  }
  bitmap.close();
  const resized = w !== width || h !== height ? `, scaled from ${width}×${height} to ${w}×${h}` : "";
  const converted = type === "image/gif" ? ", first frame" : !API_IMAGE_TYPES.has(type) ? `, converted from ${type}` : "";
  return {
    mediaType: blob!.type,
    base64: bytesToBase64(new Uint8Array(await blob!.arrayBuffer())),
    note: `${path} (${width}×${height}${resized}${converted}, ${Math.round(blob!.size / 1024)} KB)`,
  };
}

function image(shot: cdp.Screenshot, note: string): Anthropic.ToolResultBlockParam["content"] {
  return [
    { type: "text", text: note },
    { type: "image", source: { type: "base64", media_type: shot.mediaType, data: shot.base64 } },
  ];
}

// ---------- execution ----------

/** Validates the model's input and runs the tool. Throws with a message the model can act on. */
export async function runTool(name: string, rawInput: unknown, ctx: ToolContext): Promise<ToolOutput> {
  if (!(name in schemas)) throw new Error(`Unknown tool "${name}".`);
  const parsed = schemas[name as ToolName].safeParse(rawInput);
  if (!parsed.success) throw new Error(`Invalid input for ${name}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")}`);
  const input = parsed.data as Record<string, unknown>;

  switch (name as ToolName) {
    case "tabs_context":
      return ctx.tabs.context();

    case "tabs_create": {
      const url = input.url as string | undefined;
      if (url) await permit(ctx, name, `open ${url} in a new tab`, hostOf(url));
      const tab = await chrome.tabs.create({ url: url ? (/^[a-z]+:/i.test(url) ? url : `https://${url}`) : undefined, active: true });
      await ctx.tabs.add(tab.id!);
      if (url) await waitForLoad(tab.id!);
      return `Opened tab ${tab.id}.\n${await ctx.tabs.context()}`;
    }

    case "navigate": {
      const tab = await resolveTab(ctx, input.tabId as number | undefined);
      const url = input.url as string;
      if (url === "back" || url === "forward") {
        if (url === "back") await chrome.tabs.goBack(tab.id!);
        else await chrome.tabs.goForward(tab.id!);
      } else {
        const full = /^[a-z]+:/i.test(url) ? url : `https://${url}`;
        if (hostOf(full) !== hostOf(tab.url ?? "")) await permit(ctx, name, `go to ${full}`, hostOf(full));
        await chrome.tabs.update(tab.id!, { url: full });
      }
      await sleep(300);
      await waitForLoad(tab.id!);
      const now = await chrome.tabs.get(tab.id!);
      return `Tab ${tab.id} is now at ${now.url}\nTitle: ${now.title}`;
    }

    case "read_page": {
      const tab = await resolveTab(ctx, input.tabId as number | undefined);
      const out = await callPage(tab.id!, "readPage", {
        filter: input.filter as string | undefined,
        refId: input.ref_id as string | undefined,
        depth: input.depth as number | undefined,
      });
      return truncate(out, (input.max_chars as number | undefined) ?? 50000);
    }

    case "find": {
      const tab = await resolveTab(ctx, input.tabId as number | undefined);
      return callPage(tab.id!, "find", input.query as string);
    }

    case "get_page_text": {
      const tab = await resolveTab(ctx, input.tabId as number | undefined);
      const text = await callPage(tab.id!, "pageText");
      if (input.save_to_sandbox_path) return saveToSandbox(ctx, input.save_to_sandbox_path as string, text);
      return truncate(text, (input.max_chars as number | undefined) ?? 50000);
    }

    case "form_input": {
      const tab = await resolveTab(ctx, input.tabId as number | undefined);
      await permit(ctx, name, `fill in ${input.ref} with "${String(input.value).slice(0, 60)}"`, hostOf(tab.url ?? ""));
      return callPage(tab.id!, "formInput", input.ref as string, input.value);
    }

    case "javascript_tool": {
      const tab = await resolveTab(ctx, input.tabId as number | undefined);
      let code = input.code as string | undefined;
      const path = input.sandbox_path as string | undefined;
      if (!code && !path) throw new Error("javascript_tool needs code or sandbox_path.");
      if (path) {
        const sbx = await sandboxFor(ctx);
        code = await sbx.files.read(await resolvePath(sbx, path), { encoding: "utf8", maxBytes: 2_000_000 });
      }
      await permit(ctx, name, path ? `run the sandbox script ${path} on the page` : "run JavaScript on the page", hostOf(tab.url ?? ""));
      const result = await cdp.evaluate(tab.id!, code!, ((input.timeout_seconds as number | undefined) ?? 30) * 1000);
      if (input.save_to_sandbox_path) return saveToSandbox(ctx, input.save_to_sandbox_path as string, result);
      return withDialogNote(tab.id!, truncate(result, 50000));
    }

    case "sandbox_exec": {
      const sbx = await sandboxFor(ctx);
      const command = input.command as string;
      const isSetup = command.includes("VENV=/opt/venv");
      // Make sure Python is set up before the first python/pip command. Tried once per
      // session; if it fails, the command still runs and the failure is reported.
      let setupNote = "";
      const s = ctx.sandbox!;
      if (!s.pythonReady && !s.pythonSetupTried && !isSetup && /\b(python3?|pip3?)\b/.test(command)) {
        s.pythonSetupTried = true;
        const check = await sbx.run(["sh", "-c", "test -f /opt/venv/.ready"]);
        if (check.exitCode === 0) s.pythonReady = true;
        else {
          const setup = await sbx.run(["sh", "-c", PYTHON_SETUP], undefined, { timeoutMs: 600_000, signal: ctx.signal });
          if (setup.exitCode === 0) {
            s.pythonReady = true;
            setupNote = `(Waypoint first ran the Python setup script: ${setup.stdout.trim().split("\n").pop()})\n`;
          } else {
            const out = `${setup.stdout}\n${setup.stderr}`.trim();
            setupNote = `(Waypoint's automatic Python setup failed with exit code ${setup.exitCode}; your command ran anyway. Setup output:\n${truncate(out || "(no output)", 4000)}\n)\n`;
          }
        }
      }
      const r = await sbx.run(["sh", "-c", command], input.working_dir ? { workingDir: input.working_dir as string } : undefined, {
        timeoutMs: ((input.timeout_seconds as number | undefined) ?? 120) * 1000,
        signal: ctx.signal,
      });
      if (isSetup && r.exitCode === 0) ctx.sandbox!.pythonReady = true;
      return setupNote + [
        `exit code: ${r.exitCode}${r.incomplete ? " (output truncated by the sandbox)" : ""}`,
        `--- stdout ---\n${truncate(r.stdout, 30000) || "(empty)"}`,
        `--- stderr ---\n${truncate(r.stderr, 15000) || "(empty)"}`,
      ].join("\n");
    }

    case "sandbox_write_file": {
      const sbx = await sandboxFor(ctx);
      const path = await resolvePath(sbx, input.path as string);
      await writeSandboxFile(sbx, path, input.content as string);
      if (input.executable) await sbx.run(["chmod", "+x", path]);
      return `Wrote ${(input.content as string).length} characters to ${path}${input.executable ? " (executable)" : ""}.`;
    }

    case "sandbox_read_file": {
      const sbx = await sandboxFor(ctx);
      const text = await sbx.files.read(await resolvePath(sbx, input.path as string), { encoding: "utf8", maxBytes: 4_000_000 });
      return truncate(text, (input.max_chars as number | undefined) ?? 50000);
    }

    case "view_image": {
      const sbx = await sandboxFor(ctx);
      const path = await resolvePath(sbx, input.path as string);
      const bytes = await sbx.files.read(path, { maxBytes: 60_000_000 });
      const question = input.question as string | undefined;
      // The vision helper looks at the image in its own request, so only text enters this conversation.
      if (ctx.describeImage && !input.direct) {
        const img = await imageForModel(bytes, path, IMAGE_TARGETS.high);
        const description = await ctx.describeImage(img, { path, question });
        return `Description of ${img.note} from the vision helper (a separate model call that looked at the image; you did not receive the image itself, so treat fine details as reported, not seen). For specific details, call view_image again with a question; use direct: true only if you must see it yourself.\n\n${description}`;
      }
      const img = await imageForModel(bytes, path, IMAGE_TARGETS[(input.detail as "normal" | "high" | undefined) ?? "normal"]);
      return [
        { type: "text", text: `Image: ${img.note}` },
        { type: "image", source: { type: "base64", media_type: img.mediaType as "image/png", data: img.base64 } },
      ];
    }

    case "compact_conversation": {
      ctx.compactRequested = true;
      return "Compaction scheduled: the conversation will be summarized and restarted from the summary before your next turn.";
    }

    case "sandbox_expose_port": {
      const sbx = await sandboxFor(ctx);
      const url = await exposePort(sbx, input.port as number);
      return `Port ${input.port} is published at ${url}\nOpen it in a tab with navigate if you need to see or test it.`;
    }

    case "update_plan": {
      const plan: PlanRequest = {
        summary: input.summary as string,
        sitesToVisit: (input.sitesToVisit as string[]) ?? [],
        approach: (input.approach as string[]) ?? [],
        checkInConditions: (input.checkInConditions as string[] | undefined) ?? [],
      };
      if (ctx.mode === "auto") return "Plan noted (the user has chosen to let you act without asking). Proceed.";
      const ok = await ctx.askPlanApproval(plan);
      if (!ok) return "The user did not approve this plan. Ask what they would like to change.";
      for (const s of plan.sitesToVisit) ctx.allowedDomains.add(hostOf(/^[a-z]+:/i.test(s) ? s : `https://${s}`));
      return "The user approved the plan. Actions on the listed sites are allowed for this chat. Proceed.";
    }

    case "web_fetch": {
      const url = input.url as string;
      if (!/^https?:\/\//i.test(url)) throw new Error("web_fetch needs an http(s) URL.");
      const res = await fetch(url, { credentials: "omit", redirect: "follow", signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)]) });
      const type = res.headers.get("content-type") ?? "";
      const raw = await res.text();
      const max = (input.max_chars as number | undefined) ?? 40000;
      if (/html|xml/i.test(type) && !/json/i.test(type)) {
        const { title, text } = htmlToText(raw);
        return `URL: ${res.url}\nStatus: ${res.status}\nTitle: ${title}\n\n${truncate(text, max)}`;
      }
      return `URL: ${res.url}\nStatus: ${res.status}\nContent-Type: ${type}\n\n${truncate(raw, max)}`;
    }

    case "share_file": {
      const fileName = input.file_name as string;
      let base64: string;
      if (input.sandbox_path) {
        const sbx = await sandboxFor(ctx);
        base64 = bytesToBase64(await sbx.files.read(await resolvePath(sbx, input.sandbox_path as string), { maxBytes: 50_000_000 }));
      } else if (typeof input.content === "string") {
        base64 = bytesToBase64(new TextEncoder().encode(input.content as string));
      } else throw new Error("share_file needs content or sandbox_path.");
      const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
      const mime = (input.mime_type as string | undefined) ?? MIME[ext] ?? (ext === "xlsx" ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" : "application/octet-stream");
      await ctx.shareFile({ name: fileName, mime, base64, description: input.description as string | undefined });
      return `Shared ${fileName} with the user (${Math.round((base64.length * 3) / 4 / 1024)} KB). It appears in the chat with preview, download and open buttons; don't repeat its contents in your reply.`;
    }

    case "tabs_close": {
      const id = input.tabId as number;
      if (!ctx.tabs.has(id)) throw new Error(`Tab ${id} isn't in this chat's tab group.`);
      await chrome.tabs.remove(id).catch(() => {});
      return `Closed tab ${id}.\n${await ctx.tabs.context()}`;
    }

    case "upload_file": {
      const tab = await resolveTab(ctx, input.tabId as number | undefined);
      const fileName = input.file_name as string;
      let base64: string;
      if (input.sandbox_path) {
        const sbx = await sandboxFor(ctx);
        base64 = bytesToBase64(await sbx.files.read(await resolvePath(sbx, input.sandbox_path as string), { maxBytes: 25_000_000 }));
      } else if (typeof input.content === "string") {
        base64 = bytesToBase64(new TextEncoder().encode(input.content as string));
      } else throw new Error("upload_file needs content or sandbox_path.");
      const mime = (input.mime_type as string | undefined) ?? MIME[fileName.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";
      await permit(ctx, name, `attach ${fileName} to an upload field`, hostOf(tab.url ?? ""));
      return callPage(tab.id!, "setFiles", input.ref as string, fileName, base64, mime);
    }

    case "handle_dialog": {
      const tab = await resolveTab(ctx, input.tabId as number | undefined, { allowDialog: true });
      const dialog = cdp.openDialog(tab.id!);
      if (!dialog) return "No dialog is open in that tab.";
      const accept = input.action === "accept";
      if (accept && dialog.type !== "alert") await permit(ctx, name, `click OK on the dialog "${dialog.message.slice(0, 80)}"`, hostOf(tab.url ?? ""));
      await cdp.handleDialog(tab.id!, accept, input.prompt_text as string | undefined);
      return `${accept ? "Accepted" : "Dismissed"} the ${dialog.type} dialog "${dialog.message}".`;
    }

    case "read_console_messages": {
      const tab = await resolveTab(ctx, input.tabId as number | undefined, { allowDialog: true });
      await cdp.watchConsole(tab.id!);
      const entries = cdp.consoleMessages(tab.id!, {
        pattern: input.pattern as string | undefined,
        onlyErrors: input.only_errors as boolean | undefined,
        limit: input.limit as number | undefined,
        clear: input.clear as boolean | undefined,
      });
      if (!entries.length) return "No console messages captured yet (capture starts when Waypoint first works in the tab; reload the page to see load-time messages).";
      return truncate(entries.map((e) => `[${e.level}] ${e.text}${e.url ? `  (${e.url.split("/").pop()})` : ""}`).join("\n"), 30000);
    }

    case "TodoWrite": {
      ctx.setTodos(input.todos as TodoItem[]);
      return "Todo list updated.";
    }

    case "computer":
      return computer(input, ctx);
  }
}

async function computer(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  const tab = await resolveTab(ctx, input.tabId as number | undefined);
  const id = tab.id!;
  const domain = hostOf(tab.url ?? "");
  const action = input.action as string;
  const coordinate = input.coordinate as [number, number] | undefined;
  const ref = input.ref as string | undefined;

  const point = async (): Promise<{ x: number; y: number }> => {
    if (ref) return callPage(id, "refCenter", ref);
    if (coordinate) return cdp.toCss(id, coordinate[0], coordinate[1]);
    throw new Error(`${action} needs a coordinate or a ref.`);
  };
  const where = () => (ref ? ref : coordinate ? `(${coordinate[0]}, ${coordinate[1]})` : "");

  switch (action) {
    case "screenshot": {
      const shot = await withOverlayHidden(id, () => cdp.screenshot(id));
      return image(shot, `Screenshot of tab ${id} (${shot.width}x${shot.height}). ${tab.title ?? ""} — ${tab.url ?? ""}`);
    }
    case "zoom": {
      const region = input.region as [number, number, number, number] | undefined;
      if (!region) throw new Error("zoom needs a region (x0, y0, x1, y1).");
      const shot = await withOverlayHidden(id, () => cdp.zoom(id, region));
      return image(shot, `Zoomed view of (${region.join(", ")}) in tab ${id}. Click coordinates still refer to the full screenshot.`);
    }
    case "wait":
      await sleep(((input.duration as number | undefined) ?? 1) * 1000);
      return `Waited ${(input.duration as number | undefined) ?? 1}s.`;
    case "scroll": {
      const dir = (input.scroll_direction as "up" | "down" | "left" | "right" | undefined) ?? "down";
      const ticks = (input.scroll_amount as number | undefined) ?? 3;
      const p = coordinate || ref ? await point() : { x: Math.round((tab.width ?? 800) / 2), y: Math.round((tab.height ?? 600) / 2) };
      await movePointer(id, p.x, p.y);
      await cdp.scroll(id, p.x, p.y, dir, ticks);
      await sleep(250);
      return `Scrolled ${dir} ${ticks} ticks.`;
    }
    case "scroll_to":
      if (!ref) throw new Error("scroll_to needs a ref.");
      return callPage(id, "scrollToRef", ref);
    case "hover": {
      const p = await point();
      await movePointer(id, p.x, p.y);
      await cdp.mouseMove(id, p.x, p.y);
      await sleep(300);
      return `Hovering over ${where()}.`;
    }
    case "left_click":
    case "right_click":
    case "double_click":
    case "triple_click": {
      await permit(ctx, "computer", `${action.replace("_", " ")} ${where()}`, domain);
      const p = await point();
      await movePointer(id, p.x, p.y, true);
      const count = action === "double_click" ? 2 : action === "triple_click" ? 3 : 1;
      await cdp.click(id, p.x, p.y, { button: action === "right_click" ? "right" : "left", count, modifiers: input.modifiers as string | undefined });
      await sleep(400);
      return withDialogNote(id, `${action.replace("_", " ")} at ${where()} done.`);
    }
    case "left_click_drag": {
      const start = input.start_coordinate as [number, number] | undefined;
      if (!start || !coordinate) throw new Error("left_click_drag needs start_coordinate and coordinate.");
      await permit(ctx, "computer", `drag from (${start}) to (${coordinate})`, domain);
      const from = cdp.toCss(id, start[0], start[1]);
      const to = cdp.toCss(id, coordinate[0], coordinate[1]);
      await movePointer(id, from.x, from.y);
      const glide = movePointer(id, to.x, to.y); // pointer follows the drag
      await cdp.drag(id, from, to);
      await glide;
      await sleep(300);
      return `Dragged from (${start.join(", ")}) to (${coordinate.join(", ")}).`;
    }
    case "type": {
      const text = input.text as string | undefined;
      if (text === undefined) throw new Error("type needs text.");
      await permit(ctx, "computer", `type "${text.slice(0, 60)}${text.length > 60 ? "…" : ""}"`, domain);
      await cdp.typeText(id, text);
      return `Typed ${text.length} characters.`;
    }
    case "key": {
      const text = input.text as string | undefined;
      if (!text) throw new Error('key needs text, e.g. "Enter" or "ctrl+a".');
      await permit(ctx, "computer", `press ${text}`, domain);
      await cdp.pressKeys(id, text, (input.repeat as number | undefined) ?? 1);
      await sleep(250);
      return withDialogNote(id, `Pressed ${text}${(input.repeat as number | undefined) ? ` ×${input.repeat}` : ""}.`);
    }
  }
  throw new Error(`Unknown computer action "${action}".`);
}
