// Tiny CDP client over Node's built-in WebSocket, plus a headless Chrome launcher.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Set CHROME_PATH to override. Defaults cover Windows, macOS and Linux installs.
export const CHROME =
  process.env.CHROME_PATH ??
  [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
  ].find((p) => fs.existsSync(p));

export async function launch({ port = 9333, extensionDir, extraArgs = [] } = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "helmsman-e2e-"));
  const args = [
    "--headless=new", `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`,
    "--no-first-run", "--no-default-browser-check", "--disable-search-engine-choice-screen",
    "--window-size=1280,900",
    ...(extensionDir ? [`--load-extension=${extensionDir}`, `--disable-extensions-except=${extensionDir}`, "--enable-unsafe-extension-debugging"] : []),
    ...extraArgs, "about:blank",
  ];
  const proc = spawn(CHROME, args, { stdio: "ignore" });
  let ws;
  for (let i = 0; i < 100; i++) {
    try {
      ws = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl;
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  if (!ws) throw new Error("Chrome did not start");
  const client = await connect(ws);
  client.close = async () => {
    try { await client.send("Browser.close"); } catch {}
    proc.kill();
    await new Promise((r) => setTimeout(r, 500));
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  };
  return client;
}

export async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  const listeners = [];
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(`${msg.error.message} ${msg.error.data ?? ""}`)) : resolve(msg.result);
    } else if (msg.method) listeners.forEach((l) => l(msg));
  };
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const mid = ++id;
      pending.set(mid, { resolve, reject });
      ws.send(JSON.stringify({ id: mid, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  return { send, on: (fn) => listeners.push(fn), ws };
}

/** Attach to a target and return helpers bound to its session. */
export async function session(client, targetId) {
  const { sessionId } = await client.send("Target.attachToTarget", { targetId, flatten: true });
  const s = {
    sessionId,
    send: (m, p) => client.send(m, p, sessionId),
    async eval(expression) {
      const r = await client.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    },
  };
  return s;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Launch over --remote-debugging-pipe (required for Extensions.loadUnpacked). */
export async function launchPipe({ extensionDir, downloadDir } = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "helmsman-e2e-"));
  if (downloadDir) {
    fs.mkdirSync(path.join(profile, "Default"), { recursive: true });
    fs.writeFileSync(path.join(profile, "Default", "Preferences"), JSON.stringify({ download: { default_directory: downloadDir, prompt_for_download: false } }));
  }
  const args = [
    "--headless=new", `--user-data-dir=${profile}`, "--remote-debugging-pipe", "--enable-unsafe-extension-debugging",
    "--no-first-run", "--no-default-browser-check", "--disable-search-engine-choice-screen", "--window-size=1280,900", "about:blank",
  ];
  const proc = spawn(CHROME, args, { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  const out = proc.stdio[3], inp = proc.stdio[4];
  let id = 0, buf = "";
  const pending = new Map(), listeners = [];
  inp.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let i;
    while ((i = buf.indexOf("\0")) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? reject(new Error(`${msg.error.message} ${msg.error.data ?? ""}`)) : resolve(msg.result);
      } else if (msg.method) listeners.forEach((l) => l(msg));
    }
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const mid = ++id;
      pending.set(mid, { resolve, reject });
      out.write(JSON.stringify({ id: mid, method, params, ...(sessionId ? { sessionId } : {}) }) + "\0");
    });
  const client = { send, on: (fn) => listeners.push(fn) };
  for (let t = 0; t < 50; t++) {
    try { await Promise.race([send("Browser.getVersion"), sleep(300).then(() => { throw 0; })]); break; } catch { await sleep(200); }
  }
  let extensionId = null;
  if (extensionDir) extensionId = (await send("Extensions.loadUnpacked", { path: extensionDir })).id;
  client.extensionId = extensionId;
  client.close = async () => {
    try { await send("Browser.close"); } catch {}
    proc.kill();
    await sleep(500);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  };
  return client;
}
