# The new HitchQuill app shell

Status: proposed. This is the plan for the redesign: a new app with
Headquarters, Workspace, Orchestrations, Scheduled, Library and Admin as real
screens, not one web page that re-creates the app.

## What we are building

- **Top bar** across the window: the HitchQuill mark, the six screens, search
  (⌘K), theme, notifications and the person's avatar.
- **Status footer**: connection state, the current folder, the Developer view
  switch and Usage.
- **Screens**, each its own surface with its own route, history and state:

| Screen         | What it shows                                                                                      | Built from                                               |
| -------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Headquarters   | Greeting, Needs you (with Approve and Deny), In progress, recent chats and activity, the building | New screen; daemon approvals, runs, sub-agents and chats |
| Workspace      | Chat list by folder, the full chat                                                                  | The existing chat navigator and chat panel, restyled     |
| Orchestrations | Orchestrations and the Grid                                                                         | The existing Grid and orchestration folders              |
| Scheduled      | Scheduled tasks and their runs                                                                      | The existing scheduled tasks page                        |
| Library        | Agents, Skills, Connectors, Canvases, Activity, Usage, History, Sign-ins, Notifications, Feedback   | The existing Library, in a left-nav layout               |
| Admin          | The admin site (admins only)                                                                        | `apps/admin-web`, restyled                               |

Files, git changes and the terminal are the editor's own, opened from a chat
or a screen when someone needs them. Nothing is re-implemented.

## Options considered

### A. A new shell in the editor's own window (chosen)

The window layout in `vendor/code-oss/src/vs/workbench` gets a HitchQuill
layout for the business view: a navigation part in the titlebar area, a slim
status footer, no activity bar, and one editor area whose content is the
current screen. Each screen is an editor input with its own URI, so routes,
back and forward, and restore-on-restart come from the editor's history.

- **Agent daemon**: unchanged. The extension host, daemon connections and
  RPCs stay exactly as they are.
- **Updater and signing**: unchanged. It is the same app bundle and the same
  window.
- **Smoke tests**: the renderer smoke test keeps driving the same window. It
  gains a step per screen and screenshots in light and dark.
- **Reuse**: the real chat panel (tool and approval cards, stop, attachments,
  model and effort pickers, plan and orchestration cards), the Library, the
  Grid and the editor's files, git and terminal, with no copies.
- **Developer view**: the existing switch restores the full editor layout.
  The new shell only applies to the business view. There are no
  per-folder layout overrides.
- **Cost**: the first real fork of the window layout (`layout.ts`, the
  titlebar and a new part). It is a small, contained patch, but upstream
  merges must carry it.

### B. Bring back the upstream Agents window (`src/vs/sessions`)

The editor ships a second window type for agent sessions with a fixed layout,
and HitchQuill has a provider for it. It is still compiled; only the code that
opens it was removed (Tandem, October 2026, because it was unused).

- Its chat is the editor's built-in chat widget fed by the provider, not
  HitchQuill's chat panel. Reaching parity (approvals, plan and orchestration
  cards, canvases, Made for you, attachments) means rebuilding the chat a
  second time.
- It runs its own extension host with an allow-list, so the whole HitchQuill
  extension would run twice per person.
- Two window types to maintain, test and smoke-test.

Rejected: it trades a small layout patch for a second chat implementation.

### C. A standalone app beside the daemon

A separate Electron or web app talking to the daemon.

- Needs its own updater, signing and notarization, secret storage, sign-in
  and MCP sign-in, and smoke tests.
- Loses the editor's files, git and terminal, and the chat panel.

Rejected.

## Data and rules

- **Needs you**: `approval/list`, answered with `approval/decide` from the
  screen itself.
- **In progress**: running chats, sub-agents and cloud tasks from the daemon.
- **Levels**: per person. With a team server they are stored on the server
  (`/v1/me/progress`) so they follow the person between machines; without one,
  in the app's global state. Never per folder.
- **Plain mode**: a setting that hides the building and the levels for people
  who do not want them.
- New chat stays one click away on every screen. Headquarters never stands
  between someone and a chat.
- Public repo: demo content and screenshots use neutral names only.

## Phases

Each phase is its own PR with tests passing, lint clean on every file type,
and screenshots of the packaged app in light and dark.

1. **Design tokens and themes**: one set of colours, type (Hanken Grotesk),
   spacing and radii; HitchQuill Dark and Light editor themes; the chat panel,
   Library and admin site use the tokens.
2. **Shell**: the navigation part, routes, status footer and Developer view
   switch. Screens open the existing surfaces unchanged.
3. **Workspace**: the chat navigator and chat panel restyled to the design,
   with no lost features.
4. **Headquarters**: the new screen, with Approve and Deny, In progress,
   recent chats and activity, the building art, levels per person and plain
   mode.
5. **Orchestrations, Scheduled and Library**: their own screens in the
   left-nav layout.
6. **Admin**: the admin site restyled and shown as a screen for admins.
7. **Search, notifications and polish**: ⌘K across chats, Library and
   commands, the notifications bell, accessibility, reduced motion and
   performance.

## Progress

- **Phase 1, done.** The mock's palette is the default: an Ember accent and a
  Graphite grey join the theme choices (`themeColors.ts`), and both shipped
  themes are regenerated from them, so every other accent and grey still
  works. Light mode uses the deeper ember (#bb3d13) for link text so it stays
  readable on the warm paper; buttons carry dark text in both modes.
- **Phase 2, done.** The editor's title bar draws the top bar when
  `workbench.hitchquill.shell` is on, which only the business view sets (the
  developer view restores the setting). The bar first showed four tabs, as the mock
  does: Headquarters, Workspace, Library and (admins only) Admin. Behind them
  are six routes: Orchestrations lights up Workspace and Scheduled lights up
  Library. A tab runs `hitchquill.shell.navigate`. The extension opens that
  route's surface and reports the route showing through
  `hitchquill.shell.route`, following the tab in front. The status bar
  becomes the 30px footer. In the shell the Library is a main-window tab, not
  a separate window. Screenshots: `node scripts/hitchquill-shell-screenshots.mjs
  "<HitchQuill Code.app>"`.
- **Phase 3, done.** The chat navigator and composer take the shell's look:
  a taller header without the Library and menu buttons (the top bar has
  them), and a rounded prompt box.
- **Phase 4, done.** Headquarters is a screen of its own
  (`src/headquarters.ts`, `media/headquarters/`). It shows decisions waiting
  on you, with Approve and Deny. A decision runs only on an approval the
  daemon still lists. It also shows chats working, recent chats, finished
  work, and the building, which grows a level with finished main chats in
  the person's own history (so levels follow the person, not the folder).
  Plain view hides the building. Motion can be paused and follows reduced
  motion. The page's policy refuses inline styles, so the art's styles are
  moved onto the CSS object model.
- **Phase 5, done.** With the shell on, the Library uses the mock's catalog
  look: an icon section list beside a page with a title and a line about the
  section. The business view now lists Activity and Scheduled, so the
  Scheduled route opens there. Orchestrations opens the Grid's orchestration
  list (`hitchquill.openOrchestrations`).
- **Phase 6, done.** The admin web app takes the same palette, in light and
  dark, following the system setting.
- **Phase 7, done.** ⌘K in the shell lists the screens, New chat, the newest
  chats, the Library's sections, and then the editor's own file and command
  search.
- **Phase 8, done (after comparing with the other prototype).**
  - **Top bar.** It shows all six screens as tabs with icons. Labels fold
    away below 1240px. Search runs the shell's own ⌘K.
  - **Orchestrations and Scheduled pages.** Each is a page of its own: the
    Library's section by itself, with its own title, window and restore
    (`LibraryPanel` with a `page`). The Orchestrations page lists every
    orchestration with its progress. It can start a new one from scratch or
    from a template, and opening one goes to the Board.
  - **Headquarters.** Decisions are cards showing the chat, the reason, the
    exact command, Open chat, Deny and Approve. The building has Go inside
    and Step outside buttons. A third view, Evolution, lays every level side
    by side.
  - **Workspace.** It is three panes: the chats, the chat, and Review on the
    right (Made for you in the business view).
  - **Admin.** It opens in the editor's own browser. That is a real browser
    tab, so the server's sign-in cookie works; a webview frame cannot carry
    it. If that browser is missing, Admin opens the system browser.
  - **Footer.** It shows the folder the window works in.
  - **Preview.** `node scripts/hitchquill-shell-preview.mjs` serves every
    screen with made-up data on http://127.0.0.1:4380.

Still to do once the shell is accepted: build HitchQuill as a separate app, as
agreed. That work has not started.
