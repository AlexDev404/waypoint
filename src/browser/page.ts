// Calls into the content script (window.__waypoint) and manages the agent's tab group.
import { isControllableUrl } from "./cdp";

type PageApi = {
  readPage(o: { filter?: string; refId?: string; depth?: number }): string;
  find(query: string): string;
  pageText(): string;
  formInput(ref: string, value: unknown): string;
  refCenter(ref: string): { x: number; y: number };
  scrollToRef(ref: string): string;
  indicator(on: boolean): void;
  overlayVisible(visible: boolean): void;
  pointerTo(x: number, y: number, ripple?: boolean): Promise<void>;
  setFiles(ref: string, name: string, base64: string, mime: string): string;
};

async function ensureInjected(tabId: number): Promise<void> {
  const tab = await chrome.tabs.get(tabId);
  if (!isControllableUrl(tab.url)) throw new Error(`Chrome doesn't allow extensions to read ${tab.url}. Navigate to a regular web page first.`);
  const [probe] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => typeof (globalThis as unknown as { __waypoint?: unknown }).__waypoint === "object",
  });
  if (!probe?.result) await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
}

/** Run one page-API method in the tab and return its result (errors are rethrown). */
export async function callPage<K extends keyof PageApi>(tabId: number, method: K, ...args: Parameters<PageApi[K]>): Promise<Awaited<ReturnType<PageApi[K]>>> {
  await ensureInjected(tabId);
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    args: [method, args] as [string, unknown[]],
    // async: page methods may return promises (e.g. the pointer animation); executeScript awaits them.
    func: async (m: string, a: unknown[]) => {
      try {
        const api = (globalThis as unknown as { __waypoint: Record<string, (...x: unknown[]) => unknown> }).__waypoint;
        return { ok: true, value: await api[m](...a) };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  });
  const r = res?.result as { ok: boolean; value?: unknown; error?: string } | undefined;
  if (!r) throw new Error("The page didn't respond (it may be navigating). Try again.");
  if (!r.ok) throw new Error(r.error);
  return r.value as Awaited<ReturnType<PageApi[K]>>;
}

export async function setIndicator(tabId: number, on: boolean): Promise<void> {
  try {
    await callPage(tabId, "indicator", on);
  } catch {
    /* restricted page or mid-navigation: cosmetic only */
  }
}

/** Cosmetic: glide the on-page pointer to (x, y) CSS px. Never fails the action. */
export async function movePointer(tabId: number, x: number, y: number, ripple = false): Promise<void> {
  try {
    await callPage(tabId, "pointerTo", x, y, ripple);
  } catch {
    /* overlay is decoration only */
  }
}

/** Run fn with the overlay hidden (so screenshots don't show it). */
export async function withOverlayHidden<T>(tabId: number, fn: () => Promise<T>): Promise<T> {
  await callPage(tabId, "overlayVisible", false).catch(() => {});
  try {
    return await fn();
  } finally {
    await callPage(tabId, "overlayVisible", true).catch(() => {});
  }
}

export async function waitForLoad(tabId: number, timeoutMs = 15000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === "complete") return;
    await new Promise((r) => setTimeout(r, 200));
  }
}

// ---------- tab group ----------

export interface TabInfo { tabId: number; title: string; url: string }

/** The tabs this chat may use: the tab it started in plus any it opened. */
const shorten = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);

/**
 * URLs as shown to the model. A data: URL carries the whole file (an image tab can add
 * hundreds of KB to every tab list), so it becomes a short label; very long URLs are cut.
 */
export function displayUrl(url: string): string {
  const data = url.match(/^data:([^;,]*)/i);
  if (data) return `data:${data[1] || "text/plain"} (${Math.round((url.length * 3) / 4 / 1024)} KB, contents not shown)`;
  return shorten(url, 400);
}

export class TabSession {
  readonly initialTabId: number;
  private tabs = new Set<number>();
  private groupId: number | undefined;

  constructor(initialTabId: number) {
    this.initialTabId = initialTabId;
    this.tabs.add(initialTabId);
  }

  /** Plain data for storage. */
  toJSON(): { initialTabId: number; tabIds: number[]; groupId?: number } {
    return { initialTabId: this.initialTabId, tabIds: [...this.tabs], groupId: this.groupId };
  }

  static restore(data: { initialTabId: number; tabIds: number[]; groupId?: number }): TabSession {
    const s = new TabSession(data.initialTabId);
    data.tabIds.forEach((id) => s.tabs.add(id));
    s.groupId = data.groupId;
    return s;
  }

  ids(): number[] {
    return [...this.tabs];
  }

  has(tabId: number): boolean {
    return this.tabs.has(tabId);
  }

  async add(tabId: number): Promise<void> {
    this.tabs.add(tabId);
    await this.group();
  }

  async group(): Promise<void> {
    try {
      const ids = [...this.tabs];
      if (this.groupId === undefined) {
        this.groupId = await chrome.tabs.group({ tabIds: ids as [number, ...number[]] });
        await chrome.tabGroups.update(this.groupId, { title: "Waypoint", color: "orange" });
      } else {
        await chrome.tabs.group({ groupId: this.groupId, tabIds: ids as [number, ...number[]] });
      }
    } catch {
      /* grouping is cosmetic (fails for e.g. pinned tabs) */
    }
  }

  /** Drops closed tabs and returns the live ones. */
  async list(): Promise<TabInfo[]> {
    const out: TabInfo[] = [];
    for (const id of [...this.tabs]) {
      try {
        const t = await chrome.tabs.get(id);
        out.push({ tabId: id, title: shorten(t.title ?? "", 150), url: displayUrl(t.url ?? t.pendingUrl ?? "") });
      } catch {
        this.tabs.delete(id);
      }
    }
    return out;
  }

  async context(): Promise<string> {
    return JSON.stringify({ availableTabs: await this.list(), initialTabId: this.initialTabId });
  }
}
