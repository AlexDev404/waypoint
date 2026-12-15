import Anthropic from "@anthropic-ai/sdk";
import type { Settings } from "./settings";

export function makeClient(s: Pick<Settings, "apiKey" | "baseUrl">): Anthropic {
  return new Anthropic({
    apiKey: s.apiKey,
    baseURL: s.baseUrl || undefined,
    // Extension pages are a browser context; the key is the user's own, stored locally.
    dangerouslyAllowBrowser: true,
    maxRetries: 2,
    // SDK 1.x sends the key as "Authorization: Bearer". Many Anthropic-compatible
    // servers only read the classic x-api-key header, so send that too for them.
    ...(s.baseUrl ? { defaultHeaders: { "x-api-key": s.apiKey } } : {}),
  });
}

export interface ModelInfo {
  id: string;
  name: string;
}

/** Models straight from the server's /v1/models: IDs are used exactly as listed. */
export async function listModels(s: Pick<Settings, "apiKey" | "baseUrl">): Promise<ModelInfo[]> {
  const client = makeClient(s);
  const seen = new Set<string>();
  const out: ModelInfo[] = [];
  for await (const m of client.models.list({ limit: 1000 })) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push({ id: m.id, name: m.display_name || m.id });
  }
  return out;
}

/** Human-readable message for an SDK error, most specific first. */
export function describeError(err: unknown): string {
  if (err instanceof Anthropic.AuthenticationError) return "The API key was rejected (401). Check it in Settings.";
  if (err instanceof Anthropic.PermissionDeniedError) return `Permission denied (403): ${err.message}`;
  if (err instanceof Anthropic.NotFoundError) return `Not found (404): ${err.message}. Is the base URL or model right?`;
  if (err instanceof Anthropic.RateLimitError) return "Rate limited (429). Wait a moment and try again.";
  if (err instanceof Anthropic.BadRequestError) return `Request rejected (400): ${err.message}`;
  if (err instanceof Anthropic.APIConnectionError) return `Couldn't reach the API: ${err.message}`;
  if (err instanceof Anthropic.APIError) return `API error ${err.status ?? ""}: ${err.message}`;
  if (err instanceof Error) return err.message;
  return String(err);
}
