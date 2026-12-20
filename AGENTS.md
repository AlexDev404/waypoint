# AGENTS.md

Guide for coding agents (and people) working on **Waypoint**, a Chrome MV3 extension: a
browser agent in the side panel that drives the user's tabs with Claude through the user's own
Anthropic API key or an Anthropic-compatible server, with optional Docker cloud sandboxes.
User-facing docs are in `README.md`; this file is about working on the code.

## Ground rules

- **Never read, print, copy or commit `dist.pem`.** It is the extension's private signing key
  (gitignored via `*.pem`). The build derives the *public* key from it; only that goes in the
  manifest. The repo is public.
- **Never commit `src/prompts/prompts.json`** (gitignored). It is generated from the owner's
  private prompts file by `npm run prompts -- <file.md>`. Don't paste its contents anywhere.
- No real credentials in code, tests or logs: API keys, Docker tokens and server URLs live
  only in the user's `chrome.storage`. Tests use fakes (`dckr_pat_test`, mock servers).
- Model IDs are used **exactly** as the server lists them. Don't map, rename or validate them.
- UI is **shadcn/ui only** (style `base-nova`, Base UI primitives). Add components with
  `npx shadcn@latest add <name>`; don't hand-roll widgets that shadcn has.
- Commits are GPG-signed by the owner's setup; don't bypass signing or hooks.

## Commands

```bash
npm install
npm run prompts -- path/to/prompts.md   # required once: writes src/prompts/prompts.json
npm run build                            # tsc -b, pages + service worker, then content script → dist/
npm run dev                              # rebuild on change (reload the extension after)
npm run typecheck                        # tsc -b only
npm run test:e2e                         # headless Chrome end-to-end suite (build first)
npm run icons                            # redraw public/icons/*.png
```

Load `dist/` at `chrome://extensions` (Developer mode → Load unpacked).

**Definition of done:** `npm run build` passes and `npm run test:e2e` ends with
`N/N checks passed`. Add e2e checks for new behavior.

## Layout

| Path | What |
|---|---|
| `public/manifest.json` | MV3 manifest. `key` = public key (pins the extension ID; see below). |
| `src/background/` | Service worker. `host.ts` owns chats: runs the agent, stores chats (`chats` index + `chat:<id>`, files as `file:<id>`), talks to panels over a `chrome.runtime` port named `panel`. Tasks survive closing the panel. |
| `src/agent/context.ts` | Request-size helpers: measure the body, prune images, strip thinking, compaction summary call, 413 error type. |
| `src/agent/loop.ts` | Manual streaming tool-use loop on `@anthropic-ai/sdk` (`messages.stream` → `finalMessage()`), adaptive thinking, tab-context `<system-reminder>`s. |
| `src/agent/tools.ts` | All tools: Zod schema (also the JSON Schema sent to the API) + description + `runTool` case. `toolDefinitions()` decides which are sent. |
| `src/agent/system.ts` | System prompt: the user's prompts from `prompts.json`, plus Waypoint's own blocks (`CAPABILITIES_PROMPT`, `SIZE_PROMPT`, `SANDBOX_PROMPT`, `PYTHON_SETUP`). Stable blocks are prompt-cached; don't put timestamps in them. |
| `src/browser/cdp.ts` | Chrome DevTools Protocol via `chrome.debugger`: screenshots, real input, `evaluate`, dialogs, console capture. |
| `src/browser/page.ts` | Bridge to the content script (`callPage`), pointer/overlay, `TabSession` (the chat's tab group). |
| `src/content/content.ts` | Injected into pages: accessibility tree with `ref_N` ids, find, page text, form input, file inputs, overlay (vignette, pointer, Stop pill). Built separately as one IIFE. |
| `src/sandbox/` | Docker Sandboxes via the official `@docker/sandboxes` SDK. `docker.ts` (client, create with kit/fallback, file writes, errors), `session.ts` (per-chat or shared sandbox, timeout options). |
| `src/sidepanel/` | Panel UI (thin client of the host): `App.tsx` (composer, attachments, Up-arrow recall, scrolling, edit/regenerate), `parts.tsx` (messages, copy buttons, code blocks, action log + labels, notices with actions, file cards), `model-picker.tsx`, `use-chat.ts`. |
| `src/options/` | Settings page. |
| `src/shared/chat.ts` | Chat types and the panel ↔ host message protocol (`PanelToBg`, `BgToPanel`). |
| `src/lib/` | `settings.ts` (defaults + storage), `anthropic.ts` (client, model list), `xlsx-preview.ts`, `use-settings.ts` (React hook, panel/options only). |
| `scripts/` | `import-prompts.mjs`, `make-icons.mjs`, `manifest-key.mjs` (build plugin). |
| `tests/e2e/` | `run-e2e.mjs` (the suite), `mock-server.mjs` (mock Anthropic API + Docker Sandboxes API), `cdp.mjs` (Chrome over a pipe), `page.html` (test page). |

## Things that will bite you

- **Service worker must not import React or DOM-only code.** Keep hooks in `use-settings.ts`,
  not `settings.ts`. Check `dist/service-worker.js` stays small after changes.
- **Content script** is built by `vite.content.config.ts` as a single classic script; it can't
  use imports at runtime. Its functions are called by name through `callPage` (keep the
  `PageApi` type in `page.ts` in sync).
- **shadcn base-nova uses Base UI:** use the `render` prop, not `asChild`; `Select` takes an
  `items` prop for labels; `cn` comes from the `cn` package. `ScrollArea` here has
  `viewportClassName` and `horizontal` props (added for previews).
- **Custom API servers:** the SDK sends the key as `Authorization: Bearer`, so `anthropic.ts`
  also sends `x-api-key` for custom base URLs; a dynamic `declarativeNetRequest` rule rewrites
  `Origin` to the server's origin. Don't use features proxies reject (e.g. eager input
  streaming); server `web_search` is Auto (off for custom servers).
- **Docker Sandboxes SDK in the browser:** its package `imports` map picks a browser build, so
  it runs in the service worker. Its streaming file upload isn't available there:
  write files with `writeSandboxFile` (base64 through exec), never `sbx.files.write`. Fetching
  a kit by reference (`sbx/shell:3`) needs a token with repository read scope; otherwise
  `createSandbox` falls back to the SDK's bundled shell kit. The SDK's PAT login only accepts
  Docker's real endpoints; the custom API base (tests) uses a `tokenProvider`.
- **Uploads:** the panel stages files in storage (`upload:<id>`, base64) and sends their ids;
  `host.ts` uploads them to `UPLOAD_DIR` (`/workspace/user_uploads`) before the run and
  appends a `<user_uploads>` block to the user's turn (`userContent`). `uploadSandboxFile`
  PUTs raw bytes to `<endpoint>/v1/files/content` with a `createEndpointCredential` token
  (permission `sandboxesFilesWrite`), falling back to exec. Regenerate relists uploaded files
  without re-uploading. Sandbox file tools expand a leading `~/` (`resolvePath`); persistent agent
  files belong under `/workspace`.
- **Request size:** `src/agent/context.ts`. Before each request the loop prunes to the 3 most
  recent images, measures the body, and compacts (separate summary call, `COMPACT_SYSTEM`,
  adapted from the compact-summary skill) at 80% of `contextLimitMB`. A 413 becomes
  `PayloadTooLargeError`; the host shows `RECOVER_ACTIONS` and resumes with `startRun(..., { resume: true })`.
  After edits to history, a 400 is retried once without thinking blocks. Tab URLs go through
  `displayUrl` (no `data:` payloads). User items carry `h` (their index in the API history) for
  edit/regenerate; compaction clears it.
- **Vision helper:** with `imageViewing: "helper"`, `view_image` sends the image to a separate
  request (`describeImage` in `host.ts`) and returns text; `direct: true` bypasses it. The agent
  is told it got a description, deliberately.
- **Python in the sandbox:** the first command of a session that uses `python`/`pip` runs
  `PYTHON_SETUP` (venv at `/opt/venv`) first, once. It must never block or fail the agent's command; on failure it
  reports the full output and isn't retried that session.
- **Chat scrolling:** the panel follows new content only while the user is at the bottom.
  The viewport is found with `bottom.closest('[data-slot="scroll-area-viewport"]')` and tracked
  by a document-level capture `scroll` listener (React `onScroll` on the shadcn `ScrollArea`
  doesn't reach the viewport). Sending a message or switching chats jumps to the bottom;
  otherwise show "Jump to latest". Smooth scrolling only when the page is visible.
- **Message history (Up arrow)** is stored as `inputHistory` in `chrome.storage.local`, capped at
  `inputHistorySize` (default 50). Edit drops items from the edited message on
  (`dropItemsFrom`) and reruns from its `h`.
- **Sandbox timeouts** come from Settings (`sandboxTimeoutMinutes`, `sandboxOnTimeout`,
  `sandboxExtendWhileInUse`, default off). With extending off, `SandboxSession` refreshes
  status before each use and restarts or recreates a timed-out sandbox.
- **Dialogs:** a JS dialog blocks the page; CDP calls can hang. Actions race against
  `dialogs` (`unlessDialog`) and tools tell the agent to use `handle_dialog`.
- **Downloads from the side panel** must use `chrome.downloads.download({ filename })`;
  `<a download>` names are ignored there.
- **Text vs binary files:** decide by extension or exact MIME; never by substring (`openxml`
  contains `xml`).

## Extension ID and `key`

`scripts/manifest-key.mjs` runs after every build (Vite `closeBundle`): if `dist.pem` exists,
it derives the public key and writes it to `dist/manifest.json` as `key`; otherwise the
committed key in `public/manifest.json` is used; the build fails if neither exists. This pins
the extension ID (printed by the build), so the folder path doesn't change it and storage
survives reinstalls. If you rotate `dist.pem`, update `public/manifest.json`'s `key` too.

## Adding a tool (checklist)

1. Zod schema in `schemas` and a description in `descriptions` (`src/agent/tools.ts`). Write
   descriptions for the model: what it does and when to use it.
2. A `case` in `runTool`. Validate tabs with `resolveTab`, call `permit()` before anything that
   changes a page or spends money, return plain text (or image blocks).
3. If it depends on a feature (e.g. the sandbox), filter it in `toolDefinitions()`.
4. Labels in `toolLabels()` (`src/sidepanel/parts.tsx`) for the action log.
5. Mention it in `CAPABILITIES_PROMPT` if the agent should know when to reach for it.
6. A scripted step in `mock-server.mjs` + a check in `run-e2e.mjs`.

## Tests

`npm run test:e2e` launches a throwaway headless Chrome (`--remote-debugging-pipe`,
`Extensions.loadUnpacked`; branded Chrome ignores `--load-extension`), a mock server on port
8791, and drives the real UI. Scenarios are chosen by the user message text in
`mock-server.mjs` ("sandbox", "toolbox", default order task). A global watchdog fails the run
if a phase hangs; `PHASE`/`STEP` lines in `tests/e2e/last-run.log` show where. Screenshots and
request logs go to `tests/e2e/out/` (gitignored). Headless Chrome cancels extension downloads,
so download tests stub `chrome.downloads.download`.
Headless background tabs render no frames, so scrolling doesn't fire `scroll` events and smooth
scrolls don't move: scroll tests set `scrollTop` and dispatch a synthetic `scroll` event.
The mock tells helper/compaction calls from agent calls by how the system prompt *starts*. Headless Chrome also sometimes never answers
`Page.captureScreenshot` for a background page; `shot()` gives up after 10s and logs a `NOTE`
(screenshots are for review, not checks). Don't "fix" that with `Page.bringToFront`: it changes
the active tab the agent works in. Set `CHROME_PATH` if Chrome isn't found.
Kill stray `node tests/e2e/run-e2e.mjs` processes if port 8791 is busy.
