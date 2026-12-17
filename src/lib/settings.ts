export type Effort = "default" | "low" | "medium" | "high" | "xhigh" | "max";
export type PermissionMode = "ask" | "auto";
export type SandboxSize = "micro" | "small" | "medium" | "large";

export interface Settings {
  apiKey: string;
  /** Empty = https://api.anthropic.com */
  baseUrl: string;
  model: string;
  effort: Effort;
  maxTokens: number;
  /** Send `thinking: {type: "adaptive", display: "summarized"}`. Turn off for servers that reject it. */
  thinking: boolean;
  permissionMode: PermissionMode;
  includeExplicitPermissionsPrompt: boolean;
  includeToolUsagePrompt: boolean;
  customInstructions: string;
  /** Request size limit of the server, in MB; the chat is compacted at 80% of it. */
  contextLimitMB: number;
  /** How view_image shows images: a helper describes them (small), or the agent sees them directly. */
  imageViewing: "helper" | "direct";
  /** How many sent messages the Up arrow can recall. */
  inputHistorySize: number;
  /** Anthropic server-side web search. "auto": on for Anthropic's API, off for custom servers. */
  webSearch: "auto" | "on" | "off";
  /** Docker cloud sandboxes for running scripts. */
  sandboxEnabled: boolean;
  dockerId: string;
  dockerPat: string;
  /** Kit reference such as "sbx/shell:3"; empty to use sandboxImage instead. */
  sandboxKit: string;
  /** Idle minutes before Docker acts on the sandbox (counted from its last use). */
  sandboxTimeoutMinutes: number;
  /** What Docker does at the timeout: stop (files kept, restarted on next use) or delete. */
  sandboxOnTimeout: "stop" | "delete";
  /** Reset the timeout each time the agent uses the sandbox. Off: it times out on schedule and restarts on next use. */
  sandboxExtendWhileInUse: boolean;
  sandboxImage: string;
  sandboxSize: SandboxSize;
  /** "chat": each chat gets its own sandbox. "shared": one sandbox for all chats. */
  sandboxScope: "chat" | "shared";
  /** Per-chat sandboxes only: delete when each task ends (otherwise when the chat is deleted). */
  sandboxDeleteAfterTask: boolean;
  /** Advanced: API addresses (defaults are Docker's servers). */
  sandboxApiBase: string;
  dockerTokenUrl: string;
}

export const DEFAULT_SETTINGS: Settings = {
  apiKey: "",
  baseUrl: "",
  model: "claude-opus-5-5",
  effort: "high",
  maxTokens: 64000,
  thinking: true,
  permissionMode: "ask",
  includeExplicitPermissionsPrompt: true,
  includeToolUsagePrompt: false,
  customInstructions: "",
  contextLimitMB: 3,
  imageViewing: "helper",
  inputHistorySize: 50,
  webSearch: "auto",
  sandboxEnabled: false,
  dockerId: "",
  dockerPat: "",
  sandboxKit: "sbx/shell:3",
  sandboxTimeoutMinutes: 30,
  sandboxOnTimeout: "stop",
  sandboxExtendWhileInUse: false,
  sandboxImage: "ubuntu:24.04",
  sandboxSize: "micro",
  sandboxScope: "chat",
  sandboxDeleteAfterTask: false,
  sandboxApiBase: "",
  dockerTokenUrl: "",
};

export function webSearchEnabled(s: Settings): boolean {
  return s.webSearch === "on" || (s.webSearch === "auto" && !s.baseUrl);
}

export function sandboxConfigured(s: Settings): boolean {
  return s.sandboxEnabled && !!s.dockerId && !!s.dockerPat;
}

export const SETTINGS_KEY = "settings";
const KEY = SETTINGS_KEY;

export async function loadSettings(): Promise<Settings> {
  const stored = (await chrome.storage.local.get(KEY))[KEY] as Partial<Settings> | undefined;
  return { ...DEFAULT_SETTINGS, ...stored };
}

export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const next = { ...(await loadSettings()), ...patch };
  next.baseUrl = normalizeBaseUrl(next.baseUrl);
  await chrome.storage.local.set({ [KEY]: next });
  await syncOriginRule(next.baseUrl);
  return next;
}

/** Trims and strips trailing slashes; throws on anything that isn't http(s). */
export function normalizeBaseUrl(raw: string): string {
  const v = raw.trim();
  if (!v) return "";
  const u = new URL(v);
  if (u.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(u.hostname)) {
    throw new Error("Base URL must use https:// (plain http is allowed only for localhost).");
  }
  return u.href.replace(/\/+$/, "");
}


// Some Anthropic-compatible servers reject `Origin: chrome-extension://…`. For a custom
// base URL, rewrite Origin to that server's own origin (looks same-origin to it).
// Applies only to URLs under the base URL; removed when the base URL is cleared.
const ORIGIN_RULE_ID = 1;

export async function syncOriginRule(baseUrl: string): Promise<void> {
  const update: chrome.declarativeNetRequest.UpdateRuleOptions = { removeRuleIds: [ORIGIN_RULE_ID] };
  if (baseUrl) {
    update.addRules = [
      {
        id: ORIGIN_RULE_ID,
        priority: 1,
        action: {
          type: "modifyHeaders" as chrome.declarativeNetRequest.RuleActionType,
          requestHeaders: [
            {
              header: "origin",
              operation: "set" as chrome.declarativeNetRequest.HeaderOperation,
              value: new URL(baseUrl).origin,
            },
          ],
        },
        condition: {
          urlFilter: `|${baseUrl}/`,
          resourceTypes: ["xmlhttprequest", "other"] as chrome.declarativeNetRequest.ResourceType[],
        },
      },
    ];
  }
  await chrome.declarativeNetRequest.updateDynamicRules(update);
}

export async function originRuleStatus(): Promise<string | null> {
  const rule = (await chrome.declarativeNetRequest.getDynamicRules()).find((r) => r.id === ORIGIN_RULE_ID);
  return rule?.action.requestHeaders?.find((h) => h.header === "origin")?.value ?? null;
}
