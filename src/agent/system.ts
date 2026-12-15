import type Anthropic from "@anthropic-ai/sdk";
import prompts from "@/prompts/prompts.json";
import type { Settings } from "@/lib/settings";

const P = prompts as {
  systemPrompt: string;
  multipleTabsPrompt: string;
  explicitPermissionsPrompt: string | null;
  toolUsagePrompt: string | null;
};

export function isMac(): boolean {
  const ua = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ?? navigator.platform;
  return /mac/i.test(ua);
}

/** Readable name for {{modelName}}: "claude-opus-5-5" -> "Opus 5.5"; other IDs as-is. */
export function modelDisplayName(id: string): string {
  const m = id.match(/^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d+))?/i);
  if (!m) return id;
  const family = m[1][0].toUpperCase() + m[1].slice(1).toLowerCase();
  return `${family} ${m[2]}${m[3] ? `.${m[3]}` : ""}`;
}

function fill(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (all, k: string) => vars[k] ?? all);
}

export function buildSystem(settings: Settings, model: string): Anthropic.TextBlockParam[] {
  const mac = isMac();
  const vars = {
    // Date only: a timestamp would change every request and defeat prompt caching.
    currentDateTime: new Date().toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" }),
    currentDate: new Date().toLocaleDateString("en-US"),
    modelName: modelDisplayName(model),
    platform: mac ? "macOS" : "Windows/Linux",
    platformModifier: mac ? "cmd" : "ctrl",
  };

  const blocks: string[] = [
    fill(P.systemPrompt, vars),
    `Platform-specific information:\n- You are on a ${vars.platform} system\n- Use "${vars.platformModifier}" as the modifier key for keyboard shortcuts (e.g. "${vars.platformModifier}+a" to select all, "${vars.platformModifier}+c" to copy, "${vars.platformModifier}+v" to paste)`,
    P.multipleTabsPrompt,
  ];
  if (settings.includeExplicitPermissionsPrompt && P.explicitPermissionsPrompt) blocks.push(P.explicitPermissionsPrompt);
  if (settings.includeToolUsagePrompt && P.toolUsagePrompt) blocks.push(P.toolUsagePrompt);

  const out: Anthropic.TextBlockParam[] = blocks.map((text) => ({ type: "text", text }));
  // Everything above is stable for the day: cache it. Custom instructions follow, uncached.
  out[out.length - 1].cache_control = { type: "ephemeral" };
  if (settings.customInstructions.trim()) out.push({ type: "text", text: `User's custom instructions:\n${settings.customInstructions.trim()}` });
  return out;
}
