# HitchQuill in the browser

Status: the browser uses the cloud workspace (B). Remote control (A) was built
first and is retired in the desktop app since 2.0.30: the app opens no line to
the server, even where it had been turned on. The headless host still has one.
The cloud workspace is behind `HITCHQUILL_WORKSPACES_ENABLED`; its
design and decisions are in [design/cloud-workspace.md](design/cloud-workspace.md)
and its server settings in [Kubernetes](kubernetes.md#cloud-workspaces). See
"What is built" and "How to use it" at the end; the design below is what A
was built from.

The goal: the HitchQuill app (Headquarters, Workspace chats, Orchestrations,
Scheduled, Library, Admin) in a browser tab, served from the team server, the
way Claude Code runs both as an app and on the web. Same screens, same chats,
signed in with the server's own sign-in.

## What we have today

- **The app** (`apps/hitchquill-app`) is three layers:
  - **Page** (`page/src`): plain ES modules, about 26,000 lines. It reaches the
    app through exactly two functions in `page/src/host.js`: `request(kind,
    fields)` and `on(topic, listener)`, over `window.hq` (`src/preload.ts`).
    No screen touches Electron or Node.
  - **Host** (`src/host/*.ts`): about 230 named requests (`chat.send`,
    `workspace.list`, `orchestrations.*`, `scheduled.*`, `library.*`, ...),
    each a `handler(check, run)`. `check` validates every field and never
    lets the page name a raw path; `run` gets a `HostContext` whose main
    member is `client(folder)`: a `HitchQuillClient` for that folder's daemon.
    The host was written for an untrusted page already.
  - **Daemons**: one `hitchquill-agent` per folder, found through
    `~/.hitchquill/daemon/`. Chats, tools, approvals, memory and history live
    there, against the person's own checkout and their own credentials.
- **The preview** (`scripts/preview.mjs`) already runs the whole page in a
  plain browser, with a fake `window.hq`. So the page needs no changes to
  run in a browser; only the transport behind `window.hq` changes.
- **The server** (`apps/control-plane`) runs cloud tasks (one Kubernetes Job
  each, with a daemon inside the pod, see `apps/cloud-worker`), scheduled
  cloud runs, artifacts, usage and admin. Cloud tasks are one-shot: you can
  watch, answer an approval, change the model, open a terminal and cancel,
  but you cannot send a follow-up message.
- **The website** (`apps/admin-web`): Your usage, Artifacts and Admin, React.
  The gateway signs a browser in with OIDC before it gets the page, and
  forwards the person's access token to `/api/*`, which the control plane
  verifies. The pod terminal relay shows the server can already carry a
  long-lived WebSocket per person.

## Question 1: where do chats run?

### A. On the person's own computer, driven from the browser ("remote control")

The desktop app (or a headless host next to the daemons) dials out to the
server over a WebSocket and keeps the line open. The browser's requests go to
the server, which passes them down that line; the host runs them exactly as it
does for the app's own window, and events come back the same way.

- Good: every screen and every request works on day one, against the real
  checkout, with the person's own tools (browser, screen, kubectl, git
  credentials, local MCP servers). Chats started in the browser show in the
  app and in HitchQuill Code, because it is the same daemon. The server
  stores nothing new: it is a pipe.
- Good: no new cluster capacity, no new storage, no credentials on the server.
- Bad: the computer has to be on and awake, with the app (or the headless
  host) running. Laptop closed means the browser says "Your Mac is offline".
- Risk: whoever holds the person's browser session can run tools on their
  computer. See "Security" below; it is opt-in, per computer, off by default.

### B. On the server, in a workspace of one's own ("cloud workspace")

Each person gets a long-lived pod running the same host and daemons, with a
persistent volume of clones. The browser talks to it through the server.

- Good: works with the laptop closed and from any device; nothing to install.
- Bad: a lot to build and run: a pod per active person (start on demand, stop
  when idle, a volume each), clones of repositories, model access through the
  model proxy, Git tokens kept on the server, quota. Only tools that make
  sense in a pod work (no browser tool against your own browser, no screen,
  no local MCP servers, no files from your laptop).
- Bad: chats there are not the chats on your computer; two histories.

### C. Both, behind one web app

The browser does not care where a host runs. Both A and B are "a computer
that dialled in": in A the host is in the desktop app; in B it is a headless
host in a pod that dials the same relay. The web app shows a computer picker
in the top bar ("MacBook", "Cloud workspace"), and everything else is the same
code.

### Recommendation

**C, built in that order: A first, B later.** A gives the whole app in the
browser for the least new code, because the host already exists and already
treats the page as untrusted. B reuses everything A builds (the relay, the web
transport, the headless host) and adds only the pod lifecycle. Cloud tasks
and scheduled cloud runs keep working as they do now, from either.

## Question 2: which screens carry over

With A, every screen carries over through the relay, as it is. What needs
care is the handful of requests that act on the computer's own desktop,
because in the browser the person is not sitting at it:

| Request(s) | In the browser |
| --- | --- |
| `app.openLink`, `account.openDashboard`, `account.updates.open` | The host returns the URL; the browser opens it in a new tab. |
| File pickers (attachments, add folder) | Attachments upload from the browser (size-limited). "Add folder" types a path on that computer, checked by the host as now. |
| Open in Finder, open a file, move to Trash (`chat.revealFolder`, `workspace.reveal`, review, canvases) | Hidden. Files open in the Review pane's own viewer instead. |
| `app.update.*`, `account.quit`, `account.restartDaemons`, sign-in flows that open the computer's browser (`account.signIn`, `account.databricksSignIn`, connector sign-in) | Hidden; the screen says "do this on your Mac". |
| `account.notify` (system notifications) | Browser notifications, if the person allows them. |
| Admin | The website's own Admin page, in the same tab. |

The host learns that a request came from the browser (a `remote: true` flag
on the context), so these are decided in one place, not in every screen. The
page learns the same through `app.info` (`info.remote`) to hide buttons.

With B, the same table applies, plus: folders are clones in the workspace, and
the tools that need a desktop are off.

**New server APIs** for A: only the relay (below). No screen needs its own
endpoint. For B: workspace start, stop, status, and a volume per person.

## Question 3: sign-in and security

- **Browser to server.** The web app is served at `/app` on the website's
  host, behind the same gateway sign-in as the rest of the website. Its calls
  go to `/api/web/*`, so the gateway forwards the access token and the
  control plane verifies it, as for `/api` today. The event stream is a
  WebSocket on `/api/web/events`, same cookie, origin checked.
- **Computer to server.** The desktop app dials `/v1/relay/device` with the
  person's existing HitchQuill sign-in token. The server pairs a browser only
  with computers of the same person in the same tenant. No one else, admins
  included, can reach someone's computer.
- **Opt-in, per computer.** "Use this Mac from the browser" in the app's
  profile menu, off by default. While a browser is connected the app shows it
  ("Controlled from a browser · Disconnect"), and the profile menu lists
  connected browsers with a Disconnect each.
- **Approvals stay approvals.** Tool approvals, permission modes and the
  daemon's own refusals work as they do in the app; the browser answers them
  in place. A browser session cannot change the app's security settings.
- **Audit.** Each browser connection to a computer (start, end, which
  computer) goes in the audit log. Requests themselves are not logged; the
  daemon's own history is the record, as today.
- **Several server replicas.** The control plane runs two or more replicas.
  The replica holding a computer's connection records itself (Postgres row:
  person, computer, replica address, last seen). A browser request landing on
  another replica is forwarded to it pod to pod. Events flow back the same
  way.
- **Limits.** Frame size cap, a request timeout, and a cap on browsers per
  computer. A dropped line shows "Reconnecting"; requests in flight fail with
  a clear message rather than hanging.

## Question 4: how much of `page/src` is shared

All of it. The browser build is the same bundle (`scripts/build.mjs`) with one
extra module: a web transport that defines `window.hq` (`request` over HTTPS,
`onEvent` over the WebSocket) before `main.js` loads. `host.js` stays as it
is. Screens change only where they hide a desktop-only button behind
`info.remote`. Nothing is forked.

On the host side, the same `allHandlers()` runs; the relay connection calls
the same `dispatch` the Electron IPC handler calls, with a `HostContext` whose
`send` writes to the relay and whose desktop members (`openPath`, `pickFile`,
...) are left out when `remote` is set.

## Phases

Each is one PR, tests passing and the full lint clean.

1. **Remote control, one computer.** Described below.
2. **Polish.** Attachments from the browser, browser notifications, the
   Review pane's file viewer instead of Finder, the computer picker (several
   computers), "Reconnecting" with replay of missed events, phone layout.
3. **Headless host.** `hqai host --relay`: the same host without Electron, so
   a desktop without the app (a dev box, a Linux machine) can be used from
   the browser.
4. **Cloud workspace.** The headless host in a per-person pod with a volume,
   started on demand, stopped when idle, dialling the same relay. Shows as one
   more computer in the picker. Needs a capacity and cost decision first.

## What is built

- **Server** (`apps/control-plane/src/web-relay.ts`):
  - `POST /v1/relay/device-ticket` and the `/v1/relay/device` WebSocket: a
    computer's line, signed in with its client token; one line per computer,
    a newer one replaces the older; pinged every 30 s. The computer proves
    it is itself with a secret it made when its owner turned this on: the
    first ticket binds the computer id to the secret's hash, and another
    device with the same sign-in but not the secret gets 409 and cannot take
    the line (the app then carries on under a new id). Events from the
    computer go only to the tabs it names in the frame (those it has let
    in); an event naming none goes nowhere.
  - `GET /v1/web/computers`, `DELETE /v1/web/computers/:id`,
    `POST /v1/web/ticket` and the `/v1/web/socket` WebSocket: the browser's
    side, signed in through the gateway. A ticket names one computer of the
    person's own and the browser asking (its page-kept id, user agent and
    address); the socket also checks the page's origin. At most five tabs
    per computer, 64 requests in flight per tab, 16 MiB per frame, 4 MiB
    sent before the computer's replica has answered.
  - Tickets last 15 seconds, open one socket only (on any replica: the
    `relay_tickets` table), and travel in the WebSocket subprotocol
    (`hitchquill.ticket.<ticket>` beside `hitchquill.relay.v1`), never in a
    URL, so access logs never see them.
  - Sockets do not live for ever: a tab is asked to renew after 15 minutes
    and a computer after an hour, with a fresh ticket (so a person whose
    sign-in has ended, or who was removed, loses access), and is closed a
    minute later if it has not. Tabs and replica-to-replica sockets are
    pinged like computers' lines, so a half-open tab does not hold a place.
  - The `relay_computers` table (migration 0041) says which replica holds a
    computer's line; a tab that lands on another replica is piped to it over
    `/v1/relay/peer` (`POD_IP`, set by the Helm chart), which refuses any
    request that came through the ingress. Audit entries for connect,
    disconnect (by the tab or by the owner), forget, and what the computer
    reports a browser did (pairing, approvals, permission changes,
    scheduled tasks, refusals), with the browser's id, user agent and
    address.
  - Turned off with `HITCHQUILL_RELAY_DISABLED=true`.
- **Desktop app** (`apps/hitchquill-app`):
  - "Use this computer from the browser" in the profile menu, off by
    default, and each person's own: the setting is kept per server user, the
    line stops on sign-out or when someone else signs in, and starts again
    only for a person who turned it on themselves.
  - **Pairing.** A browser the computer does not know first types a
    six-digit code the computer shows (in the app's window, or the headless
    host's log), valid for 5 minutes and 5 tries; nothing else is answered
    until then, and an unpaired tab hears none of the computer's events.
    The code is in nothing sent to a browser, so a stolen web session
    elsewhere cannot see it. Ten wrong codes from any browsers lock pairing
    on the computer for a minute, doubling each time up to an hour; at most
    three browsers wait for a code at once; a browser refused or sent away
    waits 5 minutes before asking again. A browser's id is a UUID the page
    keeps, and paired browsers are looked up as own keys only. The address
    shown is the browser's own when `HITCHQUILL_TRUST_PROXY` names the
    proxies in front. Paired
    browsers are remembered per person. The footer shows "Used from a
    browser" with **Disconnect**, which sends every tab away and forgets
    every paired browser (each needs a new code), and **Turn off**.
  - `src/host/relay-client.ts` dials out, renews when asked and reconnects
    with backoff; `src/host/remote.ts` decides what a browser may do.
    Requests are an allow-list (`ALLOWED_REMOTELY`): anything not on it,
    including anything new, is refused. Sign-in and sign-out, updates,
    quitting, MCP and connector setup, the app's own browser window, and
    anything that opens a dialog on the computer are refused by name as well.
    Nothing from a browser may make a chat or orchestration unrestricted,
    approve for longer than once, or set up or edit a scheduled task that
    makes changes or posts messages, or a webhook, or turn a task on (a new
    or edited task from a browser is saved paused), approve a cloud run's
    command for good, delete what a chat made, or save or move a cloud task
    (secrets, posting through connections, webhooks): those
    outlive the browser session, so they are decided at the computer.
    Opening files, folders, Finder and file pickers refuse with "works only
    in HitchQuill on the computer"; https links open in the browser tab
    instead.
- **Web page** (`page/src/web/`, `page/web.html`, built with
  `node scripts/build.mjs --web`): the computer picker (remembers the last
  one; `?pick` shows the list), "offline" and "none yet" states with the
  steps, a reconnecting banner, the computer's name in the footer to switch,
  browser notifications, and every screen with the computer-only items
  hidden. The website serves it at `/app/` (`infra/admin-server.mjs`, built
  into the website image) and links to it from its top bar.
- **Headless host** (`src/headless.ts`, `node dist/headless.mjs`): the same
  host with no window, for a machine without the app (a dev box, Linux). It
  is always on for the browser. Scheduled tasks do not run in it yet.
- **Tests**: `web-relay.test.ts` (wrong person, single-use tickets kept
  out of URLs, origin, the ingress refused on the peer path, a broken frame
  during the registry lookup, renewal, pings, offline, reconnect, limits, two
  replicas, audit),
  `web-relay.integration.test.ts` (Postgres registry, computer secrets,
  tickets across replicas and pruned by the database's clock),
  `remote.test.ts` (the allow-list, refused arguments, dialogs, the app's
  browser, pairing, lockout, cooldown, events only to paired tabs,
  per-person opt-in, Disconnect), `relay-client.test.ts` (renewal and a
  failed renewal, being replaced, a taken computer id, reconnects),
  `scheduled.test.ts` (tasks from a browser), `account.test.ts` (sign-out
  stops the line), and `web-app.e2e.test.ts`: a real control plane, the
  page's own transport and the headless host end to end (an unpaired tab
  hears nothing and cannot pair without the code).

- **Server copy of computer chats and the synced Library**
  (`chat-copies.ts`, `chat-copy-routes.ts`, migration `0044_chat_copies.sql`;
  docs/design/cloud-workspace.md section 5). Everything a person wrote is
  sealed with `HITCHQUILL_SECRET_KEYS`, bound to the person and the row; only
  their own app token, browser session or cloud workspace reads it, never a
  task's token or an admin route. Without a key the routes answer 503.
  - `PUT /v1/chat-copies/:computerId/:sessionId` `{summary, bundle}`: the
    chat's export at the end of a turn, from one of the person's own
    computers (not the cloud, not a workspace token). 12 MiB per chat, 2000
    per person (the least recently updated go).
  - `GET /v1/chat-copies` (summaries, with each computer's name and whether
    it is online), `GET /v1/chat-copies/:computerId/:sessionId` (with the
    export), `DELETE` of one copy or of `/v1/chat-copies/:computerId` (the
    switch turned off). Forgetting a computer deletes its copies.
  - `POST /v1/chat-copies/:computerId/:sessionId/moved` `{to}` when a chat of
    a computer that is off continues in the cloud, and
    `GET /v1/chat-copies/:computerId/moved`, which that computer reads when it
    is back so the old chat takes no more messages.
  - `GET /v1/library-items?since=` and `PUT /v1/library-items`
    `{from, items}`: memory, skills, agents and the connector list (never
    sign-ins), the last change winning per item; an older change comes back
    as `stale` with what the server has. `since` compares when the server
    took an item, so a place with a slow clock is still seen.

## How to use it

- **In the browser**: open `<your server>/app/` (or "Open the app" on the
  website). Chats there run in your cloud workspace.
- **A computer without the app**:

  ```sh
  HITCHQUILL_ARTIFACT_SERVER_URL=https://<your server> \
  HITCHQUILL_API_TOKEN=<a client token> \
  node apps/hitchquill-app/dist/headless.mjs --name "Dev box" --folder ~/src/project
  ```

- **Locally**: run the control plane, then
  `node apps/hitchquill-app/scripts/web-dev.mjs --api http://127.0.0.1:4310`
  serves the page at `http://127.0.0.1:4430/app/` with `/api` proxied (HTTP
  and WebSocket), the way the gateway does.

## Not built yet

- The cloud workspace (B), behind `HITCHQUILL_WORKSPACES_ENABLED`: the server
  side (start, stop, idle and hour limits, the per-person volume, the
  workspace token, GitLab sign-in, the model proxy for workspaces, the
  workspace listed as the "Cloud" computer in `GET /v1/web/computers`) is in
  `apps/control-plane/src/workspaces.ts`; the host and page sides follow
  ([design](design/cloud-workspace.md)).
- Attachments and file pickers from the browser, viewing a file the chat
  changed in the browser instead of opening it on the computer, replaying
  events missed while a tab was reconnecting (the page reloads instead), and
  a phone layout.

## Open questions

1. Is "off by default, opt-in per computer" right for remote control, or
   should it be on for everyone with a way to turn it off?
2. For B: is a pod per active person acceptable cost-wise, or should the
   cloud side stay one-shot tasks (with follow-up messages added) instead of
   full workspaces?
