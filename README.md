# Helmsman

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

`npm run dev` rebuilds on change (reload the extension afterwards).

### Prompts file

`npm run prompts` reads a Markdown file with `## **section**` headings and ```` ```text ````
blocks. Used sections: `chrome_ext_system_prompt` (required; `{{currentDateTime}}` and
`{{modelName}}` are filled in), `chrome_ext_multiple_tabs_system_prompt` (required),
`chrome_ext_explicit_permissions_prompt` and `chrome_ext_tool_usage_prompt` (optional, toggled
in Settings), `chrome_ext_custom_tool_prompts` (`update_plan` and `TodoWrite` descriptions) and
`crochet_chips` (suggestion chips per site). The generated JSON is gitignored.

## How it works

| Piece | Where | What |
|---|---|---|
| Chat host | `src/background/host.ts` | Runs the agent and stores chats in the **service worker**, so tasks keep going when the panel closes and chats survive restarts (last 50 kept). Panels connect over a port and only display state. |
| Agent loop | `src/agent/loop.ts` | Manual streaming tool-use loop: streams text/thinking, runs tools, returns all results in one message, adds `<system-reminder>` tab context when tabs change, handles refusal / max_tokens / cancel. |
| Tools | `src/agent/tools.ts` | `computer`, `navigate`, `read_page`, `find`, `get_page_text`, `form_input`, `tabs_context`, `tabs_create`, `javascript_tool`, `update_plan`, `TodoWrite`. Inputs are Zod schemas (also the JSON Schema sent to the API) and are validated before running. |
| Browser engine | `src/browser/cdp.ts` | Chrome DevTools Protocol via `chrome.debugger`: screenshots (scaled so coordinates map back exactly), real mouse/keyboard/scroll input, JavaScript unaffected by page CSP. |
| Page side | `src/content/content.ts` | Accessibility tree with stable `ref_N` IDs, element search, page text, form filling, and the working overlay (vignette, animated pointer with click ripple, Stop pill), hidden during screenshots. |
| UI | `src/sidepanel`, `src/options` | Chat with a "Used Helmsman (N actions)" log, activity spinner, permission and plan cards, todo list, chat history, settings. |

**Permissions.** "Ask before acting" lets reading tools run freely and asks per site before
clicking, typing, navigating to a new site, filling forms, running scripts or opening tabs
(Allow once / Allow on this site / Deny). Approving a plan pre-approves its sites. "Act without
asking" skips the prompts. Tools can only touch tabs in the chat's tab group.

**Custom servers.** For a custom base URL Helmsman also sends `x-api-key` (SDK 1.x sends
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
mid-task, permission approval, persistence, the overlay, and the exact request contents
(system prompt, tools, images, headers). No real API calls. Set `CHROME_PATH` if Chrome isn't
in a standard location.

## Limits

- Chrome doesn't let extensions control `chrome://` pages or the Chrome Web Store.
- While the agent uses a tab, Chrome shows its "started debugging this browser" bar; it goes
  away when the task ends.
- A task cut off by a browser restart is marked *interrupted*; send a message to continue.
