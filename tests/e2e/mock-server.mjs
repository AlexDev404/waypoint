// Minimal Anthropic-compatible mock: GET /v1/models and streaming POST /v1/messages.
// Plays a scripted agent session and records every request for inspection.
import http from "node:http";
import fs from "node:fs";

// ---------- Docker Sandboxes mock (shapes from the Docker Sandboxes OpenAPI v1 spec) ----------
const b64url = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (sub, ttl = 3600) => `${b64url({ alg: "none", typ: "JWT" })}.${b64url({ sub, exp: Math.floor(Date.now() / 1000) + ttl })}.sig`;
export const docker = { sandboxes: new Map(), files: new Map(), calls: [], globalFiles: new Map() };

// A tiny but valid .xlsx (zip of the minimal OOXML parts), for preview tests.
import { deflateRawSync, deflateSync, crc32 } from "node:zlib";
export function makeXlsx(rows) {
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const strings = [];
  const idx = (s) => (strings.includes(s) ? strings.indexOf(s) : strings.push(s) - 1);
  const sheetRows = rows.map((r, i) => `<row r="${i + 1}">${r.map((v, j) => `<c r="${String.fromCharCode(65 + j)}${i + 1}" t="s"><v>${idx(v)}</v></c>`).join("")}</row>`).join("");
  const files = {
    "[Content_Types].xml": `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>`,
    "_rels/.rels": `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    "xl/workbook.xml": `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Review" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
    "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows}</sheetData></worksheet>`,
  };
  files["xl/sharedStrings.xml"] = `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${strings.map((s) => `<si><t>${esc(s)}</t></si>`).join("")}</sst>`;
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text), data = deflateRawSync(raw), nameBuf = Buffer.from(name), crc = crc32(raw);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(nameBuf.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt32LE(offset, 42);
    locals.push(lh, nameBuf, data); centrals.push(ch, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
// Solid-color RGB PNG of any size, for view_image tests.
function makePng(w, h) {
  const row = Buffer.alloc(1 + w * 3);
  for (let x = 0; x < w; x++) row.set([40, 90 + (x % 100), 60], 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
docker.globalFiles.set("/workspace/small.png", makePng(64, 48));
docker.globalFiles.set("/workspace/big.png", makePng(2400, 1600));
docker.globalFiles.set("/workspace/logo.svg", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>'));
docker.globalFiles.set("/work/test.xlsx", makeXlsx([["Sender", "Subject", "Verdict"], ["Kraken", "Quick Pick", "Spam"]]));

function sandboxResource(base, uid, status = "running") {
  return {
    name: `sandboxes/${uid}`, uid, displayName: `waypoint-${uid.slice(0, 6)}`,
    core: {
      status, etag: `"${uid}-1"`, imageRef: "ubuntu:24.04", resources: { cpus: 2, memoryMib: "4096" },
      endpoint: {
        uri: `${base}/docker/ep/${uid}`, protocol: "http", credentialAudience: `aud-${uid}`,
        sandbox: `sandboxes/${uid}`, sandboxUid: uid, apiVersion: "v1",
        capabilities: ["exec", "readFile", "writeFile", "stat", "list", "mkdir"],
        authentication: { scheme: "scopedBearer", credentialTransports: ["authorizationHeader"] },
      },
      ports: [],
    },
  };
}

function handleDocker(req, res, body, base, raw = Buffer.from(body)) {
  const url = new URL(req.url, base);
  const auth = req.headers.authorization ?? "";
  const json = (code, obj, headers = {}) => {
    res.writeHead(code, { "content-type": "application/json", ...headers });
    res.end(obj === undefined ? "" : JSON.stringify(obj));
  };
  docker.calls.push({ method: req.method, path: url.pathname + url.search, auth: auth.slice(7, 7 + 40), origin: req.headers.origin ?? null, type: req.headers["content-type"] ?? null, body: body.slice(0, 300) });
  // Token exchange (Docker Hub /v2/auth/token)
  if (url.pathname === "/docker/token" && req.method === "POST") {
    const { identifier, secret } = JSON.parse(body || "{}");
    if (identifier !== "tester" || secret !== "dckr_pat_test") return json(401, { detail: "incorrect username or password" });
    return json(200, { access_token: jwt("mgmt:tester") });
  }
  // Management API
  let m;
  if (url.pathname.startsWith("/docker/api/")) {
    if (!auth.includes(b64url({ alg: "none", typ: "JWT" }))) return json(401, { code: "unauthenticated", message: "missing token" });
    const path = url.pathname.slice("/docker/api".length);
    if (path === "/v1/sandboxes" && req.method === "GET") return json(200, { sandboxes: [...docker.sandboxes.values()], nextPageToken: "" });
    if (path === "/v1/sandboxes" && req.method === "POST") {
      const reqBody = JSON.parse(body || "{}");
      // Like Docker: a kit by reference needs a token with repository read scope.
      if (reqBody.kits?.some((k) => k.kitReference)) {
        docker.rejectedKitRefs = (docker.rejectedKitRefs ?? 0) + 1;
        return json(400, { code: "invalidArgument", message: "personal access token lacks a repository scope (repo:read or higher)" });
      }
      const uid = `sbx${Math.random().toString(16).slice(2, 10)}`;
      const r = sandboxResource(base, uid);
      docker.sandboxes.set(uid, r);
      docker.created = (docker.created ?? []).concat({ uid, request: JSON.parse(body || "{}") });
      return json(201, r, { etag: r.core.etag });
    }
    if ((m = path.match(/^\/v1\/sandboxes\/([^/]+)$/))) {
      const r = docker.sandboxes.get(m[1]);
      if (!r) return json(404, { code: "not_found", message: "sandbox not found" });
      if (req.method === "GET") return json(200, r, { etag: r.core.etag });
      if (req.method === "DELETE") {
        docker.sandboxes.delete(m[1]);
        docker.deleted = (docker.deleted ?? []).concat(m[1]);
        res.writeHead(204);
        return res.end();
      }
    }
    if ((m = path.match(/^\/v1\/sandboxes\/([^/]+)\/renew-timeout$/))) return json(200, docker.sandboxes.get(m[1]));
    if ((m = path.match(/^\/v1\/sandboxes\/([^/]+)\/endpoint-credentials$/))) {
      const { permissions = [] } = JSON.parse(body || "{}");
      return json(200, { token: jwt(`scoped:${m[1]}:${permissions.join(",")}`, 300), expireTime: new Date(Date.now() + 300_000).toISOString(), permissions, sandbox: `sandboxes/${m[1]}`, audience: `aud-${m[1]}` });
    }
    if ((m = path.match(/^\/v1\/sandboxes\/([^/]+)\/ports$/)) && req.method === "POST") {
      const { port } = JSON.parse(body || "{}");
      const p = { number: port.number, protocol: "tcp", url: `https://${m[1]}-${port.number}.sandbox.example`, name: `sandboxes/${m[1]}/ports/${port.number}`, etag: `"p1"` };
      docker.sandboxes.get(m[1])?.core.ports.push({ number: p.number, url: p.url });
      return json(201, p);
    }
    return json(404, { code: "not_found", message: `mock: no route ${req.method} ${path}` });
  }
  // Sandbox endpoint (processes, files): requires a scoped credential, never the management token
  if ((m = url.pathname.match(/^\/docker\/ep\/([^/]+)(\/v1\/.*)$/))) {
    const [, uid, path] = m;
    const claims = auth.split(".")[1] ? JSON.parse(Buffer.from(auth.split(".")[1], "base64url").toString()) : {};
    if (!String(claims.sub ?? "").startsWith(`scoped:${uid}`)) return json(403, { code: "permission_denied", message: "a scoped endpoint credential is required" });
    const fsKey = (p) => `${uid}:${p}`;
    if (path === "/v1/processes/exec" && req.method === "POST") {
      const { cmd = [], env = {} } = JSON.parse(body || "{}");
      if (cmd[0] === "sh" && env.WAYPOINT_B64 !== undefined && /base64 -d/.test(cmd[2])) {
        const data = Buffer.from(env.WAYPOINT_B64, "base64");
        const key = fsKey(cmd[4]);
        docker.files.set(key, / >> /.test(cmd[2]) ? Buffer.concat([docker.files.get(key) ?? Buffer.alloc(0), data]) : data);
        return json(200, { exitCode: 0, stdout: "", stderr: "", incomplete: false });
      }
      let stdout = "", stderr = "", exitCode = 0;
      if (cmd[0] === "mkdir" || cmd[0] === "chmod") stdout = "";
      else if (cmd[0] === "sh" && /ls -1A/.test(cmd[2] ?? "")) {
        const dir = cmd[4] + "/";
        stdout = [...docker.files.keys()].filter((k) => k.startsWith(`${uid}:${dir}`)).map((k) => k.slice(uid.length + 1 + dir.length)).join("\n");
      }
      else if (cmd[0] === "sh" && cmd[1] === "-c") {
        const c = cmd[2];
        const wc = c.match(/^wc -c < (\S+)$/);
        if (wc) {
          const f = docker.files.get(fsKey(wc[1]));
          if (f) stdout = `${f.length}\n`; else { stderr = `sh: ${wc[1]}: No such file\n`; exitCode = 1; }
        } else stdout = `ran: ${c}\n`;
      } else { stderr = `unknown command ${cmd[0]}`; exitCode = 127; }
      return json(200, { exitCode, stdout: Buffer.from(stdout).toString("base64"), stderr: Buffer.from(stderr).toString("base64"), incomplete: false });
    }
    if (path === "/v1/files/content") {
      const fp = url.searchParams.get("path");
      if (req.method === "PUT") {
        docker.files.set(fsKey(fp), raw);
        docker.directWrites = (docker.directWrites ?? []).concat(fp);
        return json(200, { info: { path: fp, size: String(raw.length), mode: 420 } });
      }
      if (req.method === "GET") {
        const f = docker.files.get(fsKey(fp)) ?? docker.globalFiles.get(fp);
        if (!f) return json(404, { code: "not_found", message: "no such file" });
        res.writeHead(200, { "content-type": "application/octet-stream" });
        return res.end(f);
      }
    }
    return json(404, { code: "not_found", message: `mock endpoint: no route ${req.method} ${path}` });
  }
  return null;
}

export function startMock(port, logFile) {
  const requests = [];
  const base = `http://127.0.0.1:${port}`;
  const sse = (res, events) => {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "access-control-allow-origin": "*" });
    for (const [type, data] of events) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    res.end();
  };
  const message = (content, stop) => {
    const ev = [["message_start", { message: { id: `msg_${requests.length}`, type: "message", role: "assistant", model: "mock-model", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }]];
    content.forEach((b, i) => {
      if (b.type === "text") {
        ev.push(["content_block_start", { index: i, content_block: { type: "text", text: "" } }]);
        ev.push(["content_block_delta", { index: i, delta: { type: "text_delta", text: b.text } }]);
      } else {
        ev.push(["content_block_start", { index: i, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } }]);
        ev.push(["content_block_delta", { index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } }]);
      }
      ev.push(["content_block_stop", { index: i }]);
    });
    ev.push(["message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 20 } }]);
    ev.push(["message_stop", {}]);
    return ev;
  };

  const server = http.createServer((req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" });
      return res.end();
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const body = raw.toString("utf8");
      if (req.url.startsWith("/docker/")) {
        if (handleDocker(req, res, body, base, raw) !== null) return;
      }
      const entry = { method: req.method, url: req.url, origin: req.headers.origin ?? null, apiKey: req.headers["x-api-key"] ?? null, headers: req.headers, body: body ? JSON.parse(body) : null };
      requests.push(entry);
      fs.writeFileSync(logFile, JSON.stringify(requests, null, 2));
      if (req.url === "/page.html") {
        res.writeHead(200, { "content-type": "text/html" });
        return res.end(fs.readFileSync(new URL("./page.html", import.meta.url)));
      }
      if (req.url.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" });
        // A big catalog, like an aggregating proxy: the picker must stay usable.
        const extra = Array.from({ length: 120 }, (_, i) => ({ id: `vendor-${["alpha", "beta", "gamma"][i % 3]}-${i}`, display_name: `Vendor ${["Alpha", "Beta", "Gamma"][i % 3]} ${i}`, type: "model", created_at: "2026-01-01T00:00:00Z" }));
        const data = [{ id: "mock-model", display_name: "Mock Model", type: "model", created_at: "2026-01-01T00:00:00Z" }, { id: "claude-sonnet-5.5", display_name: "Sonnet 5.5 (dotted id)", type: "model", created_at: "2026-01-01T00:00:00Z" }, ...extra];
        return res.end(JSON.stringify({ data, has_more: false, first_id: data[0].id, last_id: data.at(-1).id }));
      }
      if (req.url.startsWith("/v1/messages")) {
        const msgs = entry.body.messages;
        const results = msgs.filter((m) => m.role === "user" && Array.isArray(m.content)).flatMap((m) => m.content.filter((b) => b.type === "tool_result"));
        const step = results.length;
        const textOf = (r) => (typeof r.content === "string" ? r.content : (r.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join(""));
        const firstUser = msgs.find((m) => m.role === "user");
        const firstText = typeof firstUser.content === "string" ? firstUser.content : firstUser.content.filter((b) => b.type === "text").map((b) => b.text).join("");
        const sysText = typeof entry.body.system === "string" ? entry.body.system : (entry.body.system ?? []).map((b) => b.text).join("\n");
        // Vision helper and compaction requests (separate calls made by Waypoint).
        if (sysText.startsWith("You are a vision helper")) {
          docker.helperRequests = (docker.helperRequests ?? 0) + 1;
          docker.helperSawImage = JSON.stringify(entry.body.messages).includes('"type":"image"');
          return sse(res, message([{ type: "text", text: "HELPER: a green striped test image, 64×48, no text." }], "end_turn"));
        }
        if (sysText.startsWith("You write compact summaries")) {
          docker.compactRequests = (docker.compactRequests ?? 0) + 1;
          docker.compactInputBytes = Buffer.byteLength(JSON.stringify(entry.body));
          return sse(res, message([{ type: "text", text: "SUMMARY: the user asked to fill the context; eight large script results were read; next step is to report back." }], "end_turn"));
        }
        if (firstText.includes("<conversation_summary>") && firstText.includes("fill the context")) {
          return sse(res, message([{ type: "text", text: `**Compaction done.** Restarted with ${msgs.length} message(s).` }], "end_turn"));
        }
        if (firstText.includes("fill the context")) {
          if (step < 8) return sse(res, message([{ type: "tool_use", id: `big_${step}`, name: "javascript_tool", input: { code: "return 'x'.repeat(49000);" } }], "tool_use"));
          return sse(res, message([{ type: "text", text: "**Not compacted.**" }], "end_turn"));
        }
        if (firstText.includes("huge payload")) {
          docker.payload413 = (docker.payload413 ?? 0) + 1;
          if (docker.payload413 === 1) {
            res.writeHead(413, { "content-type": "text/html" });
            return res.end("<html><head><title>413 Request Entity Too Large</title></head><body>413 Request Entity Too Large</body></html>");
          }
          return sse(res, message([{ type: "text", text: "**Recovered.** Here is code:\n\n```js\nconsole.log(1);\n```" }], "end_turn"));
        }
        if (firstText.includes("uploaded files")) {
          const lastUser = msgs.filter((m) => m.role === "user").at(-1);
          const t = typeof lastUser.content === "string" ? lastUser.content : lastUser.content.filter((b) => b.type === "text").map((b) => b.text).join("");
          const block = t.match(/<user_uploads>[\s\S]*<\/user_uploads>/)?.[0] ?? "NO UPLOAD BLOCK";
          return sse(res, message([{ type: "text", text: `**Uploads seen.** ${block.replace(/\n/g, " ")}` }], "end_turn"));
        }
        if (firstText.includes("toolbox")) {
          const tree = results[1] ? textOf(results[1]) : "";
          const confirmRef = tree.match(/button "Ask to confirm" \[(ref_\d+)\]/)?.[1] ?? "ref_missing";
          const uploadRef = tree.match(/button "Attachment" \[(ref_\d+)\]/)?.[1] ?? tree.match(/\[(ref_\d+)\][^\n]*\n?[^\n]*Attachment/)?.[1] ?? "ref_missing";
          const steps = [
            [{ type: "tool_use", id: "tb_0", name: "web_fetch", input: { url: `${base}/page.html` } }],
            [{ type: "tool_use", id: "tb_1", name: "read_page", input: { filter: "interactive" } }],
            [{ type: "tool_use", id: "tb_2", name: "computer", input: { action: "left_click", ref: confirmRef } }],
            [{ type: "tool_use", id: "tb_3", name: "handle_dialog", input: { action: "dismiss" } }],
            [{ type: "tool_use", id: "tb_4", name: "upload_file", input: { ref: uploadRef, file_name: "notes.txt", content: "hello" } }],
            [{ type: "tool_use", id: "tb_5", name: "javascript_tool", input: { code: "console.warn('waypoint-check'); return document.getElementById('status').textContent;" } }],
            [{ type: "tool_use", id: "tb_6", name: "read_console_messages", input: { pattern: "waypoint-check" } }],
            [{ type: "tool_use", id: "tb_9", name: "javascript_tool", input: { code: "await new Promise((r) => setTimeout(r, 3000)); return 'late';", timeout_seconds: 1 } }],
            // One call per step: the script advances by counting tool results.
            [{ type: "tool_use", id: "vi_small", name: "view_image", input: { path: "/workspace/small.png", direct: true } }],
            [{ type: "tool_use", id: "vi_big", name: "view_image", input: { path: "/workspace/big.png", direct: true, detail: "high" } }],
            [{ type: "tool_use", id: "vi_svg", name: "view_image", input: { path: "/workspace/logo.svg", direct: true } }],
            [{ type: "tool_use", id: "vi_helper", name: "view_image", input: { path: "/workspace/small.png", question: "what color is it?" } }],
            [{ type: "tool_use", id: "tb_8", name: "share_file", input: { file_name: "test.xlsx", sandbox_path: "/work/test.xlsx", description: "Excel test" } }],
            [{ type: "tool_use", id: "tb_7", name: "share_file", input: { file_name: "spam_review.csv", content: "#,Sender,Verdict\n1,Docker,Not spam\n2,\"Shop, Inc\",Spam\n", description: "Inbox spam review" } }],
          ];
          if (step < steps.length) return sse(res, message(steps[step], "tool_use"));
          return sse(res, message([{ type: "text", text: `**Toolbox done.** ${results.map((r) => textOf(r).replace(/\s+/g, " ").slice(0, 160)).join(" || ")}` }], "end_turn"));
        }
        if (firstText.includes("sandbox")) {
          const SCRIPT = "document.getElementById('email').value = 'sandbox@example.com';\ndocument.getElementById('submit').click();\nreturn document.getElementById('status').textContent;";
          if (step === 0) return sse(res, message([{ type: "text", text: "I'll write the script in the sandbox." }, { type: "tool_use", id: "sb_1", name: "sandbox_write_file", input: { path: "/work/fill.js", content: SCRIPT } }], "tool_use"));
          if (step === 1) return sse(res, message([{ type: "tool_use", id: "sb_2", name: "sandbox_exec", input: { command: "wc -c < /work/fill.js" } }], "tool_use"));
          if (step === 2) return sse(res, message([{ type: "tool_use", id: "sb_3", name: "javascript_tool", input: { sandbox_path: "/work/fill.js" } }], "tool_use"));
          if (step === 3) return sse(res, message([{ type: "tool_use", id: "sb_4", name: "sandbox_expose_port", input: { port: 3000 } }], "tool_use"));
          const out = results.map((r) => textOf(r)).join(" || ");
          return sse(res, message([{ type: "text", text: `**Sandbox done.** ${out}` }], "end_turn"));
        }
        if (step === 0) return sse(res, message([{ type: "text", text: "I'll take a look at the page first." }, { type: "tool_use", id: "tu_1", name: "computer", input: { action: "screenshot" } }], "tool_use"));
        if (step === 1) return sse(res, message([{ type: "tool_use", id: "tu_2", name: "read_page", input: { filter: "interactive" } }], "tool_use"));
        if (step === 2) {
          const tree = textOf(results[1]);
          const submit = tree.match(/button "Submit order" \[(ref_\d+)\]/)?.[1] ?? "ref_missing";
          const email = tree.match(/textbox "Email" \[(ref_\d+)\]/)?.[1] ?? "ref_missing";
          return sse(res, message([
            { type: "text", text: `Found the form. Filling the email (${email}) and submitting (${submit}).` },
            { type: "tool_use", id: "tu_3", name: "form_input", input: { ref: email, value: "test@example.com" } },
            { type: "tool_use", id: "tu_4", name: "computer", input: { action: "left_click", ref: submit } },
          ], "tool_use"));
        }
        if (step === 4) return sse(res, message([{ type: "tool_use", id: "tu_5", name: "get_page_text", input: {} }], "tool_use"));
        const pageText = textOf(results[results.length - 1]);
        return sse(res, message([{ type: "text", text: `**Done.** The page now says: ${pageText.includes("Order placed for test@example.com") ? "Order placed for test@example.com" : "(status not found)"}` }], "end_turn"));
      }
      res.writeHead(404);
      res.end();
    });
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({ server, requests })));
}
