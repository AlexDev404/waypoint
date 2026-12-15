import type { Sandboxes } from "@docker/sandboxes";
import type { Settings } from "@/lib/settings";
import { createSandbox, deleteSandbox, findUsable, makeDockerClient, type Sandbox, type SandboxOptions } from "./docker";

/** Sandbox options from Settings. */
export function sandboxOptions(s: Settings, label: string): SandboxOptions {
  return {
    kitRef: s.sandboxKit,
    imageRef: s.sandboxImage,
    size: s.sandboxSize,
    label,
    timeoutMs: Math.max(5, s.sandboxTimeoutMinutes) * 60_000,
    onTimeout: s.sandboxOnTimeout,
    extend: s.sandboxExtendWhileInUse,
  };
}

/** Where a session keeps its sandbox's resource name ("sandboxes/<uid>"). */
export interface SandboxStore {
  load(): Promise<string | null>;
  save(name: string | null): Promise<void>;
}

/**
 * One Docker sandbox: created on first use, reused afterwards, restarted if Docker
 * stopped it and replaced if it's gone. Used per chat, or shared by all chats.
 */
export class SandboxSession {
  /** Set once /opt/venv is known to be ready in this sandbox. */
  pythonReady = false;
  /** Automatic setup is attempted at most once per session. */
  pythonSetupTried = false;
  private current: Sandbox | null = null;
  private pending: Promise<Sandbox> | null = null;
  private lastRenew = 0;

  constructor(
    readonly client: Sandboxes,
    private opts: SandboxOptions,
    private store: SandboxStore,
  ) {}

  /** True if a sandbox already exists, so using it won't start (and bill) a new one. */
  async exists(): Promise<boolean> {
    return !!this.current || !!(await this.store.load());
  }

  get(): Promise<Sandbox> {
    this.pending ??= this.resolve().finally(() => (this.pending = null));
    return this.pending;
  }

  private async resolve(): Promise<Sandbox> {
    if (this.current && !this.opts.extend) {
      // Not extended, so it may have timed out since last use: check before reusing.
      try {
        this.current = await this.current.refresh();
      } catch {
        this.current = null;
      }
    }
    if (this.current?.status === "running") {
      await this.keepAlive();
      return this.current;
    }
    const name = await this.store.load();
    const existing = name ? await findUsable(this.client, name) : null;
    if (existing) {
      this.current = existing;
      await this.keepAlive(true);
      return existing;
    }
    this.current = await createSandbox(this.client, this.opts);
    await this.store.save(this.current.name);
    return this.current;
  }

  /**
   * Reset the idle deadline to the configured timeout while the sandbox is in use, so
   * it only expires after that long without use (and existing sandboxes pick up a new
   * setting). Renewed at most every third of the timeout, capped at 5 minutes.
   */
  private async keepAlive(force = false): Promise<void> {
    if (!this.opts.extend) return;
    const every = Math.min(5 * 60_000, this.opts.timeoutMs / 3);
    if (!this.current || (!force && Date.now() - this.lastRenew < every)) return;
    this.lastRenew = Date.now();
    try {
      this.current = await this.current.renewTimeout({ timeoutMs: this.opts.timeoutMs });
    } catch {
      /* not every backend supports renewal */
    }
  }

  async destroy(): Promise<void> {
    const name = this.current?.name ?? (await this.store.load());
    this.current = null;
    if (name) await deleteSandbox(this.client, name);
    await this.store.save(null);
  }
}

// ---------- shared sandbox (one for all chats) ----------

export const SHARED_KEY = "sharedSandbox";

export const sharedStore: SandboxStore = {
  async load() {
    return ((await chrome.storage.local.get(SHARED_KEY))[SHARED_KEY] as string | undefined) ?? null;
  },
  async save(name) {
    if (name) await chrome.storage.local.set({ [SHARED_KEY]: name });
    else await chrome.storage.local.remove(SHARED_KEY);
  },
};

let shared: { key: string; session: SandboxSession } | null = null;

/** The single shared session, rebuilt if the Docker settings change. */
export function sharedSession(s: Settings): SandboxSession {
  const key = JSON.stringify([s.dockerId, s.dockerPat, s.sandboxApiBase, s.dockerTokenUrl, sandboxOptions(s, "shared")]);
  if (shared?.key !== key) {
    shared = { key, session: new SandboxSession(makeDockerClient(s), sandboxOptions(s, "shared"), sharedStore) };
  }
  return shared.session;
}
