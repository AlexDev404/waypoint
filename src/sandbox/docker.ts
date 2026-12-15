// Docker Sandboxes (cloud) through the official @docker/sandboxes SDK. Its package
// "imports" map selects a browser/worker platform layer, so it runs in the extension's
// service worker. The SDK handles the Docker Hub token exchange, refresh and the
// short-lived per-sandbox endpoint credentials.
import {
  AuthenticationError, ConflictError, NotFoundError, PermissionError, RateLimitError, RequestError,
  ResourceWaitError, Sandboxes, pat, type Sandbox,
} from "@docker/sandboxes";
import type { SandboxSize } from "@/lib/settings";

export type { Sandbox };

export interface DockerConfig {
  dockerId: string;
  /** Personal access token with "Allow Cloud Sandboxes access" (scope sandbox:use). */
  dockerPat: string;
  /** Advanced/testing overrides; empty means Docker's own servers. */
  sandboxApiBase?: string;
  dockerTokenUrl?: string;
}

export function makeDockerClient(c: DockerConfig): Sandboxes {
  const base = c.sandboxApiBase?.trim().replace(/\/+$/, "");
  // Normal case: Docker's own endpoints with the SDK's PAT login.
  if (!base) return new Sandboxes({ auth: pat({ username: c.dockerId, personalAccessToken: c.dockerPat }) });

  // Custom API base (advanced/testing). The SDK's PAT login only works with Docker's
  // own management endpoint, so exchange the token ourselves, and only at an explicitly
  // configured token URL (a Docker-issued token is never sent to a custom server).
  const tokenUrl = c.dockerTokenUrl?.trim();
  if (!tokenUrl) throw new Error("A custom Sandboxes API base also needs a token URL (Settings → Docker sandboxes → Advanced).");
  let cached: { token: string; expires: number } | null = null;
  const tokenProvider = async () => {
    if (cached && cached.expires - 60_000 > Date.now()) return cached.token;
    const res = await fetch(tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ identifier: c.dockerId, secret: c.dockerPat }),
    });
    if (!res.ok) throw new Error(`Token exchange failed (${res.status}). Check your Docker ID and access token.`);
    const token = ((await res.json()) as { access_token?: string }).access_token;
    if (!token) throw new Error("The token URL returned no access_token.");
    let exp = Date.now() + 10 * 60_000;
    try {
      exp = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).exp * 1000 || exp;
    } catch {
      /* opaque token */
    }
    cached = { token, expires: exp };
    return token;
  };
  return new Sandboxes({ tokenProvider, baseUrl: base });
}

/**
 * Write a file in the sandbox. The SDK's streaming upload isn't available in the browser
 * build, so send the bytes base64-encoded through exec, in chunks under Linux's
 * per-argument limit.
 */
export async function writeSandboxFile(sbx: Sandbox, path: string, content: string | Uint8Array): Promise<void> {
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
  const dir = path.replace(/\/[^/]*$/, "");
  const CHUNK = 48 * 1024;
  for (let i = 0; i === 0 || i < bytes.length; i += CHUNK) {
    let bin = "";
    const part = bytes.subarray(i, i + CHUNK);
    for (let j = 0; j < part.length; j += 0x8000) bin += String.fromCharCode(...part.subarray(j, j + 0x8000));
    const r = await sbx.run(
      ["sh", "-c", `${i === 0 && dir ? 'mkdir -p "$2" && ' : ""}printf %s "$WAYPOINT_B64" | base64 -d ${i === 0 ? ">" : ">>"} "$1"`, "sh", path, dir],
      { env: { WAYPOINT_B64: btoa(bin) } },
    );
    if (r.exitCode !== 0) throw new Error(`Couldn't write ${path}: ${r.stderr.trim() || `exit code ${r.exitCode}`}`);
  }
}

const homes = new Map<string, string>();

/** The sandbox user's home folder ("~"), looked up once per sandbox. */
export async function sandboxHome(sbx: Sandbox): Promise<string> {
  const cached = homes.get(sbx.name);
  if (cached) return cached;
  let home = "/root";
  try {
    const r = await sbx.run(["sh", "-c", 'printf %s "$HOME"']);
    if (r.exitCode === 0 && r.stdout.startsWith("/")) home = r.stdout.trim().replace(/\/+$/, "") || "/";
  } catch {
    /* keep the default */
  }
  homes.set(sbx.name, home);
  return home;
}

/** Expand a leading "~" (the file APIs need absolute paths; only the shell expands "~"). */
export async function resolvePath(sbx: Sandbox, path: string): Promise<string> {
  if (path !== "~" && !path.startsWith("~/")) return path;
  return (await sandboxHome(sbx)) + path.slice(1);
}

/**
 * Upload a file's bytes straight to the sandbox (WriteFile: PUT <endpoint>/v1/files/content)
 * with a short-lived credential scoped to this sandbox. Falls back to writeSandboxFile
 * (base64 through exec) if the direct route fails.
 */
export async function uploadSandboxFile(client: Sandboxes, sbx: Sandbox, path: string, bytes: Uint8Array): Promise<"direct" | "exec"> {
  const dir = path.replace(/\/[^/]*$/, "");
  if (dir) await sbx.run(["mkdir", "-p", dir]);
  try {
    const endpoint = (sbx.core as { endpoint?: { uri?: string } } | undefined)?.endpoint?.uri;
    if (!endpoint) throw new Error("no endpoint");
    const cred = (await client.createEndpointCredential({ name: sbx.name, body: { permissions: ["sandboxesFilesWrite"], ttl: "300s" } })) as { token?: string };
    if (!cred.token) throw new Error("no credential");
    const url = `${endpoint.replace(/\/+$/, "")}/v1/files/content?path=${encodeURIComponent(path)}&mode=420`;
    const res = await fetch(url, {
      method: "PUT",
      headers: { authorization: `Bearer ${cred.token}`, "content-type": "application/octet-stream" },
      body: new Blob([bytes as Uint8Array<ArrayBuffer>]),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return "direct";
  } catch {
    await writeSandboxFile(sbx, path, bytes);
    return "exec";
  }
}

/** Plain-language message for SDK errors. */
export function describeSandboxError(e: unknown): string {
  if (e instanceof AuthenticationError) return "Docker rejected the login. Check your Docker ID and access token in Settings.";
  if (e instanceof PermissionError)
    return "Docker refused access. The access token needs \"Allow Cloud Sandboxes access\", and the account needs an active Docker Agentic Platform subscription.";
  if (e instanceof NotFoundError) return "The sandbox no longer exists.";
  if (e instanceof RateLimitError) return "Docker is rate limiting requests. Try again in a moment.";
  if (e instanceof ResourceWaitError) return `The sandbox didn't become ready (${e.kind}${e.state ? `: ${e.state}` : ""}${e.failure ? `: ${JSON.stringify(e.failure)}` : ""}).`;
  if (e instanceof RequestError && /repository scope|repo:read/i.test(e.message))
    return "Your Docker access token can't read repositories, which fetching a sandbox kit needs. Create a token with Read-only (or higher) access and Cloud Sandboxes access, and paste it in Settings.";
  if (e instanceof RequestError) {
    const list = (e as unknown as { violations?: Array<{ field?: string; description?: string }> }).violations ?? [];
    const v = list.map((x) => [x.field, x.description].filter(Boolean).join(": ")).filter(Boolean);
    return `Docker Sandboxes error ${e.httpStatus ?? ""}: ${e.message}${v.length ? ` (${v.join("; ")})` : ""}`;
  }
  if (e instanceof Error) return e.message;
  return String(e);
}

export interface SandboxOptions {
  kitRef: string;
  imageRef: string;
  size: SandboxSize;
  label: string;
  timeoutMs: number;
  onTimeout: "stop" | "delete";
  /** Renew the timeout while in use. */
  extend: boolean;
}

export async function createSandbox(client: Sandboxes, opts: SandboxOptions): Promise<Sandbox> {
  // A kit (e.g. "sbx/shell:3") supplies its own image; otherwise use the plain image.
  const kit = opts.kitRef.trim();
  const common = {
    lifecycle: { timeoutMs: opts.timeoutMs, onTimeout: opts.onTimeout },
    resources: opts.size,
    displayNamePrefix: "waypoint",
    labels: { app: "waypoint", scope: opts.label },
  };
  if (!kit) return (await client.create({ ...common, imageRef: opts.imageRef })).waitUntilRunning({ timeoutMs: 180_000 });
  try {
    const sbx = await client.create({ ...common, kits: [client.kits.reference(kit, { kind: "sandbox" })] });
    return await sbx.waitUntilRunning({ timeoutMs: 180_000 });
  } catch (e) {
    // Fetching a kit by reference needs repository read access on the token. The shell
    // kit is also bundled in the SDK, which needs none, so use that copy instead.
    const bundled = kit.replace(/^sbx\//, "").split(":")[0];
    if (e instanceof RequestError && e.httpStatus === 400 && client.kits.list().some((k) => k.name === bundled)) {
      return client.kits.launchAndWait(bundled, common, { timeoutMs: 180_000 });
    }
    throw e;
  }
}

/** The sandbox if it still exists and is (or is becoming) usable, else null. */
export async function findUsable(client: Sandboxes, name: string): Promise<Sandbox | null> {
  try {
    const sbx = await client.get(name);
    if (["creating", "starting", "running"].includes(sbx.status)) return sbx.waitUntilRunning({ timeoutMs: 180_000 });
    if (sbx.status === "stopped") return (await sbx.start()).waitUntilRunning({ timeoutMs: 180_000 });
    return null;
  } catch (e) {
    if (e instanceof NotFoundError) return null;
    throw e;
  }
}

export async function deleteSandbox(client: Sandboxes, name: string): Promise<void> {
  try {
    const sbx = await client.get(name);
    await sbx.delete({ force: true });
  } catch (e) {
    if (!(e instanceof NotFoundError)) throw e;
  }
}

/** Publish a port and return its public URL (reuses an existing publication). */
export async function exposePort(sbx: Sandbox, port: number): Promise<string> {
  try {
    const p = await sbx.ports.create({ number: port });
    if (p.url) return p.url;
  } catch (e) {
    if (!(e instanceof ConflictError)) throw e;
  }
  const fresh = await sbx.refresh();
  const url = fresh.core.ports?.find((p: { number?: number | string; url?: string }) => Number(p.number) === port)?.url;
  if (!url) throw new Error(`Port ${port} is published but Docker returned no URL for it yet. Try again shortly.`);
  return url;
}
