// Minimal Anthropic-compatible mock: GET /v1/models and streaming POST /v1/messages.
// Plays a scripted agent session and records every request for inspection.
import http from "node:http";
import fs from "node:fs";

export function startMock(port, logFile) {
  const requests = [];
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
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const entry = { method: req.method, url: req.url, origin: req.headers.origin ?? null, apiKey: req.headers["x-api-key"] ?? null, headers: req.headers, body: body ? JSON.parse(body) : null };
      requests.push(entry);
      fs.writeFileSync(logFile, JSON.stringify(requests, null, 2));
      if (req.url === "/page.html") {
        res.writeHead(200, { "content-type": "text/html" });
        return res.end(fs.readFileSync(new URL("./page.html", import.meta.url)));
      }
      if (req.url.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" });
        return res.end(JSON.stringify({ data: [{ id: "mock-model", display_name: "Mock Model", type: "model", created_at: "2026-01-01T00:00:00Z" }, { id: "claude-sonnet-5.5", display_name: "Sonnet 5.5 (dotted id)", type: "model", created_at: "2026-01-01T00:00:00Z" }], has_more: false, first_id: "mock-model", last_id: "claude-sonnet-5.5" }));
      }
      if (req.url.startsWith("/v1/messages")) {
        const msgs = entry.body.messages;
        const results = msgs.filter((m) => m.role === "user" && Array.isArray(m.content)).flatMap((m) => m.content.filter((b) => b.type === "tool_result"));
        const step = results.length;
        const textOf = (r) => (typeof r.content === "string" ? r.content : (r.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join(""));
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
