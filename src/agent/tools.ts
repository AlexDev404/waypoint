import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import prompts from "@/prompts/prompts.json";
import * as cdp from "@/browser/cdp";
import { callPage, movePointer, waitForLoad, withOverlayHidden, type TabSession } from "@/browser/page";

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
    code: z.string().describe("JavaScript run in the page as the body of an async function; use `return` to send back a value (JSON-serializable)."),
    tabId,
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
    "Run JavaScript in the page (main world, not blocked by the page's Content Security Policy). The code is the body of an async function; `return` a JSON-serializable value. Use for reading data, dropdowns and anything awkward with clicks.",
  update_plan: promptTools.update_plan?.description ?? "Present a plan to the user for approval before proceeding.",
  TodoWrite: promptTools.TodoWrite?.description ?? "Create and update a task list for multi-step work.",
};

function inputSchema(s: z.ZodType): Anthropic.Tool.InputSchema {
  const { $schema: _drop, ...rest } = z.toJSONSchema(s) as Record<string, unknown>;
  return rest as Anthropic.Tool.InputSchema;
}

export const TOOLS: Anthropic.Tool[] = (Object.keys(schemas) as ToolName[]).map((name) => ({
  name,
  description: descriptions[name],
  input_schema: inputSchema(schemas[name]),
}));

// ---------- helpers ----------

function hostOf(url: string): string {
  try {
    return new URL(url).hostname || url;
  } catch {
    return url;
  }
}

async function resolveTab(ctx: ToolContext, id: number | undefined): Promise<chrome.tabs.Tab> {
  const tabIdv = id ?? ctx.tabs.initialTabId;
  if (!ctx.tabs.has(tabIdv)) throw new Error(`Tab ${tabIdv} isn't in this chat's tab group. Call tabs_context to see the available tabs.`);
  try {
    return await chrome.tabs.get(tabIdv);
  } catch {
    throw new Error(`Tab ${tabIdv} was closed. Call tabs_context to see the available tabs.`);
  }
}

async function permit(ctx: ToolContext, tool: string, action: string, domain: string): Promise<void> {
  if (ctx.mode === "auto" || ctx.allowedDomains.has(domain)) return;
  const decision = await ctx.askPermission({ tool, action, domain });
  if (decision === "deny") throw new Error("The user denied permission for this action. Ask them how they'd like to proceed.");
  if (decision === "site") ctx.allowedDomains.add(domain);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const truncate = (s: string, max: number) => (s.length > max ? s.slice(0, max) + `\n…[truncated at ${max} of ${s.length} characters]` : s);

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
      return truncate(await callPage(tab.id!, "pageText"), (input.max_chars as number | undefined) ?? 50000);
    }

    case "form_input": {
      const tab = await resolveTab(ctx, input.tabId as number | undefined);
      await permit(ctx, name, `fill in ${input.ref} with "${String(input.value).slice(0, 60)}"`, hostOf(tab.url ?? ""));
      return callPage(tab.id!, "formInput", input.ref as string, input.value);
    }

    case "javascript_tool": {
      const tab = await resolveTab(ctx, input.tabId as number | undefined);
      await permit(ctx, name, "run JavaScript on the page", hostOf(tab.url ?? ""));
      return truncate(await cdp.evaluate(tab.id!, input.code as string), 50000);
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
      return `${action.replace("_", " ")} at ${where()} done.`;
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
      return `Pressed ${text}${(input.repeat as number | undefined) ? ` ×${input.repeat}` : ""}.`;
    }
  }
  throw new Error(`Unknown computer action "${action}".`);
}
