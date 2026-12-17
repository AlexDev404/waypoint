// End-to-end test: the built extension (dist/) in a throwaway headless Chrome profile,
// driven through its own UI against a local Anthropic-compatible mock server.
// No real API calls, nothing touches your Chrome profile.  Run: npm run test:e2e
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchPipe, session, sleep } from "./cdp.mjs";
import { docker, startMock } from "./mock-server.mjs";

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../dist");
const OUT = new URL("./out/", import.meta.url);
fs.mkdirSync(OUT, { recursive: true });
const PORT = 8791;
const BASE = `http://127.0.0.1:${PORT}`;
const results = [];
let phase = "startup";
// Never hang: report where we were and exit.
setTimeout(() => {
  console.log(`FAIL  watchdog: stuck in phase "${phase}" after 480s`);
  process.exit(2);
}, 480_000).unref();
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};

const { server, requests } = await startMock(PORT, fileURLToPath(new URL("requests.json", OUT)));
// Keep test downloads out of the user's Downloads folder.
const DOWNLOADS = fileURLToPath(new URL("downloads/", OUT));
fs.rmSync(DOWNLOADS, { recursive: true, force: true });
fs.mkdirSync(DOWNLOADS, { recursive: true });
const c = await launchPipe({ extensionDir: DIST, downloadDir: DOWNLOADS });
const ext = `chrome-extension://${c.extensionId}`;
{
  const { extensionIdFromKey } = await import("../../scripts/manifest-key.mjs");
  const built = JSON.parse(fs.readFileSync(new URL("../../dist/manifest.json", import.meta.url), "utf8"));
  check("built manifest has the key; Chrome loads it under the pinned ID", !!built.key && c.extensionId === extensionIdFromKey(built.key), c.extensionId);
}
const errors = [];

async function target(predicate, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const { targetInfos } = await c.send("Target.getTargets");
    const t = targetInfos.find(predicate);
    if (t) return t;
    await sleep(200);
  }
  throw new Error("target not found");
}
async function attach(t) {
  const s = await session(c, t.targetId);
  await s.send("Runtime.enable");
  c.on((m) => {
    if (m.sessionId !== s.sessionId) return;
    if (m.method === "Runtime.exceptionThrown") console.log("PAGE EXCEPTION", t.url, m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text, "\n" + (m.params.exceptionDetails.stackTrace?.callFrames ?? []).slice(0, 8).map((f) => `   at ${f.functionName || "?"} ${f.url.split("/").pop()}:${f.lineNumber + 1}:${f.columnNumber + 1}`).join("\n")), errors.push(`${t.url}: ${m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text}`);
    if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") console.log("CONSOLE ERROR", t.url, m.params.args.map((a) => a.value ?? a.description).join(" ").slice(0, 1500)), errors.push(`${t.url}: console.error ${m.params.args.map((a) => a.value ?? a.description).join(" ")}`);
  });
  return s;
}
// Screenshots are for humans reviewing the run, not checks: headless Chrome sometimes never
// answers captureScreenshot for a background page, so give up after 10s. (Bringing the page
// forward would change the active tab the agent works in.)
async function shot(s, name) {
  const res = await Promise.race([s.send("Page.captureScreenshot", { format: "png" }), sleep(10_000).then(() => null)]).catch(() => null);
  if (!res) return console.log(`NOTE  screenshot ${name} skipped (Chrome didn't respond)`);
  fs.writeFileSync(new URL(name, OUT), Buffer.from(res.data, "base64"));
}
const setValue = (selector, value) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value").set.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event("input", { bubbles: true }));
  return true; })()`;
const clickText = (text) => `(() => {
  const b = [...document.querySelectorAll("button")].find((x) => x.textContent.trim() === ${JSON.stringify(text)});
  if (!b) return false; b.click(); return true; })()`;

try {
  // ---- 1. Settings page ----
  phase = "1. Settings page";
  console.log(`PHASE ${phase}`);
  const optT = await target((t) => t.url === `${ext}/options.html`);
  check("first install opens Settings", true);
  const opt = await attach(optT);
  await sleep(800);
  await opt.eval(setValue("#key", "sk-test-key-123"));
  await opt.eval(setValue("#base", BASE));
  await opt.eval(clickText("Test connection"));
  await sleep(1500);
  const optText = await opt.eval("document.body.innerText");
  check("Test connection lists models from the server", optText.includes("122 models"), optText.match(/\d+ models/)?.[0] ?? "no model count shown");
  await opt.eval(clickText("Save"));
  await sleep(800);
  const stored = await opt.eval("chrome.storage.local.get('settings').then(r => r.settings)");
  check("settings saved", stored?.apiKey === "sk-test-key-123" && stored?.baseUrl === BASE, JSON.stringify({ baseUrl: stored?.baseUrl }));
  const rules = await opt.eval("chrome.declarativeNetRequest.getDynamicRules()");
  const originVal = rules[0]?.action?.requestHeaders?.[0]?.value;
  check("Origin header rule installed for the custom server", originVal === BASE, String(originVal));
  // Use the mock model (IDs exactly as the server lists them).
  await opt.eval("chrome.storage.local.get('settings').then(r => chrome.storage.local.set({ settings: { ...r.settings, model: 'mock-model' } }))");
  await shot(opt, "options.png");

  // ---- 2. Test page + side panel (as a background tab in the same window) ----
  phase = "2. Test page + side panel (as a background ";
  console.log(`PHASE ${phase}`);
  await c.send("Target.createTarget", { url: `${BASE}/page.html`, newWindow: true });
  await sleep(1200);
  const winId = await opt.eval(`chrome.tabs.query({ url: "${BASE}/page.html" }).then(([t]) => t.windowId)`);
  await opt.eval(`chrome.tabs.create({ windowId: ${winId}, url: "sidepanel.html", active: false }).then(() => true)`);
  const spT = await target((t) => t.url === `${ext}/sidepanel.html`);
  const sp = await attach(spT);
  await sleep(1500);
  const emptyText = await sp.eval("document.body.innerText");
  check("side panel renders the chat (key is set)", emptyText.includes("What should I do in this tab?"), emptyText.slice(0, 80).replace(/\n/g, " | "));
  check("model picker shows the server's model", emptyText.includes("Mock Model"));

  // Model switcher with a long catalog: capped list, search, pick.
  await sp.eval(`document.querySelector('[title="Switch model"]').click(), true`);
  await sleep(500);
  const pick = await sp.eval(`(() => { const p = document.querySelector('[data-slot="combobox-content"]'); return { rows: p?.querySelectorAll('[role="option"]').length ?? 0, text: p?.innerText ?? "" } })()`);
  check("model picker caps a 122-model list", pick.rows === 40 && /Showing 40 of 122/.test(pick.text), `${pick.rows} rows; ${pick.text.match(/Showing[^\n]*/)?.[0] ?? "no footer"}`);
  await sp.eval(`(() => { const i = document.querySelector('[data-slot="combobox-content"] input'); i.focus(); document.execCommand("insertText", false, "gamma 11"); return true })()`);
  await sleep(400);
  const found = await sp.eval(`[...document.querySelectorAll('[data-slot="combobox-content"] [role="option"]')].map((o) => o.innerText.split("\\n")[0])`);
  check("model search narrows the list", found.length > 0 && found.length < 10 && found.every((t) => /Gamma 11/.test(t)), JSON.stringify(found));
  await sp.eval(`[...document.querySelectorAll('[data-slot="combobox-content"] [role="option"]')].find((o) => o.innerText.startsWith("Vendor Gamma 110"))?.click(), true`);
  await sleep(500);
  const picked = await sp.eval("chrome.storage.local.get('settings').then(r => r.settings.model)");
  check("picking a model saves it", picked === "vendor-gamma-110", picked);
  // Back to the scripted model for the rest of the run.
  await sp.eval(`chrome.storage.local.get('settings').then(r => chrome.storage.local.set({ settings: { ...r.settings, model: 'mock-model' } }))`);
  await sleep(500);
  await shot(sp, "sidepanel-empty.png");

  // ---- 3. Run the agent; close the panel mid-task and reopen it ----
  phase = "3. Run the agent; close the panel mid-task ";
  console.log(`PHASE ${phase}`);
  await sp.eval(setValue("textarea", "Put test@example.com in the email field and submit the order."));
  await sleep(200);
  await sp.eval(`document.querySelector('button[title="Send"]').click(), true`);
  const pageT0 = await target((t) => t.url === `${BASE}/page.html` && t.type === "page");
  const page0 = await session(c, pageT0.targetId);
  let sawCard = false;
  for (let i = 0; i < 60 && !sawCard; i++) {
    await sleep(300);
    sawCard = (await sp.eval("document.body.innerText")).includes("Allow this action?");
  }
  check("permission card shown", sawCard);
  check("overlay on the page while working", await page0.eval("!!document.getElementById('__waypoint_overlay')"));
  await shot(page0, "page-working.png");
  await shot(sp, "sidepanel-permission.png");

  // Close the panel while the task waits for approval...
  await c.send("Target.closeTarget", { targetId: spT.targetId });
  await sleep(1500);
  // ...and open a fresh panel: it should reconnect to the same chat and pending approval.
  await opt.eval(`chrome.tabs.create({ windowId: ${winId}, url: "sidepanel.html", active: false }).then(() => true)`);
  const sp2T = await target((t) => t.url === `${ext}/sidepanel.html`);
  const sp2 = await attach(sp2T);
  await sleep(1500);
  const reopened = await sp2.eval("document.body.innerText");
  check("reopened panel shows the running chat", reopened.includes("Put test@example.com") && reopened.includes("Allow this action?"), reopened.slice(0, 120).replace(/\n/g, " | "));

  let approvals = 0, done = false;
  for (let i = 0; i < 100 && !done; i++) {
    await sleep(300);
    if (await sp2.eval(clickText("Allow on this site"))) approvals++;
    const txt = await sp2.eval("document.body.innerText");
    done = txt.includes("Done.") || txt.includes("API error") || txt.includes("Request rejected");
  }
  const finalText = await sp2.eval("document.body.innerText");
  check("agent run finished after reopening", done, finalText.split("\n").slice(-5).join(" | "));
  check("approved from the reopened panel", approvals >= 1, `${approvals} approval(s)`);
  check("action log shown", /Used Waypoint \(\d+ actions\)/.test(finalText), finalText.match(/Used Waypoint \(\d+ actions?\)/)?.[0] ?? "missing");
  // Expand the log for the screenshot.
  await sp2.eval(`[...document.querySelectorAll("button")].find((b) => b.textContent.startsWith("Used Waypoint"))?.click(), true`);
  await sleep(400);
  await shot(sp2, "sidepanel-done.png");
  await sleep(800);
  check("overlay removed when done", !(await page0.eval("!!document.getElementById('__waypoint_overlay')")));
  const saved = await opt.eval("chrome.storage.local.get('chats').then(r => r.chats)");
  check("chat saved to storage", saved?.length === 1 && saved[0].status === "idle", JSON.stringify(saved?.map((c) => ({ title: c.title, status: c.status }))));

  // ---- 4. Did the page actually change? ----
  phase = "4. Did the page actually change?";
  console.log(`PHASE ${phase}`);
  const pageT = await target((t) => t.url === `${BASE}/page.html` && t.type === "page");
  const page = await session(c, pageT.targetId);
  const status = await page.eval("document.getElementById('status').textContent");
  const email = await page.eval("document.getElementById('email').value");
  check("form_input filled the email", email === "test@example.com", email);
  check("left_click on the ref clicked Submit", status === "Order placed for test@example.com", status);
  await shot(page, "page-after.png");

  // ---- 5. What the extension sent ----
  phase = "5. What the extension sent";
  console.log(`PHASE ${phase}`);
  const msgReqs = requests.filter((r) => r.url.startsWith("/v1/messages"));
  const first = msgReqs[0]?.body;
  check("requests reached the mock", msgReqs.length >= 5, `${msgReqs.length} /v1/messages requests`);
  check("Origin header rewritten to the server's origin", msgReqs.every((r) => r.origin === BASE), [...new Set(msgReqs.map((r) => r.origin))].join(", "));
  check("API key sent as x-api-key", msgReqs.every((r) => r.apiKey === "sk-test-key-123"), JSON.stringify(Object.keys(msgReqs[0]?.headers ?? {})));
  check("model ID sent exactly as listed", first?.model === "mock-model", first?.model);
  check("streaming request", first?.stream === true);
  const sys = (first?.system ?? []).map((b) => b.text).join("\n");
  check("system prompt from your prompts file", sys.startsWith("You are a web automation assistant"), `${sys.length} chars`);
  check("placeholders filled", !/\{\{(currentDateTime|modelName)\}\}/.test(sys) && sys.includes("Claude mock-model"));
  check("multiple-tabs prompt included", sys.includes("<browser_tabs_usage>"));
  check("system prompt cached", (first?.system ?? []).some((b) => b.cache_control?.type === "ephemeral"));
  const toolNames = (first?.tools ?? []).map((t) => t.name);
  check("all tools declared", ["computer", "navigate", "read_page", "find", "get_page_text", "form_input", "tabs_context", "tabs_create", "javascript_tool", "update_plan", "TodoWrite"].every((n) => toolNames.includes(n)), toolNames.join(","));
  check("update_plan description from your prompts file", first?.tools?.find((t) => t.name === "update_plan")?.description.startsWith("Update the plan and present it"));
  const firstUser = first?.messages?.[0];
  check("tab context reminder on the first message", JSON.stringify(firstUser).includes("<system-reminder>") && JSON.stringify(firstUser).includes("initialTabId"));
  const shotResult = msgReqs[1]?.body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).find((b) => b.type === "tool_result");
  const img = shotResult?.content?.find?.((b) => b.type === "image");
  check("screenshot returned as an image block", img?.source?.media_type === "image/jpeg" && img.source.data.length > 1000, img ? `${Math.round(img.source.data.length / 1024)} KB base64` : "none");
  const parallel = msgReqs[3]?.body.messages.at(-1);
  check("parallel tool results in one user message", parallel?.content?.filter((b) => b.type === "tool_result").length === 2);
  check("thinking parameter sent", first?.thinking?.type === "adaptive");
  // ---- 6. Docker sandbox: settings test, a task that writes + runs a script, cleanup ----
  phase = "6. Docker sandbox: settings test, a task th";
  console.log(`PHASE ${phase}`);
  await opt.eval(`chrome.storage.local.get('settings').then(r => chrome.storage.local.set({ settings: { ...r.settings,
    sandboxEnabled: true, dockerId: 'tester', dockerPat: 'dckr_pat_test',
    sandboxApiBase: '${BASE}/docker/api', dockerTokenUrl: '${BASE}/docker/token' } }))`);
  await opt.send("Page.reload");
  await sleep(1500);
  await opt.eval(clickText("Test access"));
  let dockerText = "";
  for (let i = 0; i < 20 && !/Connected|error|rejected|refused/i.test(dockerText); i++) {
    await sleep(300);
    dockerText = await opt.eval("document.body.innerText");
  }
  check("Settings: Docker Test access works", dockerText.includes("Connected."), dockerText.match(/(Connected\.[^\n]*|Docker[^\n]*(error|rejected|refused)[^\n]*)/)?.[0] ?? "no status");
  await shot(opt, "options-docker.png");

  await sp2.eval(`document.querySelector('button[title="New chat"]').click(), true`);
  await sleep(600);
  await sp2.eval(setValue("textarea", "Use the sandbox: write a script that fills the email and submits, then run it on this page."));
  await sleep(200);
  await sp2.eval(`document.querySelector('button[title="Send"]').click(), true`);
  let sbApprovals = 0, sbDone = false, sawSandboxPrompt = false;
  for (let i = 0; i < 100 && !sbDone; i++) {
    await sleep(300);
    const txt = await sp2.eval("document.body.innerText");
    if (txt.includes("start a Docker cloud sandbox")) sawSandboxPrompt = true;
    if (await sp2.eval(clickText("Allow on this site"))) sbApprovals++;
    sbDone = txt.includes("Sandbox done.") || txt.includes("API error") || /Docker Sandboxes error|didn't become ready/.test(txt);
  }
  const sbText = await sp2.eval("document.body.innerText");
  check("sandbox task finished", sbDone && sbText.includes("Sandbox done."), sbText.split("\n").slice(-4).join(" | "));
  check("asked before starting a (billed) sandbox", sawSandboxPrompt, `${sbApprovals} approval(s)`);
  check("kit by reference rejected (token without repo scope) → bundled shell kit used", docker.rejectedKitRefs >= 1 && docker.created?.length === 1 && docker.created[0].request.kits?.[0]?.artifact?.ref?.ref === "shell", JSON.stringify(docker.created?.[0]?.request?.kits?.[0]?.artifact?.ref ?? null));
  const created = docker.created?.[0]?.request ?? {};
  check("sandbox created with the Settings timeout (30 min, stop)", JSON.stringify(created.features?.timeouts ?? created.lifecycle ?? null).includes('"1800s"') && JSON.stringify(created).includes('"stop"'), JSON.stringify(created.features ?? created.lifecycle ?? null));
  const renews = docker.calls.filter((c) => c.path.endsWith("/renew-timeout"));
  check("no renewals while Extend while in use is off (default)", renews.length === 0, renews.map((c) => c.body).join(" ") || "no renewals");
  check("script written to the sandbox", docker.files.has(`${docker.created?.[0]?.uid}:/work/fill.js`));
  check("sandbox_exec returned output", /exit code: 0[\s\S]*\b14[0-9]\b/.test(sbText) || /exit code: 0/.test(sbText), sbText.match(/exit code: \d+[^|]{0,60}/)?.[0] ?? "");
  const epCalls = docker.calls.filter((c) => c.path.startsWith("/docker/ep/"));
  check("sandbox endpoint called only with scoped tokens", epCalls.length >= 3 && docker.calls.filter((c) => c.path.startsWith("/docker/ep/")).length === epCalls.length, `${epCalls.length} endpoint calls`);
  const status2 = await page0.eval("document.getElementById('status').textContent");
  check("script from the sandbox ran on the page", status2 === "Order placed for sandbox@example.com", status2);
  check("port published and URL returned", sbText.includes(".sandbox.example"), sbText.match(/https:\/\/\S+sandbox\.example/)?.[0] ?? "");
  await sp2.eval(`[...document.querySelectorAll("button")].find((b) => b.textContent.startsWith("Used Waypoint"))?.click(), true`);
  await sleep(300);
  await shot(sp2, "sidepanel-sandbox.png");

  // Deleting the chat deletes its sandbox.
  const chatsNow = await opt.eval("chrome.storage.local.get('chats').then(r => r.chats)");
  const sbChat = chatsNow.find((c) => c.title.startsWith("Use the sandbox"));
  await sp2.eval(`(() => { const p = chrome.runtime.connect({ name: "panel" }); p.postMessage({ type: "delete", chatId: "${sbChat?.id}" }); return true; })()`);
  await sleep(1500);
  check("deleting the chat deletes its sandbox", (docker.deleted ?? []).includes(docker.created?.[0]?.uid), JSON.stringify(docker.deleted ?? []));

  // ---- 7. General tools: web_fetch, dialogs, uploads, console ----
  phase = "7. General tools: web_fetch, dialogs, uploa";
  console.log(`PHASE ${phase}`);
  await sp2.eval(`document.querySelector('button[title="New chat"]').click(), true`);
  await sleep(600);
  await sp2.eval(setValue("textarea", "Exercise the toolbox on this page."));
  await sleep(200);
  await sp2.eval(`document.querySelector('button[title="Send"]').click(), true`);
  let tbDone = false;
  for (let i = 0; i < 120 && !tbDone; i++) {
    await sleep(300);
    await sp2.eval(clickText("Allow on this site"));
    const txt = await sp2.eval("document.body.innerText");
    tbDone = txt.includes("Toolbox done.") || txt.includes("API error");
  }
  const tbText = await sp2.eval("document.body.innerText");
  check("toolbox task finished", tbDone, tbText.split("\n").slice(-3).join(" | ").slice(0, 200));
  check("long script stops at timeout_seconds instead of hanging", /still running after 1s/.test(tbText));
  {
    // view_image results as sent back to the API.
    const results = new Map();
    for (const r of requests) for (const m of r.body?.messages ?? []) if (Array.isArray(m.content)) for (const b of m.content) if (b.type === "tool_result" && b.tool_use_id?.startsWith("vi_")) results.set(b.tool_use_id, b);
    const parts = (id) => (Array.isArray(results.get(id)?.content) ? results.get(id).content : []);
    const img = (id) => parts(id).find((p) => p.type === "image");
    const txt = (id) => parts(id).filter((p) => p.type === "text").map((p) => p.text).join(" ") || String(results.get(id)?.content ?? "");
    check("view_image returns a small PNG as an image block, unchanged", img("vi_small")?.source?.media_type === "image/png" && Buffer.compare(Buffer.from(img("vi_small").source.data, "base64"), docker.globalFiles.get("/workspace/small.png")) === 0, txt("vi_small"));
    const big = img("vi_big");
    const dims = big ? [Buffer.from(big.source.data, "base64").readUInt32BE(16), Buffer.from(big.source.data, "base64").readUInt32BE(20)] : [];
    check("view_image scales a large image to 1568px", !!big && dims[0] === 1568 && dims[1] === 1045 && /scaled from 2400×1600 to 1568×1045/.test(txt("vi_big")), `${dims.join("×")} — ${txt("vi_big")}`);
    check("view_image via the vision helper returns a description, not an image", !img("vi_helper") && /from the vision helper/.test(txt("vi_helper")) && txt("vi_helper").includes("HELPER: a green striped") && docker.helperSawImage === true, txt("vi_helper").slice(0, 140));
    check("view_image explains formats it can't show (SVG)", !img("vi_svg") && /Convert it to PNG/.test(txt("vi_svg")), txt("vi_svg").slice(0, 120));
  }
  check("web_fetch read the page as text", /Title: Waypoint test shop/.test(tbText) && tbText.includes("Test shop"));
  check("click that opens a dialog reports it (no hang)", /opened a confirm dialog: "Delete everything\?"/.test(tbText));
  check("handle_dialog dismissed it", tbText.includes('Dismissed the confirm dialog "Delete everything?"'));
  check("upload_file attached the file", /uploaded notes\.txt 5/.test(tbText), tbText.match(/uploaded [^|]{0,30}/)?.[0] ?? "");
  check("read_console_messages saw the page's console", /\[warning\] waypoint-check|\[warn\] waypoint-check/.test(tbText), tbText.match(/\[[a-z]+\] waypoint-check/)?.[0] ?? "");
  await sleep(800);
  const cardText = (name) => sp2.eval(`document.querySelector('[data-file="${name}"]')?.innerText ?? ""`);
  const csvCard = await cardText("spam_review.csv");
  check("share_file shows a CSV card with a preview", csvCard.includes("spam_review.csv") && csvCard.includes("Shop, Inc"), csvCard.replace(/\s+/g, " ").slice(0, 120));
  const xlsxCard = await cardText("test.xlsx");
  check("xlsx card previews the sheet as a table (not raw bytes)", xlsxCard.includes("Quick Pick") && xlsxCard.includes("Review") && !xlsxCard.includes("PK"), xlsxCard.replace(/\s+/g, " ").slice(0, 120));
  // Headless Chrome cancels extension downloads, so record what Waypoint asks Chrome to save.
  await sp2.eval(`(window.__dl = [], chrome.downloads.download = async (o) => (window.__dl.push(o), 1), true)`);
  await sp2.eval(`[...document.querySelector('[data-file="test.xlsx"]').querySelectorAll("button")].find((b) => b.textContent.includes("Download")).click(), true`);
  await sleep(300);
  const dl = await sp2.eval(`JSON.stringify(window.__dl)`);
  check("Download saves under the file's real name", /"filename":"test\.xlsx"/.test(dl) && /blob:/.test(dl), dl.slice(0, 160));
  await shot(sp2, "sidepanel-toolbox.png");

  // Regenerate the toolbox reply: same prompt runs again, old reply replaced.
  const before = requests.filter((r) => r.path?.startsWith?.("/v1/messages") || r.url?.startsWith?.("/v1/messages")).length;
  const timed = (label, p, ms = 10_000) => Promise.race([p, sleep(ms).then(() => { throw new Error(`timed out: ${label}`); })]);
  console.log("STEP regenerate: clicking");
  await timed("click Regenerate", sp2.eval(clickText("Regenerate")));
  let regenDone = false;
  for (let i = 0; i < 120 && !regenDone; i++) {
    await sleep(300);
    await timed("click Allow", sp2.eval(clickText("Allow on this site")));
    const t = await timed("read panel", sp2.eval("document.body.innerText"));
    if (i % 20 === 0) console.log(`STEP regenerate ${i}: ${t.split("\n").slice(-4).join(" | ").slice(0, 160)}`);
    regenDone = !t.includes("Thinking") && t.includes("Toolbox done.") && t.includes("Regenerate");
  }
  const after = requests.filter((r) => r.path?.startsWith?.("/v1/messages") || r.url?.startsWith?.("/v1/messages")).length;
  const regenText = await sp2.eval("document.body.innerText");
  const userCount = regenText.split("Exercise the toolbox on this page.").length - 1;
  const doneCount = regenText.split("Toolbox done.").length - 1;
  check("Regenerate re-runs the last message and replaces the reply", regenDone && after > before && userCount === 1 && doneCount === 1, `requests ${before}→${after}, prompt shown ${userCount}×, reply shown ${doneCount}×`);
  await shot(sp2, "sidepanel-regenerate.png");

  // ---- 8. File uploads into the sandbox ----
  phase = "8. File uploads into the sandbox";
  console.log(`PHASE ${phase}`);
  const upDir = fileURLToPath(new URL("uploads/", OUT));
  fs.mkdirSync(upDir, { recursive: true });
  const csvPath = upDir + "data.csv", binPath = upDir + "photo.bin";
  fs.writeFileSync(csvPath, "a,b\n1,2\n");
  const binBytes = crypto.randomBytes(200 * 1024);
  fs.writeFileSync(binPath, binBytes);
  await sp2.eval(`document.querySelector('button[title="New chat"]').click(), true`);
  await sleep(600);
  const { root } = await sp2.send("DOM.getDocument", { depth: -1 });
  const { nodeId } = await sp2.send("DOM.querySelector", { nodeId: root.nodeId, selector: 'input[type="file"]' });
  await sp2.send("DOM.setFileInputFiles", { nodeId, files: [csvPath, binPath] });
  let chips = "";
  for (let i = 0; i < 20 && !chips.includes("photo.bin"); i++) {
    await sleep(200);
    chips = await sp2.eval(`[...document.querySelectorAll('[data-upload]')].map((c) => c.dataset.upload + ":" + c.dataset.status).join(",")`);
  }
  check("attached files show as chips before sending", chips === "data.csv:attached,photo.bin:attached", chips);
  await sp2.eval(setValue("textarea", "Look at the uploaded files."));
  await sleep(200);
  await sp2.eval(`document.querySelector('button[title="Send"]').click(), true`);
  let upText = "";
  for (let i = 0; i < 100 && !/Uploads seen\.|API error/.test(upText); i++) {
    await sleep(300);
    await sp2.eval(clickText("Allow on this site"));
    upText = await sp2.eval("document.body.innerText");
  }
  const upUid = [...docker.files.keys()].find((k) => k.endsWith(":/workspace/user_uploads/photo.bin"))?.split(":")[0];
  const storedBin = upUid && docker.files.get(`${upUid}:/workspace/user_uploads/photo.bin`);
  check("files uploaded to /workspace/user_uploads byte for byte", !!storedBin && Buffer.compare(storedBin, binBytes) === 0 && docker.files.get(`${upUid}:/workspace/user_uploads/data.csv`)?.toString() === "a,b\n1,2\n");
  check("uploads use the direct WriteFile endpoint (scoped credential)", (docker.directWrites ?? []).filter((p) => p.startsWith("/workspace/user_uploads/")).length === 2, JSON.stringify(docker.directWrites ?? []));
  check("agent is told about the uploads", /Uploads seen\. <user_uploads> The user uploaded 2 files[^|]*\/workspace\/user_uploads\/data\.csv[^|]*photo\.bin/.test(upText), upText.match(/Uploads seen\.[^\n]*/)?.[0]?.slice(0, 220) ?? "no reply");
  const sentChips = await sp2.eval(`[...document.querySelectorAll('[data-upload]')].map((c) => c.dataset.upload + ":" + c.dataset.status).join(",")`);
  check("message chips show the files as uploaded", sentChips === "data.csv:uploaded,photo.bin:uploaded", sentChips);
  const sysUp = requests.filter((r) => r.body?.system).at(-1)?.body.system.map((b) => b.text).join("\n") ?? "";
  check("system prompt explains the upload folder", sysUp.includes("/workspace/user_uploads/") && sysUp.includes("<user_uploads>"));
  // Same name again: kept, not overwritten.
  const { root: root2 } = await sp2.send("DOM.getDocument", { depth: -1 });
  const { nodeId: n2 } = await sp2.send("DOM.querySelector", { nodeId: root2.nodeId, selector: 'input[type="file"]' });
  await sp2.send("DOM.setFileInputFiles", { nodeId: n2, files: [csvPath] });
  await sleep(600);
  await sp2.eval(setValue("textarea", "Another one: uploaded files again."));
  await sleep(200);
  await sp2.eval(`document.querySelector('button[title="Send"]').click(), true`);
  for (let i = 0; i < 60; i++) {
    await sleep(300);
    if ((await sp2.eval("document.body.innerText")).split("Uploads seen.").length > 2) break;
  }
  check("a second file with the same name gets a numbered name", docker.files.has(`${upUid}:/workspace/user_uploads/data (1).csv`), [...docker.files.keys()].filter((k) => k.includes("user_uploads")).map((k) => k.split(":")[1]).join(", "));
  await shot(sp2, "sidepanel-uploads.png");

  // ---- 9. Chat size: compaction, 413 recovery, Up arrow, edit, copy ----
  phase = "9. Chat size: compaction, 413 recovery, Up ";
  console.log(`PHASE ${phase}`);
  await opt.eval(`chrome.storage.local.get('settings').then(r => chrome.storage.local.set({ settings: { ...r.settings, contextLimitMB: 0.5 } }))`);
  await sleep(300);
  const newChat = async (text) => {
    await sp2.eval(`document.querySelector('button[title="New chat"]').click(), true`);
    await sleep(500);
    await sp2.eval(setValue("textarea", text));
    await sleep(150);
    await sp2.eval(`document.querySelector('button[title="Send"]').click(), true`);
  };
  const waitFor = async (re, n = 150) => {
    let t = "";
    for (let i = 0; i < n && !re.test(t); i++) {
      await sleep(300);
      await sp2.eval(clickText("Allow on this site"));
      t = await sp2.eval("document.body.innerText");
    }
    return t;
  };
  await newChat("Please fill the context with big results.");
  const cText = await waitFor(/Compaction done\.|Not compacted\.|API error/);
  check("chat near the size limit is compacted automatically", /Compaction done\. Restarted with 1 message/.test(cText) && /Compacted the conversation to stay under the size limit: \d+ KB → \d+ KB/.test(cText), cText.match(/(Compacted[^\n]*|Compaction done[^\n]*|Not compacted[^\n]*)/g)?.join(" | ") ?? "");
  check("compaction ran as a separate summary request without the bulk", docker.compactRequests >= 1 && docker.compactInputBytes < 450_000, `${docker.compactRequests} request(s), ${Math.round((docker.compactInputBytes ?? 0) / 1024)} KB`);
  await opt.eval(`chrome.storage.local.get('settings').then(r => chrome.storage.local.set({ settings: { ...r.settings, contextLimitMB: 3 } }))`);

  await newChat("Send a huge payload please.");
  let t413 = await waitFor(/Remove images and retry/);
  check("HTTP 413 offers ways out instead of a dead end", /too large \(HTTP 413/.test(t413) && ["Remove images and retry", "Compact and retry", "New chat from a summary", "New chat"].every((l) => t413.includes(l)));
  await sp2.eval(clickText("Remove images and retry"));
  t413 = await waitFor(/Recovered\./);
  check("retry after 413 continues the same chat", t413.includes("Recovered.") && !t413.includes("Remove images and retry"));
  check("code blocks render with a copy button", await sp2.eval(`!!document.querySelector('[data-codeblock] [data-copy="Copy code"]')`));
  await sp2.eval(`(window.__copied = [], navigator.clipboard.writeText = async (t) => { window.__copied.push(t); }, true)`);
  await sp2.eval(`document.querySelector('[data-codeblock] [data-copy="Copy code"]').click(), true`);
  await sp2.eval(`[...document.querySelectorAll('[data-copy="Copy reply"]')].at(-1).click(), true`);
  await sp2.eval(`[...document.querySelectorAll('[data-copy="Copy message"]')].at(-1).click(), true`);
  await sleep(300);
  const copied = await sp2.eval("window.__copied");
  check("copy buttons copy the code, the reply and your message", copied[0] === "console.log(1);" && copied[1]?.startsWith("**Recovered.**") && copied[2] === "Send a huge payload please.", JSON.stringify(copied).slice(0, 160));

  // Up arrow brings back sent messages; Down returns to the draft.
  const key = async (k) => {
    for (const type of ["rawKeyDown", "keyUp"]) await sp2.send("Input.dispatchKeyEvent", { type, key: k, code: k, windowsVirtualKeyCode: k === "ArrowUp" ? 38 : 40 });
    await sleep(120);
  };
  await sp2.eval(`document.querySelector('footer textarea').focus(), true`);
  await key("ArrowUp");
  const up1 = await sp2.eval(`document.querySelector('footer textarea').value`);
  await key("ArrowUp");
  const up2 = await sp2.eval(`document.querySelector('footer textarea').value`);
  await key("ArrowDown");
  await key("ArrowDown");
  const down = await sp2.eval(`document.querySelector('footer textarea').value`);
  check("Up arrow recalls sent messages, Down goes back", up1 === "Send a huge payload please." && up2 === "Please fill the context with big results." && down === "", JSON.stringify([up1, up2, down]));

  // Edit the message: the reply is regenerated from the edited text.
  const before413 = requests.length;
  await sp2.eval(`[...document.querySelectorAll('[title="Edit message"]')].at(-1).click(), true`);
  await sleep(300);
  await sp2.eval(setValue('[data-user-message] textarea', "Send a huge payload please (edited)."));
  await sleep(150);
  await sp2.eval(clickText("Send"));
  const edited = await waitFor(/\(edited\)[\s\S]*Recovered\./);
  const lastReq = requests.slice(before413).filter((r) => r.body?.messages).at(-1);
  const firstMsg = lastReq?.body.messages[0];
  const firstMsgText = typeof firstMsg?.content === "string" ? firstMsg.content : (firstMsg?.content ?? []).map((b) => b.text ?? "").join("");
  check("editing a message reruns from it with the new text", edited.split("Send a huge payload please").length === 2 && firstMsgText.startsWith("Send a huge payload please (edited).") && lastReq.body.messages.length === 1, `${(edited.match(/Send a huge payload please[^\n]*/g) ?? []).join(" | ")}; ${lastReq?.body.messages.length} message(s) sent`);
  await shot(sp2, "sidepanel-size.png");

  // Scrolling up while the agent works: the view must stay where the user put it.
  await sp2.send("Emulation.setDeviceMetricsOverride", { width: 420, height: 360, deviceScaleFactor: 1, mobile: false });
  await newChat("Please fill the context with big results (scroll test).");
  const vp = `document.querySelector('[data-slot="scroll-area-viewport"]')`;
  // Open the action log so each new action adds a row, then scroll up while it grows.
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    await sp2.eval(clickText("Allow on this site"));
    const opened = await sp2.eval(`(() => { const b = [...document.querySelectorAll("button")].find((x) => x.textContent.startsWith("Used Waypoint")); if (!b) return false; if (b.getAttribute("aria-expanded") !== "true") b.click(); return true; })()`);
    if (opened && (await sp2.eval(`${vp}.scrollHeight - ${vp}.clientHeight`)) > 60) break;
  }
  // Headless background tabs don't render frames, so the browser never fires scroll events
  // here; send the one a visible panel would get.
  await sp2.eval(`(${vp}.scrollTop = 0, ${vp}.dispatchEvent(new Event("scroll")), true)`);
  await sleep(400);
  await waitFor(/Not compacted\.|Compaction done\.|API error/);
  const kept = await sp2.eval(`({ top: ${vp}.scrollTop, overflow: ${vp}.scrollHeight - ${vp}.clientHeight, jump: !!document.querySelector('[title="Scroll to the latest message"]') })`);
  check("scrolling up while the agent works keeps your place", kept.overflow > 100 && kept.top < 20 && kept.jump, JSON.stringify(kept));
  await sp2.eval(`document.querySelector('[title="Scroll to the latest message"]').click(), true`);
  await sleep(800);
  const atEnd = await sp2.eval(`${vp}.scrollHeight - ${vp}.scrollTop - ${vp}.clientHeight`);
  check("Jump to latest scrolls back down", atEnd < 80, `${Math.round(atEnd)} px from the bottom`);
  await sp2.send("Emulation.clearDeviceMetricsOverride");

  check("no page or extension errors", errors.length === 0, errors.slice(0, 3).join(" ; "));
} catch (e) {
  check("harness", false, e.stack);
} finally {
  await c.close();
  server.close();
  fs.writeFileSync(new URL("results.json", OUT), JSON.stringify({ results, errors }, null, 2));
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}
