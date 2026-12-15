import type { Plugin } from "vite";
export function publicKeyFromPem(pemPath: string): { key: string; id: string };
export function extensionIdFromKey(base64Key: string): string;
export function manifestKey(opts: { root: string; pem?: string }): Plugin;
