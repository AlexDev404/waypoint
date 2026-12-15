// Browser control through the Chrome DevTools Protocol (chrome.debugger):
// screenshots, real mouse/keyboard input and in-page JavaScript.

const PROTOCOL = "1.3";
const attached = new Set<number>();

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId !== undefined) {
    attached.delete(source.tabId);
    dialogs.delete(source.tabId);
  }
});

// ---------- dialogs and console, captured while attached ----------

export interface OpenDialog { type: string; message: string; defaultPrompt?: string; url?: string }
export interface ConsoleEntry { level: string; text: string; url?: string; time: number }

const dialogs = new Map<number, OpenDialog>();
const consoleLogs = new Map<number, ConsoleEntry[]>();
const MAX_CONSOLE = 500;

function pushConsole(tabId: number, entry: ConsoleEntry) {
  const list = consoleLogs.get(tabId) ?? [];
  list.push(entry);
  if (list.length > MAX_CONSOLE) list.splice(0, list.length - MAX_CONSOLE);
  consoleLogs.set(tabId, list);
}

const fmtArg = (a: { type: string; value?: unknown; description?: string; unserializableValue?: string }) =>
  a.value !== undefined ? (typeof a.value === "string" ? a.value : JSON.stringify(a.value)) : (a.unserializableValue ?? a.description ?? a.type);

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (tabId === undefined) return;
  const p = params as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  if (method === "Page.javascriptDialogOpening") dialogs.set(tabId, { type: p.type, message: p.message, defaultPrompt: p.defaultPrompt, url: p.url });
  else if (method === "Page.javascriptDialogClosed") dialogs.delete(tabId);
  else if (method === "Runtime.consoleAPICalled") pushConsole(tabId, { level: p.type, text: (p.args ?? []).map(fmtArg).join(" "), url: p.stackTrace?.callFrames?.[0]?.url, time: Date.now() });
  else if (method === "Runtime.exceptionThrown") pushConsole(tabId, { level: "exception", text: p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? "Uncaught exception", url: p.exceptionDetails?.url, time: Date.now() });
  else if (method === "Log.entryAdded") pushConsole(tabId, { level: p.entry?.level ?? "log", text: p.entry?.text ?? "", url: p.entry?.url, time: Date.now() });
});

/** Resolve when p settles or a dialog opens in the tab (a dialog blocks the page, so p may never settle). */
async function unlessDialog<T>(tabId: number, p: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setInterval> | undefined;
  const opened = new Promise<undefined>((resolve) => {
    timer = setInterval(() => dialogs.has(tabId) && resolve(undefined), 100);
  });
  try {
    return await Promise.race([p, opened]);
  } finally {
    clearInterval(timer);
  }
}

export function openDialog(tabId: number): OpenDialog | undefined {
  return dialogs.get(tabId);
}

export async function handleDialog(tabId: number, accept: boolean, promptText?: string): Promise<void> {
  await send(tabId, "Page.handleJavaScriptDialog", { accept, ...(promptText !== undefined ? { promptText } : {}) });
  dialogs.delete(tabId);
}

/** Starts capturing console output for the tab (attaches the debugger if needed). */
export async function watchConsole(tabId: number): Promise<void> {
  await attach(tabId);
}

export function consoleMessages(tabId: number, opts: { pattern?: string; onlyErrors?: boolean; limit?: number; clear?: boolean } = {}): ConsoleEntry[] {
  let list = consoleLogs.get(tabId) ?? [];
  if (opts.onlyErrors) list = list.filter((e) => ["error", "exception", "assert"].includes(e.level));
  if (opts.pattern) {
    let re: RegExp;
    try {
      re = new RegExp(opts.pattern, "i");
    } catch {
      re = new RegExp(opts.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    }
    list = list.filter((e) => re.test(e.text));
  }
  const out = list.slice(-(opts.limit ?? 100));
  if (opts.clear) consoleLogs.delete(tabId);
  return out;
}

export function isControllableUrl(url: string | undefined): boolean {
  if (!url) return true; // about:blank / new tab while loading
  return !/^(chrome|edge|about|devtools|chrome-extension|view-source):/i.test(url) && !/^https:\/\/chrome(webstore)?\.google\.com\/webstore/i.test(url)
    || url === "about:blank";
}

async function attach(tabId: number): Promise<void> {
  if (attached.has(tabId)) return;
  const tab = await chrome.tabs.get(tabId);
  if (!isControllableUrl(tab.url)) throw new Error(`Chrome doesn't allow extensions to control ${tab.url}. Navigate to a regular web page first.`);
  try {
    await chrome.debugger.attach({ tabId }, PROTOCOL);
  } catch (e) {
    if (!String(e).includes("Already attached")) throw e;
  }
  attached.add(tabId);
  // Track dialogs and console output for this tab while we're attached.
  await chrome.debugger.sendCommand({ tabId }, "Page.enable").catch(() => {});
  await chrome.debugger.sendCommand({ tabId }, "Runtime.enable").catch(() => {});
  await chrome.debugger.sendCommand({ tabId }, "Log.enable").catch(() => {});
}

export async function send<T = unknown>(tabId: number, method: string, params?: object): Promise<T> {
  await attach(tabId);
  try {
    return (await chrome.debugger.sendCommand({ tabId }, method, params)) as T;
  } catch (e) {
    // Debugger was detached underneath us (e.g. user dismissed the infobar): retry once.
    if (String(e).includes("not attached") || String(e).includes("Detached")) {
      attached.delete(tabId);
      await attach(tabId);
      return (await chrome.debugger.sendCommand({ tabId }, method, params)) as T;
    }
    throw e;
  }
}

export async function detachTabs(tabIds: number[]): Promise<void> {
  await Promise.all(tabIds.filter((id) => attached.has(id)).map((tabId) => chrome.debugger.detach({ tabId }).catch(() => {})));
  tabIds.forEach((id) => attached.delete(id));
}

export async function detachAll(): Promise<void> {
  await Promise.all([...attached].map((tabId) => chrome.debugger.detach({ tabId }).catch(() => {})));
  attached.clear();
}

// ---------- screenshots ----------

export interface Screenshot {
  base64: string;
  mediaType: "image/jpeg";
  width: number;
  height: number;
  /** image px per CSS px: css = image / scale */
  scale: number;
}

const MAX_WIDTH = 1280;
const lastScale = new Map<number, number>();

async function viewport(tabId: number): Promise<{ width: number; height: number }> {
  const m = await send<{ cssVisualViewport: { clientWidth: number; clientHeight: number } }>(tabId, "Page.getLayoutMetrics");
  return { width: m.cssVisualViewport.clientWidth, height: m.cssVisualViewport.clientHeight };
}

async function resize(base64: string, w: number, h: number, crop?: { x: number; y: number; w: number; h: number }): Promise<string> {
  const blob = await (await fetch(`data:image/png;base64,${base64}`)).blob();
  const bmp = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext("2d")!;
  if (crop) ctx.drawImage(bmp, crop.x, crop.y, crop.w, crop.h, 0, 0, w, h);
  else ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  const out = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.7 });
  const bytes = new Uint8Array(await out.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export async function screenshot(tabId: number): Promise<Screenshot> {
  const vp = await viewport(tabId);
  const { data } = await send<{ data: string }>(tabId, "Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  const scale = Math.min(1, MAX_WIDTH / vp.width);
  const width = Math.round(vp.width * scale);
  const height = Math.round(vp.height * scale);
  lastScale.set(tabId, scale);
  return { base64: await resize(data, width, height), mediaType: "image/jpeg", width, height, scale };
}

/** Zoom into a region given in screenshot coordinates; returns a sharper crop. */
export async function zoom(tabId: number, region: [number, number, number, number]): Promise<Screenshot> {
  const vp = await viewport(tabId);
  const s = lastScale.get(tabId) ?? 1;
  const { data } = await send<{ data: string }>(tabId, "Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  const bmpProbe = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
  const dpr = bmpProbe.width / vp.width;
  bmpProbe.close();
  const [x0, y0, x1, y1] = region.map((v) => v / s);
  const crop = { x: x0 * dpr, y: y0 * dpr, w: Math.max(1, (x1 - x0) * dpr), h: Math.max(1, (y1 - y0) * dpr) };
  const outW = Math.min(MAX_WIDTH, Math.round(crop.w));
  const outH = Math.round((crop.h / crop.w) * outW);
  return { base64: await resize(data, outW, outH, crop), mediaType: "image/jpeg", width: outW, height: outH, scale: outW / (x1 - x0) };
}

/** Screenshot coordinates -> CSS viewport coordinates for input events. */
export function toCss(tabId: number, x: number, y: number): { x: number; y: number } {
  const s = lastScale.get(tabId) ?? 1;
  return { x: x / s, y: y / s };
}

// ---------- mouse ----------

type Button = "left" | "right" | "middle";

function modifierMask(mods: string | undefined): number {
  if (!mods) return 0;
  let m = 0;
  for (const p of mods.toLowerCase().split("+")) {
    if (p === "alt") m |= 1;
    else if (p === "ctrl" || p === "control") m |= 2;
    else if (p === "cmd" || p === "meta" || p === "win" || p === "windows") m |= 4;
    else if (p === "shift") m |= 8;
  }
  return m;
}

export async function mouseMove(tabId: number, x: number, y: number): Promise<void> {
  await send(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
}

export async function click(tabId: number, x: number, y: number, opts: { button?: Button; count?: number; modifiers?: string } = {}): Promise<void> {
  const button = opts.button ?? "left";
  const count = opts.count ?? 1;
  const modifiers = modifierMask(opts.modifiers);
  await mouseMove(tabId, x, y);
  for (let i = 1; i <= count; i++) {
    await unlessDialog(tabId, send(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: i, modifiers }));
    if (dialogs.has(tabId)) return;
    await unlessDialog(tabId, send(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: i, modifiers }));
    if (dialogs.has(tabId)) return;
  }
}

export async function drag(tabId: number, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  await mouseMove(tabId, from.x, from.y);
  await send(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x: from.x, y: from.y, button: "left", clickCount: 1 });
  const steps = 12;
  for (let i = 1; i <= steps; i++) {
    const x = from.x + ((to.x - from.x) * i) / steps;
    const y = from.y + ((to.y - from.y) * i) / steps;
    await send(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1 });
  }
  await send(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x: to.x, y: to.y, button: "left", clickCount: 1 });
}

export async function scroll(tabId: number, x: number, y: number, direction: "up" | "down" | "left" | "right", ticks: number): Promise<void> {
  const px = 100 * ticks;
  const deltaX = direction === "left" ? -px : direction === "right" ? px : 0;
  const deltaY = direction === "up" ? -px : direction === "down" ? px : 0;
  await send(tabId, "Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY });
}

// ---------- keyboard ----------

interface KeyDef { key: string; code: string; keyCode: number; text?: string }

const NAMED: Record<string, KeyDef> = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  esc: { key: "Escape", code: "Escape", keyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  up: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  down: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  left: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  right: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  shift: { key: "Shift", code: "ShiftLeft", keyCode: 16 },
  ctrl: { key: "Control", code: "ControlLeft", keyCode: 17 },
  control: { key: "Control", code: "ControlLeft", keyCode: 17 },
  alt: { key: "Alt", code: "AltLeft", keyCode: 18 },
  meta: { key: "Meta", code: "MetaLeft", keyCode: 91 },
  cmd: { key: "Meta", code: "MetaLeft", keyCode: 91 },
};
for (let i = 1; i <= 12; i++) NAMED[`f${i}`] = { key: `F${i}`, code: `F${i}`, keyCode: 111 + i };

function keyDef(name: string): KeyDef {
  const n = NAMED[name.toLowerCase()];
  if (n) return n;
  if (name.length === 1) {
    const upper = name.toUpperCase();
    const isLetter = /[a-z]/i.test(name);
    const isDigit = /[0-9]/.test(name);
    return {
      key: name,
      code: isLetter ? `Key${upper}` : isDigit ? `Digit${name}` : "",
      keyCode: isLetter || isDigit ? upper.charCodeAt(0) : name.charCodeAt(0),
      text: name,
    };
  }
  throw new Error(`Unknown key "${name}".`);
}

/** Press a chord like "ctrl+a", "Enter", "shift+Tab". */
export async function pressChord(tabId: number, chord: string): Promise<void> {
  const parts = chord.split("+").map((p) => p.trim()).filter(Boolean);
  const mods = parts.slice(0, -1);
  const main = keyDef(parts[parts.length - 1]);
  const modifiers = modifierMask(mods.join("+"));
  for (const m of mods) {
    const d = keyDef(m);
    await send(tabId, "Input.dispatchKeyEvent", { type: "rawKeyDown", key: d.key, code: d.code, windowsVirtualKeyCode: d.keyCode, modifiers });
  }
  const withText = main.text && !(modifiers & (2 | 4)); // no text when ctrl/meta held
  await send(tabId, "Input.dispatchKeyEvent", {
    type: withText ? "keyDown" : "rawKeyDown",
    key: main.key, code: main.code, windowsVirtualKeyCode: main.keyCode, modifiers,
    ...(withText ? { text: main.text, unmodifiedText: main.text } : {}),
  });
  await send(tabId, "Input.dispatchKeyEvent", { type: "keyUp", key: main.key, code: main.code, windowsVirtualKeyCode: main.keyCode, modifiers });
  for (const m of mods.reverse()) {
    const d = keyDef(m);
    await send(tabId, "Input.dispatchKeyEvent", { type: "keyUp", key: d.key, code: d.code, windowsVirtualKeyCode: d.keyCode });
  }
}

/** Space-separated key sequence: "ctrl+a Backspace Enter". */
export async function pressKeys(tabId: number, sequence: string, repeat = 1): Promise<void> {
  for (let r = 0; r < repeat; r++)
    for (const chord of sequence.split(/\s+/).filter(Boolean)) {
      await unlessDialog(tabId, pressChord(tabId, chord));
      if (dialogs.has(tabId)) return;
    }
}

export async function typeText(tabId: number, text: string): Promise<void> {
  // Newlines become Enter presses so multi-line typing submits/breaks lines like a person would.
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]) await send(tabId, "Input.insertText", { text: lines[i] });
    if (i < lines.length - 1) await pressChord(tabId, "Enter");
  }
}

// ---------- javascript ----------

export async function evaluate(tabId: number, code: string, timeoutMs = 30_000): Promise<string> {
  const pending = send<{ result: { type: string; value?: unknown; description?: string }; exceptionDetails?: { text: string; exception?: { description?: string } } }>(
    tabId,
    "Runtime.evaluate",
    { expression: `(async () => { ${code} \n})()`, awaitPromise: true, returnByValue: true, userGesture: true, timeout: timeoutMs },
  );
  // Runtime.evaluate's timeout covers synchronous work only; cap awaited work too.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), timeoutMs)));
  const raced = await Promise.race([unlessDialog(tabId, pending), timedOut]).finally(() => clearTimeout(timer));
  if (raced === "timeout")
    return `The script was still running after ${Math.round(timeoutMs / 1000)}s, so Waypoint stopped waiting (it may still be running in the page). Process the work in smaller batches, or pass a longer timeout_seconds.`;
  const res = raced;
  if (!res) {
    const d = dialogs.get(tabId)!;
    return `The script opened a ${d.type} dialog ("${d.message}") and is paused until it's handled. Use handle_dialog.`;
  }
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
  const v = res.result.value;
  if (v === undefined) return res.result.description ?? "undefined";
  return typeof v === "string" ? v : JSON.stringify(v, null, 2);
}
