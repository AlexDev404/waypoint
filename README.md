# Waypoint

A browser agent in Chrome's side panel. It sees and drives your tabs (screenshots, clicks,
typing, navigation, forms, scripts) using Claude through **your own Anthropic API key** or any
**Anthropic-compatible server**. Model IDs are used exactly as your server lists them.

Built with React, Tailwind v4 and shadcn/ui (Base UI); the agent uses the official
`@anthropic-ai/sdk`.

## Setup

```bash
npm install
npm run prompts -- path/to/your-prompts.md   # writes src/prompts/prompts.json (gitignored)
npm run build                                 # output in dist/
```

Then in Chrome: `chrome://extensions` → Developer mode → **Load unpacked** → `dist/`.
Settings opens on first install: add your API key, optionally a base URL, click **Test
connection**, pick a model, **Save**. Open the panel from the toolbar icon or `Ctrl+Shift+Y`.

The build pins the extension ID: if `dist.pem` (the packing key, gitignored, never commit it) is
present, its **public** key is written to the built manifest as `key`; otherwise the key in
`public/manifest.json` is used. The ID stays the same wherever the folder lives.

`npm run dev` rebuilds on change (reload the extension afterwards). `npm run icons` redraws the
icon (a map-paper pin on a moss-to-pine tile) into `public/icons/`.

## Using it

- **Model switcher:** click the model name at the top of the panel. Type to search by name or ID;
  recently used models are pinned, and long server catalogs are capped at 40 rows with a count.
- **Regenerate:** reruns your last message and replaces the reply.
- **Edit** any of your messages (pencil under it): sending the edit reruns the chat from there.
- **Copy** your messages, the agent's replies, and code blocks (copy button on each).
- **Up / Down arrow** in an empty message box brings back what you sent (last 50 by default;
  Settings → Message history).
- **Chat size:** servers reject requests over a size limit (about 3 MB; HTTP 413). Waypoint keeps
  only the 3 most recent images, shortens `data:` URLs in the tab list, scales images the agent
  views, and compacts the chat into a summary at 80% of the limit (Settings → Request size
  limit). The agent can also compact on its own. If a 413 still happens, the chat offers: remove
  images and retry, compact and retry, a new chat from a summary, or a new chat.
- **Image viewing:** by default a vision helper (a separate model call) looks at sandbox images
  and the agent gets a detailed description, so images don't fill the chat; the agent can still
  view an image directly when it must (Settings → Viewing sandbox images).
- **Files:** when you ask for a spreadsheet, export or document, the agent shares a file in the
  chat with a preview (CSV and `.xlsx` as tables, text, images), **Download** (keeps the file
  name) and **Open**. Files are stored with the chat and deleted with it.
- **Uploads:** attach any files with the paperclip, drag and drop, or paste (needs Docker
  sandboxes). They're uploaded to `/workspace/user_uploads/` in the chat's sandbox before
  the agent starts (same names get ` (1)`, ` (2)`…), and the agent's message lists their paths.
- **Tasks keep running** when you close the panel; chats are saved (last 50).

### Prompts file

`npm run prompts` reads a Markdown file with `## **section**` headings and ```` ```text ````
blocks. Used sections: `chrome_ext_system_prompt` (required; `{{currentDateTime}}` and
`{{modelName}}` are filled in), `chrome_ext_multiple_tabs_system_prompt` (required),
`chrome_ext_explicit_permissions_prompt` and `chrome_ext_tool_usage_prompt` (optional, toggled
in Settings), `chrome_ext_custom_tool_prompts` (`update_plan` and `TodoWrite` descriptions) and
`crochet_chips` (suggestion chips per site). The generated JSON is gitignored.

## Docker sandboxes (optional)

Give the agent an isolated cloud Linux machine for writing, testing and running code, via
[Docker Sandboxes](https://docs.docker.com/ai/sandboxes-api/get-started/) (billed to your Docker
Agentic Platform subscription). In Settings → **Docker sandboxes**: enable it, enter your Docker
ID and a personal access token with **Allow Cloud Sandboxes access**, and click **Test access**.

- **Kit** defaults to `sbx/shell:3` (the shell kit); clear it to use a plain image instead.
  Fetching a kit by reference needs a token with **Read-only** (or higher) repository access as
  well; without it, Waypoint falls back to the shell kit bundled in the SDK.
- **Size** defaults to Micro (1 CPU, 2 GB).
- **Timeout** (default 30 minutes; 10 min to 6 h) and **when it times out** (stop, keeping files,
  or delete). Off by default, **Extend while in use** resets the timeout on each use; otherwise
  a sandbox times out on schedule and restarts automatically the next time the agent needs it.
- **Sandbox per**: each chat gets its own sandbox (deleted with the chat, or after each task),
  or one shared sandbox for all chats (delete it from Settings).
- The agent asks before starting a sandbox unless you choose "Act without asking".
- **Python:** the agent is told it has root in the sandbox and gets a setup script that installs
  Python with numpy, pandas, scipy, matplotlib, seaborn, openpyxl, xlsxwriter, requests,
  beautifulsoup4, lxml and tabulate into `/opt/venv` (installing `python3-venv` if missing). It
  does nothing once set up. If the agent's first `python`/`pip` command comes before setup,
  Waypoint runs the script first; a failed setup is reported but never blocks the command.

Tools it gets: `sandbox_exec`, `sandbox_write_file`, `sandbox_read_file`, `view_image` (look at an image file by its exact path; large images are scaled, other formats converted), `sandbox_expose_port`,
plus `sandbox_path` (run a sandbox script on a page), `save_to_sandbox_path` (send page data into
the sandbox), and `upload_file` / `share_file` from sandbox files (e.g. an `.xlsx` or chart built
there). Uses the official `@docker/sandboxes` SDK,
whose browser/worker build runs in the extension's service worker.

## How it works

| Piece | Where | What |
|---|---|---|
| Chat host | `src/background/host.ts` | Runs the agent and stores chats in the **service worker**, so tasks keep going when the panel closes and chats survive restarts (last 50 kept). Panels connect over a port and only display state. |
| Agent loop | `src/agent/loop.ts` | Manual streaming tool-use loop: streams text/thinking, runs tools, returns all results in one message, adds `<system-reminder>` tab context when tabs change, handles refusal / max_tokens / cancel. |
| Tools | `src/agent/tools.ts` | Browser: `computer`, `navigate`, `read_page`, `find`, `get_page_text`, `form_input`, `upload_file`, `handle_dialog`, `javascript_tool`, `read_console_messages`. Tabs: `tabs_context`, `tabs_create`, `tabs_close`. Web: `web_fetch`, server-side `web_search` (Auto/On/Off). Files: `share_file`. Planning: `update_plan`, `TodoWrite`. Sandbox tools when enabled. Inputs are Zod schemas (also the JSON Schema sent to the API) and are validated before running. |
| Browser engine | `src/browser/cdp.ts` | Chrome DevTools Protocol via `chrome.debugger`: screenshots (scaled so coordinates map back exactly), real mouse/keyboard/scroll input, JavaScript unaffected by page CSP. |
| Page side | `src/content/content.ts` | Accessibility tree with stable `ref_N` IDs, element search, page text, form filling, and the working overlay (vignette, animated pointer with click ripple, Stop pill), hidden during screenshots. |
| UI | `src/sidepanel`, `src/options` | Chat with a "Used Waypoint (N actions)" log, activity spinner, searchable model switcher, Regenerate, file cards, permission and plan cards, todo list, chat history, settings. |

**Permissions.** "Ask before acting" lets reading tools run freely and asks per site before
clicking, typing, navigating to a new site, filling forms, running scripts or opening tabs
(Allow once / Allow on this site / Deny). Approving a plan pre-approves its sites. "Act without
asking" skips the prompts. Tools can only touch tabs in the chat's tab group.

**Custom servers.** For a custom base URL Waypoint also sends `x-api-key` (SDK 1.x sends
`Authorization: Bearer`) and rewrites the `Origin` header to the server's own origin via a
`declarativeNetRequest` rule, since some servers reject `chrome-extension://` origins. A custom
server receives your key and everything the agent sends, including page contents.

## Testing

```bash
npm run build && npm run test:e2e
```

Loads `dist/` into a throwaway headless Chrome profile and drives the real UI against a local
mock of the Messages API: settings and connection test, Origin rule, a full scripted task
(screenshot → read page → fill + click by ref → read text), closing and reopening the panel
mid-task, permission approval, persistence, the overlay, the exact request contents (system
prompt, tools, images, headers), a Docker sandbox task against a mock of the Sandboxes API
(kit and fallback, scoped credentials, script run on the page, port, cleanup), the general tools
(web_fetch, dialogs, uploads, console), file sharing (CSV and `.xlsx` previews, download name),
the model switcher with a 122-model catalog, and Regenerate. No real API calls. Set `CHROME_PATH` if Chrome isn't
in a standard location.

## Limits

- Chrome doesn't let extensions control `chrome://` pages or the Chrome Web Store.
- While the agent uses a tab, Chrome shows its "started debugging this browser" bar; it goes
  away when the task ends.
- A task cut off by a browser restart is marked *interrupted*; send a message to continue.
