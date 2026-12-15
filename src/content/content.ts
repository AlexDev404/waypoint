// Page-side half of the browser engine. Injected on demand into the top frame
// (isolated world) by chrome.scripting; exposes window.__waypoint, which the side
// panel calls through chrome.scripting.executeScript. No imports: this file is
// bundled into one classic script.

type Filter = "all" | "interactive";

interface ReadOptions {
  filter?: Filter;
  refId?: string;
  depth?: number;
}

const refs = new Map<string, WeakRef<Element>>();
const ids = new WeakMap<Element, string>();
let nextRef = 1;

function refFor(el: Element): string {
  let id = ids.get(el);
  if (!id) {
    id = `ref_${nextRef++}`;
    ids.set(el, id);
    refs.set(id, new WeakRef(el));
  }
  return id;
}

function byRef(ref: string): Element {
  const el = refs.get(ref)?.deref();
  if (!el || !el.isConnected) throw new Error(`${ref} no longer exists on the page. Call read_page or find again.`);
  return el;
}

// ---------- roles and names ----------

const INPUT_ROLES: Record<string, string> = {
  button: "button", submit: "button", reset: "button", image: "button",
  checkbox: "checkbox", radio: "radio", range: "slider",
  search: "searchbox", email: "textbox", tel: "textbox", url: "textbox",
  text: "textbox", password: "textbox", number: "spinbutton",
  date: "textbox", "datetime-local": "textbox", month: "textbox", week: "textbox", time: "textbox",
  color: "button", file: "button",
};

function roleOf(el: Element): string | null {
  const explicit = el.getAttribute("role");
  if (explicit) return explicit.split(" ")[0];
  const tag = el.tagName.toLowerCase();
  switch (tag) {
    case "a": return el.hasAttribute("href") ? "link" : null;
    case "button": case "summary": return "button";
    case "input": {
      const t = (el.getAttribute("type") || "text").toLowerCase();
      return t === "hidden" ? null : INPUT_ROLES[t] ?? "textbox";
    }
    case "textarea": return "textbox";
    case "select": return (el as HTMLSelectElement).multiple ? "listbox" : "combobox";
    case "option": return "option";
    case "img": return "img";
    case "h1": case "h2": case "h3": case "h4": case "h5": case "h6": return "heading";
    case "nav": return "navigation";
    case "main": return "main";
    case "header": return "banner";
    case "footer": return "contentinfo";
    case "aside": return "complementary";
    case "form": return "form";
    case "table": return "table";
    case "tr": return "row";
    case "td": return "cell";
    case "th": return "columnheader";
    case "ul": case "ol": return "list";
    case "li": return "listitem";
    case "dialog": return "dialog";
    case "label": return "label";
    case "iframe": return "iframe";
    case "video": return "video";
    case "audio": return "audio";
  }
  if ((el as HTMLElement).isContentEditable && !el.parentElement?.isContentEditable) return "textbox";
  return null;
}

const INTERACTIVE_ROLES = new Set([
  "button", "link", "textbox", "searchbox", "combobox", "listbox", "checkbox", "radio", "switch",
  "slider", "spinbutton", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "treeitem",
]);

function isInteractive(el: Element, role: string | null): boolean {
  if (role && INTERACTIVE_ROLES.has(role)) return true;
  const ti = el.getAttribute("tabindex");
  if (ti !== null && Number(ti) >= 0) return true;
  if (el.hasAttribute("onclick")) return true;
  const cs = getComputedStyle(el);
  return cs.cursor === "pointer" && !(el.parentElement && getComputedStyle(el.parentElement).cursor === "pointer");
}

function clean(s: string | null | undefined, max = 120): string {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

function nameOf(el: Element): string {
  const aria = el.getAttribute("aria-label");
  if (aria) return clean(aria);
  const labelledBy = el.getAttribute("aria-labelledby");
  if (labelledBy) {
    const text = labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
    if (text.trim()) return clean(text);
  }
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
    const label = el.labels?.[0]?.textContent;
    if (label?.trim()) return clean(label);
    if ("placeholder" in el && el.placeholder) return clean(el.placeholder);
    if (el instanceof HTMLInputElement && ["button", "submit", "reset"].includes(el.type)) return clean(el.value);
  }
  if (el instanceof HTMLImageElement) return clean(el.alt || el.title);
  const title = el.getAttribute("title");
  const text = (el as HTMLElement).innerText ?? el.textContent;
  return clean(text) || clean(title);
}

function isHidden(el: Element): boolean {
  if (el.getAttribute("aria-hidden") === "true") return true;
  const cs = getComputedStyle(el);
  return cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse";
}

function describe(el: Element, role: string, ref: string): string {
  const name = role === "heading" || role === "link" || role === "button" || role === "img" || INTERACTIVE_ROLES.has(role) ? nameOf(el) : "";
  let line = `${role}${name ? ` "${name.replace(/"/g, "'")}"` : ""} [${ref}]`;
  if (role === "heading") line += ` level=${el.tagName.match(/H(\d)/)?.[1] ?? el.getAttribute("aria-level") ?? ""}`;
  if (el instanceof HTMLAnchorElement && el.href) line += ` href="${clean(el.getAttribute("href"), 200)}"`;
  if (el instanceof HTMLInputElement) {
    if (el.type === "checkbox" || el.type === "radio") line += el.checked ? " checked" : " unchecked";
    else if (el.type !== "password" && el.value) line += ` value="${clean(el.value, 80)}"`;
    else if (el.type === "password" && el.value) line += " value=(hidden)";
  }
  if (el instanceof HTMLTextAreaElement && el.value) line += ` value="${clean(el.value, 80)}"`;
  if (el instanceof HTMLSelectElement) {
    line += ` value="${clean(el.selectedOptions[0]?.textContent, 60)}" options=[${[...el.options].slice(0, 25).map((o) => `"${clean(o.textContent, 40)}"`).join(", ")}${el.options.length > 25 ? ", …" : ""}]`;
  }
  if (el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true") line += " disabled";
  const expanded = el.getAttribute("aria-expanded");
  if (expanded) line += ` expanded=${expanded}`;
  const selected = el.getAttribute("aria-selected");
  if (selected === "true") line += " selected";
  return line;
}

function children(el: Element | ShadowRoot): Element[] {
  const kids = [...el.children];
  return el instanceof Element && el.shadowRoot ? [...el.shadowRoot.children, ...kids] : kids;
}

function readPage(opts: ReadOptions = {}): string {
  const filter = opts.filter ?? "all";
  const maxDepth = opts.depth ?? 15;
  const root = opts.refId ? byRef(opts.refId) : document.body;
  const lines: string[] = [];

  const walk = (el: Element, depth: number, indent: number) => {
    if (depth > maxDepth || isHidden(el)) return;
    const tag = el.tagName.toLowerCase();
    if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template" || tag === "svg") return;
    const role = roleOf(el);
    const interactive = isInteractive(el, role);
    let shown = false;
    if (filter === "interactive" ? interactive : role || interactive) {
      lines.push("  ".repeat(indent) + describe(el, role ?? "generic", refFor(el)));
      shown = true;
    } else if (filter === "all") {
      // Leaf text directly inside this element.
      const own = [...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent).join(" ");
      const t = clean(own, 200);
      if (t) lines.push("  ".repeat(indent) + `text "${t.replace(/"/g, "'")}"`);
    }
    // Don't descend into simple controls: their text is already the name.
    if (shown && ["button", "link", "textbox", "searchbox", "combobox", "option", "img"].includes(role ?? "")) return;
    for (const c of children(el)) walk(c, depth + 1, indent + (shown ? 1 : 0));
  };
  walk(root, 0, 0);

  const header = `Page: ${document.title}\nURL: ${location.href}\nViewport: ${innerWidth}x${innerHeight}, scrolled to ${Math.round(scrollX)},${Math.round(scrollY)} of ${document.documentElement.scrollWidth}x${document.documentElement.scrollHeight}`;
  return `${header}\n\n${lines.join("\n") || "(no matching elements)"}`;
}

// ---------- find ----------

function find(query: string, limit = 20): string {
  const words = query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1);
  if (!words.length) return "Give a description to search for.";
  const scored: { score: number; line: string }[] = [];
  const all = document.body.querySelectorAll("*");
  const visit = (el: Element) => {
    if (isHidden(el)) return;
    const role = roleOf(el);
    if (!role && !isInteractive(el, role)) return;
    const hay = [role, nameOf(el), el.getAttribute("placeholder"), el.getAttribute("title"), el.id, el.getAttribute("name"), el.getAttribute("href")]
      .join(" ")
      .toLowerCase();
    let score = 0;
    for (const w of words) if (hay.includes(w)) score += w.length > 3 ? 2 : 1;
    if (!score) return;
    if (isInteractive(el, role)) score += 1;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return;
    const inView = r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
    if (inView) score += 0.5;
    const pos = inView ? ` at (${Math.round(r.left + r.width / 2)}, ${Math.round(r.top + r.height / 2)})` : " (off-screen)";
    scored.push({ score, line: describe(el, role ?? "generic", refFor(el)) + pos });
  };
  all.forEach(visit);
  document.body.querySelectorAll("*").forEach((el) => el.shadowRoot?.querySelectorAll("*").forEach(visit));
  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, limit);
  return top.length ? top.map((s) => s.line).join("\n") : `Nothing on the page matched "${query}".`;
}

// ---------- text ----------

function pageText(): string {
  const main =
    document.querySelector("article") ?? document.querySelector("main") ?? document.querySelector('[role="main"]') ?? document.body;
  const text = ((main as HTMLElement).innerText || document.body.innerText || "").replace(/\n{3,}/g, "\n\n").trim();
  return `Title: ${document.title}\nURL: ${location.href}\n\n${text}`;
}

// ---------- form input ----------

function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

function formInput(ref: string, value: string | boolean | number): string {
  const el = byRef(ref);
  (el as HTMLElement).focus?.();
  if (el instanceof HTMLSelectElement) {
    const want = String(value).toLowerCase();
    const opt = [...el.options].find((o) => o.value.toLowerCase() === want || clean(o.textContent).toLowerCase() === want)
      ?? [...el.options].find((o) => clean(o.textContent).toLowerCase().includes(want));
    if (!opt) throw new Error(`No option "${value}" in ${ref}. Options: ${[...el.options].map((o) => clean(o.textContent)).join(", ")}`);
    el.value = opt.value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return `Selected "${clean(opt.textContent)}" in ${ref}.`;
  }
  if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
    const want = value === true || ["true", "1", "on", "yes", "checked"].includes(String(value).toLowerCase());
    if (el.checked !== want) el.click();
    return `${ref} is now ${el.checked ? "checked" : "unchecked"}.`;
  }
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    setNativeValue(el, String(value));
    return `Set ${ref} to "${clean(String(value), 80)}".`;
  }
  if ((el as HTMLElement).isContentEditable) {
    const sel = getSelection();
    sel?.selectAllChildren(el);
    document.execCommand("insertText", false, String(value));
    return `Replaced the contents of ${ref}.`;
  }
  throw new Error(`${ref} is a ${el.tagName.toLowerCase()}, not a form field. Use the computer tool to click or type instead.`);
}

// ---------- geometry ----------

function refCenter(ref: string): { x: number; y: number } {
  const el = byRef(ref);
  let r = el.getBoundingClientRect();
  const inView = r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth;
  if (!inView) {
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" as ScrollBehavior });
    r = el.getBoundingClientRect();
  }
  if (r.width === 0 && r.height === 0) throw new Error(`${ref} has no size on screen; it may be hidden.`);
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
}

function setFiles(ref: string, name: string, base64: string, mime: string): string {
  const el = byRef(ref);
  const input = el instanceof HTMLInputElement && el.type === "file" ? el : el.querySelector?.('input[type="file"]');
  if (!(input instanceof HTMLInputElement)) throw new Error(`${ref} is not a file input. Find the <input type="file"> (it may be hidden near the upload button).`);
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const dt = new DataTransfer();
  dt.items.add(new File([bytes], name, { type: mime || "application/octet-stream" }));
  input.files = dt.files;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
  return `Attached ${name} (${bytes.length} bytes) to ${ref}.`;
}

function scrollToRef(ref: string): string {
  byRef(ref).scrollIntoView({ block: "center", inline: "center", behavior: "instant" as ScrollBehavior });
  return `Scrolled ${ref} into view.`;
}

// ---------- working overlay: vignette, pointer, stop pill ----------
// Lives in its own shadow root so page CSS can't touch it. Everything ignores the
// mouse (pointer-events: none) except the Stop button, so the agent's real input
// events reach the page underneath.

const HOST_ID = "__waypoint_overlay";
const ACCENT = "20, 168, 154"; // Waypoint teal (#14A89A)
const OVERLAY_CSS = `
:host { all: initial; }
.vignette { position: fixed; inset: 0; pointer-events: none; z-index: 2147483646;
  box-shadow: inset 0 0 0 2px rgba(${ACCENT}, .9), inset 0 0 90px 12px rgba(${ACCENT}, .45);
  animation: pulse 2.4s ease-in-out infinite; }
@keyframes pulse { 0%, 100% { opacity: .65 } 50% { opacity: 1 } }
.pointer { position: fixed; left: 0; top: 0; width: 28px; height: 28px; pointer-events: none; z-index: 2147483647;
  transform: translate(-100px, -100px); transition: transform .38s cubic-bezier(.3, .7, .3, 1);
  filter: drop-shadow(0 2px 3px rgba(0,0,0,.35)) drop-shadow(0 0 4px rgba(${ACCENT}, .55)); }
.ripple { position: fixed; width: 28px; height: 28px; margin: -14px 0 0 -14px; border-radius: 50%; pointer-events: none; z-index: 2147483647;
  border: 2px solid rgba(${ACCENT}, .95); animation: ripple .5s ease-out forwards; }
@keyframes ripple { from { transform: scale(.3); opacity: 1 } to { transform: scale(1.6); opacity: 0 } }
.pill { position: fixed; left: 50%; bottom: 18px; transform: translateX(-50%); z-index: 2147483647;
  display: flex; align-items: center; gap: 10px; padding: 6px 6px 6px 14px; border-radius: 999px;
  background: rgba(30, 30, 30, .92); color: #fff; font: 500 13px/1 system-ui, sans-serif; box-shadow: 0 4px 16px rgba(0,0,0,.3); }
.dot { width: 8px; height: 8px; border-radius: 50%; background: rgb(${ACCENT}); animation: pulse 1.2s ease-in-out infinite; }
.stop { pointer-events: auto; cursor: pointer; border: 0; border-radius: 999px; padding: 6px 12px; font: inherit;
  background: rgba(255,255,255,.14); color: #fff; }
.stop:hover { background: rgba(255,255,255,.24); }
.hidden { display: none !important; }
`;
// macOS-style arrow: black fill, white border, soft shadow. Waypoint's own touch is
// the outer outline in the accent colour (plus a faint accent glow in .pointer).
const ARROW = "M5 3 L5 22.5 L9.6 18.2 L12.6 25 L16 23.5 L13.1 16.9 L19.6 16.9 Z";
const POINTER_TIP = { x: 5, y: 3 }; // where the arrow points, inside the 28px icon
const POINTER_SVG = `<svg viewBox="0 0 28 28" width="28" height="28">
  <path d="${ARROW}" fill="none" stroke="rgb(${ACCENT})" stroke-width="5.2" stroke-linejoin="round"/>
  <path d="${ARROW}" fill="none" stroke="#fff" stroke-width="2.6" stroke-linejoin="round"/>
  <path d="${ARROW}" fill="#111"/>
</svg>`;

let overlay: { host: HTMLElement; root: ShadowRoot; pointer: HTMLElement } | null = null;
let pointerPos = { x: -100, y: -100 };

function ensureOverlay() {
  if (overlay && overlay.host.isConnected) return overlay;
  const host = document.createElement("div");
  host.id = HOST_ID;
  host.setAttribute("aria-hidden", "true");
  const root = host.attachShadow({ mode: "closed" });
  root.innerHTML = `<style>${OVERLAY_CSS}</style><div class="vignette"></div><div class="pointer">${POINTER_SVG}</div>
    <div class="pill"><span class="dot"></span><span>Waypoint is working</span><button class="stop" type="button">Stop</button></div>`;
  root.querySelector(".stop")!.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "stop-from-page" }).catch(() => {});
  });
  document.documentElement.appendChild(host);
  const pointer = root.querySelector(".pointer") as HTMLElement;
  pointer.style.transform = `translate(${pointerPos.x}px, ${pointerPos.y}px)`;
  overlay = { host, root, pointer };
  return overlay;
}

function indicator(on: boolean): void {
  if (!on) {
    document.getElementById(HOST_ID)?.remove();
    overlay = null;
    return;
  }
  ensureOverlay();
}

/** Hide/show the whole overlay, e.g. around screenshots. */
function overlayVisible(visible: boolean): void {
  if (overlay) overlay.host.style.display = visible ? "" : "none";
}

/** Glide the pointer to (x, y) in CSS px; resolves when it arrives. Optionally ripples. */
function pointerTo(x: number, y: number, ripple = false): Promise<void> {
  const o = ensureOverlay();
  const dist = Math.hypot(x - pointerPos.x, y - pointerPos.y);
  pointerPos = { x, y };
  o.pointer.style.transform = `translate(${x - POINTER_TIP.x}px, ${y - POINTER_TIP.y}px)`;
  const wait = dist < 2 ? 0 : 380;
  return new Promise((resolve) =>
    setTimeout(() => {
      if (ripple) {
        const r = document.createElement("div");
        r.className = "ripple";
        r.style.left = `${x}px`;
        r.style.top = `${y}px`;
        o.root.appendChild(r);
        setTimeout(() => r.remove(), 550);
      }
      resolve();
    }, wait),
  );
}

(globalThis as unknown as { __waypoint: unknown }).__waypoint = {
  readPage, find, pageText, formInput, refCenter, scrollToRef, indicator, overlayVisible, pointerTo, setFiles,
};
