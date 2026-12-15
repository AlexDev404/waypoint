// Pins the extension ID: writes the PUBLIC key derived from dist.pem into the built
// manifest as "key". The private key in dist.pem is never written anywhere (it is
// gitignored; publishing it would let anyone sign extensions as Waypoint).
// Without dist.pem (e.g. a fresh clone) the key committed in public/manifest.json is kept.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Base64 DER public key (what Chrome's manifest "key" expects) and the extension ID it pins. */
export function publicKeyFromPem(pemPath) {
  const der = crypto.createPublicKey(crypto.createPrivateKey(fs.readFileSync(pemPath))).export({ type: "spki", format: "der" });
  return { key: der.toString("base64"), id: extensionIdFromKey(der.toString("base64")) };
}

export function extensionIdFromKey(base64Key) {
  const hex = crypto.createHash("sha256").update(Buffer.from(base64Key, "base64")).digest("hex").slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
}

/** Vite plugin: after each build, put the key into dist/manifest.json; fail if none. */
export function manifestKey({ root, pem = "dist.pem" }) {
  return {
    name: "waypoint-manifest-key",
    apply: "build",
    closeBundle() {
      const manifestPath = path.join(root, "dist", "manifest.json");
      if (!fs.existsSync(manifestPath)) return;
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const pemPath = path.join(root, pem);
      let source = "public/manifest.json";
      if (fs.existsSync(pemPath)) {
        manifest.key = publicKeyFromPem(pemPath).key;
        source = pem;
      }
      if (!manifest.key) throw new Error(`manifest "key" missing: add ${pem} (or a key in public/manifest.json)`);
      // Keep "key" next to "version" for readability.
      const ordered = {};
      for (const [k, v] of Object.entries(manifest)) {
        if (k === "key") continue;
        ordered[k] = v;
        if (k === "version") ordered.key = manifest.key;
      }
      ordered.key ??= manifest.key;
      fs.writeFileSync(manifestPath, JSON.stringify(ordered, null, 2) + "\n");
      console.log(`manifest key from ${source} → extension ID ${extensionIdFromKey(manifest.key)}`);
    },
  };
}
