// Keeps the conversation under the server's request size limit (about 3 MB by default):
// measures each request, keeps only the most recent images, and compacts the conversation
// into a summary when it gets close to the limit.
import Anthropic from "@anthropic-ai/sdk";

type Msg = Anthropic.MessageParam;

export const KEEP_IMAGES = 3;

/** Bytes the request body will take (what the server's size limit counts). */
export function requestBytes(parts: unknown[]): number {
  let n = 0;
  for (const p of parts) n += new TextEncoder().encode(JSON.stringify(p)).length;
  return n;
}

export const formatMB = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(2)} MB` : `${Math.round(bytes / 1024)} KB`);

type Block = Exclude<Msg["content"], string>[number];

/** Every image block in the history, oldest first, with a way to replace it. */
function imageSlots(history: Msg[]): { replace: (text: string) => void }[] {
  const slots: { replace: (text: string) => void }[] = [];
  for (const m of history) {
    if (typeof m.content === "string") continue;
    const blocks = m.content as Block[];
    blocks.forEach((b, i) => {
      if (b.type === "image") slots.push({ replace: (text) => (blocks[i] = { type: "text", text }) });
      if (b.type === "tool_result" && Array.isArray(b.content)) {
        const inner = b.content;
        inner.forEach((c, j) => {
          if (c.type === "image") slots.push({ replace: (text) => (inner[j] = { type: "text", text }) });
        });
      }
    });
  }
  return slots;
}

const REMOVED = "[Image removed to keep the conversation small. Take a new screenshot or view the file again if you need to see it.]";

/** Replace all but the `keep` most recent images with a note. Returns how many were removed. */
export function pruneImages(history: Msg[], keep = KEEP_IMAGES): number {
  const slots = imageSlots(history);
  const old = slots.slice(0, Math.max(0, slots.length - keep));
  for (const s of old) s.replace(REMOVED);
  return old.length;
}

/** Drop thinking blocks (needed if the server rejects edited history that still carries them). */
export function stripThinking(history: Msg[]): void {
  for (const m of history) {
    if (m.role !== "assistant" || typeof m.content === "string") continue;
    m.content = (m.content as Block[]).filter((b) => b.type !== "thinking" && b.type !== "redacted_thinking");
  }
}

// ---------- compaction ----------

/** Adapted from the compact-summary skill: a dense, detail-preserving summary to restart from. */
const COMPACT_SYSTEM = `You write compact summaries of browser-agent conversations so the conversation can restart from the summary without losing technical fidelity. The transcript below is the full conversation so far between a user and an AI agent that controls the user's browser (and possibly a Docker sandbox).

Write a dense, detail-preserving summary of the whole conversation. Cover:
- Current task / goal: what the user wants right now, in their words where it matters.
- Progress: what has been done, what worked, what failed and why.
- Decisions made: choices, rejected alternatives, reasons, and anything the user approved or refused.
- Key technical details: sites, tabs (ids, titles, URLs), page structure and selectors that worked, data shapes, settings.
- File paths & artifacts: every path, filename, download or shared file mentioned (sandbox paths included).
- Commands and scripts run: notable ones and their outcomes.
- Open questions / blockers: anything unresolved or pending.
- Next steps: exactly what was about to happen before this summary.

Format: dense, precise prose or tight bullet points; optimize for information density over readability. No preamble, no header, no fluff. A capable agent picking up this summary cold must be able to continue without re-reading the original conversation. Images were not kept: describe what earlier images showed only if the conversation says so.`;

function blockText(b: Block, limit: number): string {
  const cut = (s: string) => (s.length > limit ? `${s.slice(0, limit)}… [${s.length - limit} more characters]` : s);
  switch (b.type) {
    case "text":
      return cut(b.text);
    case "image":
      return "[image]";
    case "tool_use":
      return `[tool call ${b.name}] ${cut(JSON.stringify(b.input))}`;
    case "tool_result": {
      const c = typeof b.content === "string" ? b.content : (b.content ?? []).map((x) => (x.type === "text" ? x.text : x.type === "image" ? "[image]" : `[${x.type}]`)).join("\n");
      return `[tool result${b.is_error ? " (error)" : ""}] ${cut(c)}`;
    }
    case "thinking":
    case "redacted_thinking":
      return "";
    default:
      return `[${b.type}]`;
  }
}

/** Plain-text transcript of the history, kept under maxChars by trimming long blocks. */
export function transcript(history: Msg[], maxChars = 600_000): string {
  for (const limit of [8000, 3000, 1000, 300]) {
    const lines = history.map((m) => {
      const body = typeof m.content === "string" ? m.content : (m.content as Block[]).map((b) => blockText(b, limit)).filter(Boolean).join("\n");
      return `### ${m.role === "user" ? "User / tool results" : "Agent"}\n${body}`;
    });
    const text = lines.join("\n\n");
    if (text.length <= maxChars || limit === 300) return text.length <= maxChars ? text : text.slice(-maxChars);
  }
  return "";
}

/** Summarize the conversation with the same model (separate request, images left out). */
export async function summarizeConversation(client: Anthropic, model: string, maxTokens: number, history: Msg[], signal?: AbortSignal): Promise<string> {
  const stream = client.messages.stream(
    {
      model,
      max_tokens: Math.min(maxTokens, 16_000),
      system: COMPACT_SYSTEM,
      messages: [{ role: "user", content: `<transcript>\n${transcript(history)}\n</transcript>\n\nWrite the summary now.` }],
    },
    { signal },
  );
  const msg = await stream.finalMessage();
  const text = msg.content.filter((b): b is Anthropic.TextBlock => b.type === "text").map((b) => b.text).join("\n").trim();
  if (!text) throw new Error("The summary came back empty.");
  return text;
}

/** The single message a compacted conversation restarts from. */
export function summaryMessage(summary: string): Msg {
  return {
    role: "user",
    content: `<conversation_summary>\nThe conversation was compacted to stay under the request size limit. This summary replaces everything before this point; images and full tool outputs were not kept.\n\n${summary}\n</conversation_summary>\n\nContinue the task from where it left off, using the summary above. If you need to see a page or image again, take a new screenshot or view it again.`,
  };
}

/** HTTP 413 from the server: the request was too large. */
export function isPayloadTooLarge(err: unknown): boolean {
  if (err instanceof Anthropic.APIError && err.status === 413) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /\b413\b|request entity too large|payload too large|request too large/i.test(msg);
}

export class PayloadTooLargeError extends Error {
  constructor(readonly bytes: number) {
    super(`The server rejected the request as too large (HTTP 413, ${formatMB(bytes)}).`);
  }
}
