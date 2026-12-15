import type Anthropic from "@anthropic-ai/sdk";
import prompts from "@/prompts/prompts.json";
import type { Settings } from "@/lib/settings";

const P = prompts as {
  systemPrompt: string;
  multipleTabsPrompt: string;
  explicitPermissionsPrompt: string | null;
  toolUsagePrompt: string | null;
};

export function isMac(): boolean {
  const ua = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ?? navigator.platform;
  return /mac/i.test(ua);
}

/** Readable name for {{modelName}}: "claude-opus-5-5" -> "Opus 5.5"; other IDs as-is. */
export function modelDisplayName(id: string): string {
  const m = id.match(/^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d+))?/i);
  if (!m) return id;
  const family = m[1][0].toUpperCase() + m[1].slice(1).toLowerCase();
  return `${family} ${m[2]}${m[3] ? `.${m[3]}` : ""}`;
}

function fill(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (all, k: string) => vars[k] ?? all);
}

const CAPABILITIES_PROMPT = (o: { sandbox: boolean; webSearch: boolean }) => `<waypoint_capabilities>
Your tools cover most of what a person can do in a browser, so work out how to do a task before deciding it can't be done:
- Pages: read_page / find / get_page_text to understand them; computer for real mouse, keyboard, scrolling and screenshots; form_input for fields; upload_file to attach files; handle_dialog for alert/confirm/prompt dialogs.
- Scripts: javascript_tool runs any JavaScript in the page (not blocked by the page's CSP) and returns its result; use it for data extraction, bulk edits, and controls that are awkward to click. read_console_messages shows the page's console output and errors for debugging.

Prefer a script whenever clicking through a task would take a long time. Before starting, estimate the number of clicks, scrolls and screenshots it would take; if it's more than about 15, or the work repeats the same steps over many items, write a browser script instead. Typical cases: reading or exporting many rows, list items or messages; going through paginated results or a long feed; filling or checking many fields; selecting, labeling, archiving or deleting many items; comparing data across many entries. How to do it well:
1. Look first. Use read_page, find or a small probing script to learn the page's structure and pick reliable selectors (ids, names, aria labels, data attributes rather than generated class names).
2. Test on one or two items, check the result (a screenshot or a read-back), then run the full batch.
3. Make the script report what it did: return counts, a sample of the results and any items it skipped or failed on.
4. For big jobs, work in batches and return progress, and raise timeout_seconds when a batch needs longer than 30 seconds. Add short waits (await new Promise(r => setTimeout(r, 300))) where the page needs time to update between steps.
5. Prefer reading data over driving the UI: a script can fetch() same-site pages or the site's own JSON endpoints with the user's session and parse them, instead of opening each page. A script stops when the tab navigates, so for multi-page work either fetch pages from the script or run one script per page.
6. Scripts act with the user's session, so the same care applies as for clicks: ask before bulk changes that are hard to undo (deleting, sending, purchasing) unless the user already asked for exactly that.
Use clicks and screenshots for short tasks, one-off actions, and pages where a script can't find stable elements.
- Web: web_fetch reads any URL as text without opening a tab${o.webSearch ? "; web_search searches the web" : ""}. Use them for research and documentation instead of browsing when you don't need to interact with the page.
- Tabs: tabs_context, tabs_create, navigate and tabs_close; work across several tabs at once when it helps.
- Files: share_file puts a file in the chat that the user can preview, download or open (CSV spreadsheets, HTML reports, Markdown, JSON, images${o.sandbox ? "; build .xlsx, .pdf or charts in the sandbox and share them by sandbox_path" : ""}). When the user asks for a spreadsheet, export, document or artifact, make the file and share it; don't paste the data into the reply instead.${o.sandbox ? `
- Code: you have a Docker cloud sandbox (an isolated Linux machine). See docker_sandbox below.` : ""}
If something genuinely isn't possible with these tools, say exactly what is missing and offer the closest alternative.
</waypoint_capabilities>`;

/** Idempotent: sets up /opt/venv with common data tools. Shown to the agent to run with sandbox_exec. */
export const PYTHON_SETUP = `set -e
VENV=/opt/venv
if [ -x "$VENV/bin/python" ] && [ -f "$VENV/.ready" ]; then echo "Python ready: $("$VENV/bin/python" --version)"; exit 0; fi
SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  if command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then SUDO="sudo -n"; else echo "Note: running as $(id -un) without root or passwordless sudo" >&2; fi
fi
# python3 plus venv/ensurepip (Debian and Ubuntu ship venv separately as python3-venv).
if ! command -v python3 >/dev/null 2>&1 || ! python3 -c "import venv, ensurepip" >/dev/null 2>&1; then
  if command -v apt-get >/dev/null 2>&1; then
    $SUDO apt-get update -qq >/dev/null && DEBIAN_FRONTEND=noninteractive $SUDO apt-get install -y -qq python3 python3-venv python3-pip >/dev/null || echo "apt-get install failed" >&2
  elif command -v apk >/dev/null 2>&1; then
    $SUDO apk add --no-cache python3 py3-pip >/dev/null || echo "apk add failed" >&2
  elif command -v dnf >/dev/null 2>&1; then
    $SUDO dnf install -y -q python3 python3-pip >/dev/null || echo "dnf install failed" >&2
  fi
fi
command -v python3 >/dev/null 2>&1 || { echo "python3 is not installed and could not be installed" >&2; exit 1; }
$SUDO mkdir -p "$VENV"
$SUDO chown "$(id -u):$(id -g)" "$VENV"
if ! python3 -m venv "$VENV" 2>&1; then
  # No ensurepip: make the venv without pip, then bootstrap pip.
  python3 -m venv --without-pip "$VENV"
  "$VENV/bin/python" -c "import urllib.request; exec(urllib.request.urlopen('https://bootstrap.pypa.io/get-pip.py').read())" -q
fi
"$VENV/bin/python" -m pip install -q --upgrade pip
"$VENV/bin/python" -m pip install -q numpy pandas scipy matplotlib seaborn openpyxl xlsxwriter requests beautifulsoup4 lxml tabulate
touch "$VENV/.ready"
"$VENV/bin/python" -c "import sys, numpy, pandas, matplotlib; print('Python ready:', sys.version.split()[0], '| numpy', numpy.__version__, '| pandas', pandas.__version__)"`;

const SANDBOX_PROMPT = `<docker_sandbox>
You have a Docker cloud sandbox: an isolated Linux machine with a shell and internet access, separate from the user's computer and browser. Treat it as your workspace for code.
- sandbox_exec runs shell commands (install packages, run scripts, tests, data processing); sandbox_write_file / sandbox_read_file manage files; sandbox_expose_port publishes a server so you can open it in a tab.
- Build and test scripts here, then run browser scripts on a page with javascript_tool's sandbox_path. Move large page data into the sandbox with save_to_sandbox_path (on javascript_tool and get_page_text) rather than through the conversation, and attach sandbox files to pages with upload_file.
- To look at an image in the sandbox (an upload, a screenshot, or a chart you made), call view_image with its exact path; you receive the image itself.
- Files the user uploads in the chat are saved to /workspace/user_uploads/ in this sandbox before you see their message. That message then ends with a <user_uploads> block listing each file's path, size and type (and any upload that failed). When it's there, the user is giving you those files to work with: inspect them in the sandbox (file, head, Python and so on) rather than asking the user to paste their contents. Leave the originals in place; write results elsewhere, unless the user asks otherwise.
- You have root access in the sandbox: install system packages (apt-get, apk or dnf), change any file, and run servers as you need. If a command reports missing permissions, retry it with sudo.
- Files and installed tools persist in the sandbox between messages. Keep everything you may need again (scripts, data, exports, generated files, project folders) under /workspace (create it with mkdir -p /workspace if it is missing). Use /tmp only for scratch files you will not need later, since it can be cleared when the sandbox restarts.
- Python: if you haven't run the setup script below earlier in this conversation, run it with sandbox_exec (timeout_seconds 600) before any python or pip command. It does nothing if Python is already set up. (If you forget, Waypoint runs it for you before your first Python command.) Then run Python as /opt/venv/bin/python and install packages with /opt/venv/bin/pip; don't use the system pip, which refuses installs on recent distributions. Use matplotlib's Agg backend and save charts as PNG files (share them with share_file).
<python_setup_script>
${PYTHON_SETUP}
</python_setup_script>
- Sandbox time is billed to the user's Docker subscription, so don't leave long-running processes going without a reason, and only put the user's private data (passwords, cookies, personal information) in it when the task needs it.
</docker_sandbox>`;

export function buildSystem(settings: Settings, model: string, opts: { sandbox?: boolean; webSearch?: boolean } = {}): Anthropic.TextBlockParam[] {
  const mac = isMac();
  const vars = {
    // Date only: a timestamp would change every request and defeat prompt caching.
    currentDateTime: new Date().toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" }),
    currentDate: new Date().toLocaleDateString("en-US"),
    modelName: modelDisplayName(model),
    platform: mac ? "macOS" : "Windows/Linux",
    platformModifier: mac ? "cmd" : "ctrl",
  };

  const blocks: string[] = [
    fill(P.systemPrompt, vars),
    `Platform-specific information:\n- You are on a ${vars.platform} system\n- Use "${vars.platformModifier}" as the modifier key for keyboard shortcuts (e.g. "${vars.platformModifier}+a" to select all, "${vars.platformModifier}+c" to copy, "${vars.platformModifier}+v" to paste)`,
    P.multipleTabsPrompt,
  ];
  if (settings.includeExplicitPermissionsPrompt && P.explicitPermissionsPrompt) blocks.push(P.explicitPermissionsPrompt);
  if (settings.includeToolUsagePrompt && P.toolUsagePrompt) blocks.push(P.toolUsagePrompt);
  blocks.push(CAPABILITIES_PROMPT({ sandbox: !!opts.sandbox, webSearch: !!opts.webSearch }));
  if (opts.sandbox) blocks.push(SANDBOX_PROMPT);

  const out: Anthropic.TextBlockParam[] = blocks.map((text) => ({ type: "text", text }));
  // Everything above is stable for the day: cache it. Custom instructions follow, uncached.
  out[out.length - 1].cache_control = { type: "ephemeral" };
  if (settings.customInstructions.trim()) out.push({ type: "text", text: `User's custom instructions:\n${settings.customInstructions.trim()}` });
  return out;
}
