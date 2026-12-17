import Anthropic from "@anthropic-ai/sdk";
import { webSearchEnabled, type Settings } from "@/lib/settings";
import { buildSystem } from "./system";
import { isPayloadTooLarge, PayloadTooLargeError, pruneImages, requestBytes, stripThinking, summarizeConversation, summaryMessage } from "./context";
import { runTool, toolDefinitions, type ToolContext, type ToolOutput } from "./tools";

export interface ToolCallView {
  id: string;
  name: string;
  input: Record<string, unknown>;
  status: "running" | "done" | "error";
  /** Short text result (first ~400 chars) for the collapsible row. */
  summary?: string;
  /** data: URL of a screenshot result, if any. */
  image?: string;
}

export interface AgentEvents {
  onTurnStart(): void;
  onText(delta: string): void;
  onThinking(delta: string): void;
  onToolStart(call: ToolCallView): void;
  onToolEnd(call: ToolCallView): void;
  /** The conversation was compacted into a summary (sizes in bytes). */
  onCompact?(info: { before: number; after: number; reason: "auto" | "agent" }): void;
  /** Status line while compacting. */
  onCompacting?(): void;
  /** Final status for the whole run. */
  onStop(reason: "end_turn" | "refusal" | "cancelled" | "max_tokens" | "error", detail?: string): void;
}

export interface RunOptions {
  client: Anthropic;
  settings: Settings;
  model: string;
  /** Conversation so far, ending with the new user message. Mutated in place. */
  history: Anthropic.MessageParam[];
  ctx: ToolContext;
  events: AgentEvents;
}

function summarize(out: ToolOutput): { summary: string; image?: string } {
  if (typeof out === "string") return { summary: out.slice(0, 400) };
  let summary = "";
  let image: string | undefined;
  for (const b of out ?? []) {
    if (b.type === "text") summary += b.text;
    if (b.type === "image" && b.source.type === "base64") image = `data:${b.source.media_type};base64,${b.source.data}`;
  }
  return { summary: summary.slice(0, 400), image };
}

/** Manual streaming tool-use loop (human-in-the-loop permissions need the manual form). */
export async function runAgent({ client, settings, model, history, ctx, events }: RunOptions): Promise<void> {
  const system = buildSystem(settings, model, { sandbox: !!ctx.sandbox, webSearch: webSearchEnabled(settings) });
  const tools = toolDefinitions({ sandbox: !!ctx.sandbox, webSearch: webSearchEnabled(settings) });
  let lastTabContext = await ctx.tabs.context();
  let retries = 0;
  let truncations = 0;
  // Edited history (pruned images, compaction) can make a server reject carried-over thinking blocks.
  let edited = false;
  let strippedThinking = false;
  const limit = Math.max(0.5, settings.contextLimitMB) * 1024 * 1024;

  // First turn: tell the model which tabs it has.
  const first = history[history.length - 1];
  if (first?.role === "user") {
    const content = typeof first.content === "string" ? [{ type: "text" as const, text: first.content }] : first.content;
    first.content = [...content, { type: "text", text: `<system-reminder>${lastTabContext}</system-reminder>` }];
  }

  while (true) {
    if (ctx.signal.aborted) return events.onStop("cancelled");

    // Stay under the request size limit: keep only recent images, compact when close.
    if (pruneImages(history) > 0) edited = true;
    let size = requestBytes([system, tools, history]);
    if (ctx.compactRequested || size > limit * 0.8) {
      const reason = ctx.compactRequested ? "agent" : "auto";
      ctx.compactRequested = false;
      events.onCompacting?.();
      const summary = await summarizeConversation(client, model, settings.maxTokens, history, ctx.signal);
      const restart = summaryMessage(summary);
      lastTabContext = await ctx.tabs.context();
      restart.content = [{ type: "text", text: restart.content as string }, { type: "text", text: `<system-reminder>${lastTabContext}</system-reminder>` }];
      history.splice(0, history.length, restart);
      edited = true;
      const after = requestBytes([system, tools, history]);
      events.onCompact?.({ before: size, after, reason });
      size = after;
    }
    events.onTurnStart();

    const stream = client.messages.stream(
      {
        model,
        max_tokens: settings.maxTokens,
        system,
        tools,
        messages: history,
        ...(settings.thinking ? { thinking: { type: "adaptive", display: "summarized" } } : {}),
        ...(settings.effort !== "default" ? { output_config: { effort: settings.effort } } : {}),
      } as Anthropic.MessageStreamParams,
      { signal: ctx.signal },
    );
    stream.on("text", (d) => events.onText(d));
    stream.on("thinking", (d) => events.onThinking(d));

    let message: Anthropic.Message;
    try {
      message = await stream.finalMessage();
      retries = 0;
    } catch (err) {
      if (ctx.signal.aborted) return events.onStop("cancelled");
      if (isPayloadTooLarge(err)) throw new PayloadTooLargeError(size);
      if (err instanceof Anthropic.APIError && err.status === 400 && edited && !strippedThinking) {
        stripThinking(history);
        strippedThinking = true;
        continue;
      }
      // API errors are final; a dropped connection or unparseable tool JSON is retried.
      if (err instanceof Anthropic.APIError || retries++ >= 2) throw err;
      continue;
    }

    if (message.stop_reason === "refusal") {
      // Never run tools from a refused turn, and don't keep a half-written tool call in history.
      return events.onStop("refusal", (message as Anthropic.Message & { stop_details?: { explanation?: string } }).stop_details?.explanation);
    }

    history.push({ role: "assistant", content: message.content });

    if (message.stop_reason === "pause_turn") continue;

    const toolUses = message.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
    if (toolUses.length === 0) return events.onStop(message.stop_reason === "max_tokens" ? "max_tokens" : "end_turn");

    const results: Anthropic.ToolResultBlockParam[] = [];

    if (message.stop_reason === "max_tokens") {
      // A tool input cut off at max_tokens can parse as a valid but truncated object: don't run it.
      for (const t of toolUses) {
        results.push({ type: "tool_result", tool_use_id: t.id, is_error: true, content: "Your tool call was cut off by the output token limit. Try again with a shorter input." });
      }
      history.push({ role: "user", content: results });
      if (++truncations > 2) return events.onStop("max_tokens", "Tool calls kept exceeding the output limit. Raise Max tokens in Settings.");
      continue;
    }
    truncations = 0;

    for (const t of toolUses) {
      const view: ToolCallView = { id: t.id, name: t.name, input: (t.input ?? {}) as Record<string, unknown>, status: "running" };
      if (ctx.signal.aborted) {
        results.push({ type: "tool_result", tool_use_id: t.id, is_error: true, content: "Cancelled by the user." });
        continue;
      }
      events.onToolStart(view);
      try {
        const out = await runTool(t.name, t.input, ctx);
        results.push({ type: "tool_result", tool_use_id: t.id, content: out });
        events.onToolEnd({ ...view, status: "done", ...summarize(out) });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        results.push({ type: "tool_result", tool_use_id: t.id, is_error: true, content: msg });
        events.onToolEnd({ ...view, status: "error", summary: msg });
      }
    }

    // All results in one user message, plus the tab list when it changed.
    const content: (Anthropic.ToolResultBlockParam | Anthropic.TextBlockParam)[] = [...results];
    const tabContext = await ctx.tabs.context();
    if (tabContext !== lastTabContext) {
      content.push({ type: "text", text: `<system-reminder>${tabContext}</system-reminder>` });
      lastTabContext = tabContext;
    }
    history.push({ role: "user", content });

    if (ctx.signal.aborted) return events.onStop("cancelled");
  }
}
