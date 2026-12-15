// Turns a prompts Markdown file into src/prompts/prompts.json.
//
//   npm run prompts -- path/to/prompts.md
//
// The Markdown uses "## **section_name**" headings with ```text fenced blocks.
// Text is copied verbatim; only the structure is reshaped. The output file is
// gitignored so private prompt text never lands in the repository.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(here, "../src/prompts/prompts.json");
const src = process.argv[2] ?? process.env.HELMSMAN_PROMPTS;
if (!src) {
  console.error("usage: npm run prompts -- <prompts.md>   (or set HELMSMAN_PROMPTS)");
  process.exit(1);
}
const md = fs.readFileSync(src, "utf8").replace(/\r\n/g, "\n");

// Split on headings of one level, ignoring headings inside ``` code blocks.
function sections(text, level) {
  const fences = [...text.matchAll(/```[\s\S]*?```/g)].map((m) => [m.index, m.index + m[0].length]);
  const re = new RegExp(`^${"#".repeat(level)} (.+)$`, "gm");
  const hits = [...text.matchAll(re)].filter((m) => !fences.some(([a, b]) => m.index >= a && m.index < b));
  return hits.map((m, i) => {
    const end = i + 1 < hits.length ? hits[i + 1].index : text.length;
    return { title: m[1].replace(/\*/g, "").trim(), body: text.slice(m.index + m[0].length, end) };
  });
}
const fence = (body) => body.match(/```text\n([\s\S]*?)\n```/)?.[1] ?? null;

const top = Object.fromEntries(sections(md, 2).map((s) => [s.title, s.body]));
const need = (name) => {
  if (!(name in top)) throw new Error(`section "${name}" not found in ${src}`);
  return top[name];
};

// Tool prompt blocks: "Tool description: ...\n\nInput property descriptions:\n- key: desc"
function toolPrompt(text) {
  const desc = text.match(/Tool description:\s*([\s\S]*?)(?:\n\s*Input property descriptions:|$)/)?.[1]?.trim() ?? text.trim();
  const props = {};
  const block = text.match(/Input property descriptions:\n([\s\S]*)$/)?.[1] ?? "";
  for (const line of block.split("\n")) {
    const m = line.match(/^- ([\w[\].]+): (.*)$/);
    if (m) props[m[1]] = m[2];
  }
  return { description: desc, properties: props };
}

const tools = {};
for (const { title, body } of sections(need("chrome_ext_custom_tool_prompts"), 3)) {
  const t = fence(body);
  if (t) tools[title] = toolPrompt(t);
}

const chips = {};
const chipKey = Object.keys(top).find((k) => k.startsWith("crochet_chips"));
if (chipKey) {
  for (const { title, body } of sections(top[chipKey], 3)) {
    const [domainsPart, app = ""] = title.split(" — ");
    const prompts = [...body.matchAll(/\*\*(.+?)\*\*\n```text\n([\s\S]*?)\n```/g)].map((m) => ({
      title: m[1].trim(),
      prompt: m[2],
    }));
    for (const d of domainsPart.split("/").map((s) => s.trim())) chips[d] = { app: app.trim() || d, prompts };
  }
}

const prompts = {
  source: path.basename(src),
  systemPrompt: fence(need("chrome_ext_system_prompt")),
  multipleTabsPrompt: fence(need("chrome_ext_multiple_tabs_system_prompt")),
  explicitPermissionsPrompt: top.chrome_ext_explicit_permissions_prompt ? fence(top.chrome_ext_explicit_permissions_prompt) : null,
  toolUsagePrompt: top.chrome_ext_tool_usage_prompt ? fence(top.chrome_ext_tool_usage_prompt) : null,
  tools,
  chips,
};

if (!prompts.systemPrompt || !prompts.multipleTabsPrompt) throw new Error("system or multiple-tabs prompt missing");
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(prompts, null, 2));
console.log(
  `wrote ${path.relative(process.cwd(), out)}: system ${prompts.systemPrompt.length} chars, tools [${Object.keys(tools)}], chips for ${Object.keys(chips).length} domains`,
);
