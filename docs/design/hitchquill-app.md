# HitchQuill, the app

HitchQuill Code is an editor with HitchQuill inside it. HitchQuill (no "Code")
is a separate desktop app, built from scratch, for working with agents: the
screens of the app shell (Headquarters, Workspace, Orchestrations, Scheduled,
Library) in a window of its own, with no editor. It talks to the same agent
daemon, so a chat started in one shows in the other.

Decided 2026-12-20: from scratch, not a second window type of the editor.
That means it brings its own updater, signing, secret storage, sign-in and
smoke tests (see "Costs" below), and its own chat view.

## Shape

- **`apps/hitchquill-app`**, an Electron app (the same runtime as the editor,
  so the signing and notarization scripts carry over).
- **Main process** (Node): finds or starts the daemon for a folder through
  `@hitchquill/client` (registry, socket transport, `HitchQuillClient`), the
  same way `hqai` does. It owns credentials and never hands them to the page.
- **Preload**: a small typed bridge, `window.hq`: `request(method, params)`
  for an allow-list of daemon calls, `prompt(...)` returning a run id, and
  `on(event, listener)` for run events, approvals and connection changes.
  Context isolation on, no Node in the page.
- **Page**: plain ES modules, no framework, the HitchQuill design tokens
  (Hanken Grotesk; coral `#FF643E`; background `#151618`, panel `#1B1C1F`,
  text `#F5F3F0`) and the shell's layout: top bar with the screens, search,
  notifications and profile menu (real dropdowns, never picker lists).
- **Folders**: one app for every repository, as the shell's Workspace atlas
  does: each city is a folder with its own daemon; "No project" chats live in
  the home folder.

## Phases

Each phase is one PR, tests passing and the full lint clean.

1. **Skeleton** — the window, the top bar, the connection to the home
   folder's daemon, the Workspace chat list from `session/list`, a chat that
   shows its transcript, sends a message and streams the reply, Stop. A dev
   script runs it from source.
2. **Chat parity** — tool and step rows, approvals and questions answered in
   place, attachments, model and effort pickers, permission modes, plan
   cards, steering and queueing, forks and side chats.
3. **Screens** — Headquarters and its city map, Orchestrations (list, map,
   tell box, retry, stop), Scheduled, Library (agents, skills, memory,
   connectors, usage), notifications.
4. **Sign-in and secrets** — the work account sign-in (Azure AD for the private
   build) and Databricks, through the system browser with PKCE; secrets in
   the Keychain through Electron's `safeStorage`; connector (MCP) sign-in.
5. **Shipping** — packaging, code signing and notarization, the signed update
   channel next to HitchQuill Code's, the release workflow, and the private
   overlay's config.
6. **Smoke test** — a packaged-app test like the editor's: launch, sign-in
   gate, a chat round trip with the fake model, a daemon restart, each
   screen.

## Costs

What the editor gives HitchQuill Code for free and this app builds itself:
the updater, signing and notarization, secret storage, OAuth sign-in and MCP
sign-in, the chat panel, crash recovery, and the smoke test. Files, git and
the terminal are not in this app; "Open in HitchQuill Code" hands a chat's
folder to the editor.

## Public repo

Neutral demo content only. A company's server, sign-in and model settings stay in
the private overlay's config, as for HitchQuill Code.

## How a screen is built

- **Page** (`page/src/screens/<screen>/`): plain ES modules and CSS, bundled
  by esbuild (`scripts/build.mjs`). A screen exports
  `{ mount(root, context, arg) => cleanup, update?(arg) }`. `context`
  (`page/src/context.js`) has `request(kind, fields)`, `on(topic, listener)`,
  `navigate(route, arg)`, `setAttention(count)`, the shell's own `menu`,
  `prompt` and `form` (real dropdowns and dialogs, never picker lists) and
  `toast`.
- **Shared, not copied**: editor-free modules of HitchQuill Code are imported
  as they are: `@media/<file>` (its page helpers and city art, such as
  `@media/chat-ui.mjs`, `@media/headquarters/art.js`), `@shell/<file>` (its
  editor-free logic in `extension/src`, such as `@shell/headquartersLogic`)
  and `@menus` (the shell's menus). Its stylesheets can be imported the same
  way (`import "@media/chat.css"`), since the app defines the same theme
  variables.
- **Host** (`src/host/<screen>.ts`): one `handler(check, run)` per request,
  named `<screen>.<what>`. `check` takes each field through `host/check.ts`
  and throws on anything wrong; `run` talks to the daemon through
  `context.client(folder)`. Events reach the page as `context.send(topic,
  payload)`.
- **Preview** (`scripts/preview/<screen>.js`): answers the same requests with
  made-up data, so the screen can be clicked through in a browser:
  `node scripts/preview.mjs --port <port>`. To drive it from a script,
  `electron scripts/preview-window.cjs http://127.0.0.1:<port>/
  --remote-debugging-port=<port>` and `node scripts/drive.mjs <port> eval|shot|click|type|key`.
