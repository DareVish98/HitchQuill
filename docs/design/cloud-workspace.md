# HitchQuill on the web: chats that run on the server

Status: design, waiting for sign-off. Nothing here is built yet.

Today `/app/` is a relay to the person's own computer ([web-app.md](../web-app.md)):
with the computer off or the app closed, the browser can only say "Use
HitchQuill on your computer from here". This design makes the browser work
with the computer off, the way Claude Code on the web does: each person gets a
**cloud workspace** on the team server, and their chats, repositories,
scheduled tasks, connectors, Library and Headquarters live there. The relay to
one's own computer stays, as the second choice in an environment picker.

The decisions that need sign-off are marked **Decision** and gathered at the
end.

## The shape of it

A cloud workspace is the existing headless host (`src/headless.ts`) running in
a Kubernetes pod of its own, with a persistent volume, started by the control
plane when the person opens `/app/` and stopped when they leave. It dials the
existing relay as one more "computer", so the browser side is the code that
already ships: the web transport, every screen, the relay, the replica
registry. What is new is the pod's lifecycle, its volume, and how it gets
sign-ins without a desktop.

```
browser ──/v1/web/socket──▶ control plane (any replica) ──relay──▶ workspace pod
   ▲                         │  starts/stops the pod, PVC              headless host
   └── environment picker    │  model proxy, Git tokens,               + daemons
       "Cloud" | "MacBook"   │  stored sign-ins                         /workspace (PVC)
                             └──────────────────────────────────────────▶ Kubernetes API
```

Why not extend one-shot cloud tasks with follow-up messages instead: a chat is
long-lived and conversational, with Headquarters, Library, memory, history and
several folders behind it. All of that already exists in the host and daemons;
a task pod has none of it. Running the host itself on the server gives every
screen at once, and cloud tasks keep working as they do (started from a cloud
workspace chat with `/cloud`, as from the app).

## 1. Per-person isolation and storage

**One pod and one volume per person, never shared.**

- **Pod.** A Job (`backoffLimit: 0`) named `hq-ws-<user hash>`, built by the
  same `buildJob` code as task pods, with the same hardening: the
  `hitchquill-worker` service account (no token mounted), non-root, read-only
  root filesystem, no inbound connections, the worker NetworkPolicy (DNS, the
  control plane, HTTPS out to allowed hosts; never the cluster's own pods,
  nodes or API server), and the optional RuntimeClass (gVisor where the
  cluster has it). Requests 500m CPU / 2 GiB, limits 2 CPU / 6 GiB by default.
  A Job rather than a Deployment because the control plane already creates,
  watches and deletes Jobs, and a workspace should not restart itself after it
  has been stopped on purpose.
- **Volume.** A PersistentVolumeClaim `hq-ws-<user hash>`, ReadWriteOnce,
  10 GiB by default, in the cluster's default storage class (encrypted at rest
  where the class is). Mounted at `/workspace`: `HOME`, `~/.hitchquill`
  (chats, history, memory, settings), `Personal/`, `repos/`, package caches.
  The volume outlives the pod; the pod is disposable.
- **Identity.** The pod holds no person's client token. The control plane
  mints a **workspace token** for each start, good only for: this workspace's
  relay line, the model proxy, fetching this person's Git and stored sign-in
  tokens, and reporting usage. It is revoked when the pod stops, like a
  task's worker token.
- **Who can reach it.** Only the person: the relay already pairs a tab only
  with computers of the same person in the same tenant. Admins cannot open
  someone's workspace (as with computers today). Cluster operators with access
  to the namespace can read volumes, as they can read task Secrets today; say
  so in the docs.
- **No pairing code.** A computer asks a new browser for a six-digit code
  because a stolen web session should not reach someone's laptop. A workspace
  is created by the server for the signed-in person and holds nothing but
  their own server-side data, so the relay's sign-in is enough. The workspace's
  line is marked `kind: "cloud"` by the control plane (the pod cannot claim
  it), and the host trusts every tab the relay sends it.
- **What a browser may do.** On a computer, `remote.ts` refuses whatever
  should be decided at the keyboard (unrestricted mode, standing approvals,
  MCP setup, settings). In a workspace the browser *is* the keyboard, so the
  host runs with a `cloud` policy: settings, MCP and connector setup,
  scheduled tasks and permission modes are allowed; opening files, Finder,
  the app's own browser window, screen control, updates and quitting stay
  refused because there is no desktop. Everything else is the same allow-list.

**Decision 1:** per-person pod + per-person PVC, 10 GiB default (up to 50 GiB
on request), pods with no pairing code and the `cloud` policy above.

## 2. How repositories get onto the server

- **Git sign-in on the server, once.** A new stored sign-in kind, `gitlab`, in
  the existing cloud connections (`cloud-connections.ts`, sealed with
  `HITCHQUILL_SECRET_KEYS`, kept fresh by the server). The person connects it
  in Library → Sign-ins with **Connect GitLab**: an OAuth authorisation-code
  flow with PKCE against a GitLab OAuth application registered for the server,
  redirecting to `/api/web/oauth/gitlab/callback`. The server keeps the
  refresh token and renews it; it is the token's only holder, so the Mac's
  `glab` copy is never touched. Fallback when no OAuth application is set up:
  paste a personal access token (scopes `api`, `write_repository`).
- **Never on the volume.** The pod's Git credential helper asks the control
  plane for a current access token on each fetch or push, with the workspace
  token. Nothing Git-related is written to `/workspace`.
- **Adding a repository.** "Add repository" in the workspace offers the
  person's GitLab projects (searched with their token) or a pasted URL, on the
  hosts in `HITCHQUILL_REMOTE_TASKS_GIT_HOSTS`. The host clones into
  `/workspace/repos/<group>/<name>` with `--filter=blob:none` (a partial clone:
  quick, and small on the volume), then adds it as a folder like any other.
  `Personal/` is an empty folder made on first start.
- **Getting work out.** Chats commit and push branches and open merge
  requests with the same token, as cloud tasks do. Uncommitted work stays on
  the volume between sessions.
- **Work from the Mac.** Not synced. A chat on the Mac can start a cloud task
  as today; a cloud workspace sees what is pushed.

**Decision 2:** a server-side GitLab sign-in (OAuth app, PAT fallback),
partial clones onto the volume, tokens only ever fetched from the control
plane.

## 3. Sign-ins inside the workspace

### Models

Through the **model proxy**, as tasks without their own sign-in use it today:
the daemon's Databricks host is the control plane, its credential the
workspace token. Every call is counted against the person's usage and usage
limits on the server. No model credential reaches the pod. The proxy's rule
"prompts pass through the server's memory, never stored" applies.

### Databricks for data (SQL, notebooks, jobs)

The existing stored Databricks sign-in (Library → Sign-ins, kept fresh by the
server) is handed to the workspace as a `~/.databrickscfg` profile backed by
short-lived tokens, as scheduled cloud tasks get it. Making that sign-in from
a browser needs a Databricks OAuth app connection with the server's callback
as its redirect (`/api/web/oauth/databricks/callback`); a Databricks account
admin creates it once. Until then, a sign-in made once from the desktop app
works for the workspace too.

### Azure

`az login --use-device-code` in the workspace's terminal (the pod terminal
relay exists), with the device code shown in the chat as a link. The Azure CLI
keeps its token cache on the volume, under the person's own sign-in. If the
directory's Conditional Access blocks the device-code flow, Azure tools are
not available in a workspace and the chat says so; a server-side
on-behalf-of exchange is possible later but needs its own review.

### MCP connectors

Today a connector sign-in catches its redirect on `http://127.0.0.1:<port>`
on the computer, which a browser cannot reach in a pod. In a workspace:

- **Servers with dynamic client registration** (most HTTPS MCP servers)
  register `https://<server>/app/oauth/callback` as the redirect. The host
  keeps the PKCE verifier and `state`; the callback page posts `code` and
  `state` to the host through the relay (`connectors.oauthComplete`), and the
  host finishes the exchange. The server only passes the code along.
- **Servers with a fixed loopback client** fall back to the way the Claude
  Code CLI handles a remote machine: the browser lands on a `127.0.0.1` page
  that fails to load, and the person pastes that address into the workspace,
  which reads `code` and `state` from it.
- **Organisation connectors with a server token** work unchanged.
- Tokens are kept by the host in a 0600 file on the volume (the 2.0.7
  "private files" store), renewed by the host as on the Mac. They are the
  person's own, in their own workspace.
- Connectors that run a local program work when the program is in the image
  (Node and Python servers by `npx`/`uvx`); desktop-only ones (screen, the
  person's own browser) are off.

**Decision 3:** models through the model proxy; Databricks data through the
stored sign-in (needs an OAuth app connection for browser sign-in); Azure by
device code; MCP OAuth via a server callback relayed to the host, with
paste-the-address as fallback.

## 4. Lifecycle, costs and limits

### Start and stop

- Opening `/app/` with "Cloud" chosen calls `POST /v1/web/workspace/start`.
  The control plane creates the PVC on first use, then the Job, and the page
  shows "Starting your workspace" until the host's relay line is up (expected
  20–60 s cold: scheduling, volume attach, image pull; quicker when the image
  is on the node).
- The host reports `busy` (a chat or orchestration running, a command or
  terminal open) on its relay heartbeat. The control plane stops the pod
  after **30 minutes with no tab open and nothing busy**, and after **12 hours**
  in any case (a running chat is told and saved first). Stopping deletes the
  Job and its token; the volume stays.
- **Scheduled tasks** in a workspace are the server's scheduled cloud tasks
  (they already run without anyone's computer), against the workspace's
  repositories. A workspace is not woken for a schedule.
- **Unused volumes.** A volume unused for 60 days is deleted after a
  notification 7 days before; chats' history is kept in the server's archive
  (S3, as artifacts) so the person can still read it. Repositories can be
  cloned again; unpushed work is lost, which the notice says.

### Costs (estimate; set by the cluster's prices)

| Item | Per active person | Notes |
| --- | --- | --- |
| Compute while open | about $0.04 an hour (0.5 vCPU, 2 GiB requested) | about $6 a month at 8 hours a day, 21 days |
| Volume | about $0.80 a month (10 GiB block storage) | paid whether or not the pod runs |
| Models | as today | the same tokens a chat on the Mac would use, counted on the server |

For 100 people the cluster cost is about $700 a month at most, under 5% of
typical model spend for the same people. The real bound is the namespace's
resource quota: each running workspace requests 500m CPU and 2 GiB, so the
quota must be raised for the number of workspaces wanted at once.

### Limits

| Setting | Default |
| --- | --- |
| `HITCHQUILL_WORKSPACES_ENABLED` | off: the feature flag |
| `HITCHQUILL_WORKSPACES_USERS` | empty = everyone; a list for a pilot |
| `HITCHQUILL_WORKSPACES_MAX_RUNNING` | 20 at once on the server; the 21st gets "The server is full, try again shortly" and the relay to their computer still works |
| `HITCHQUILL_WORKSPACES_STORAGE` | 10Gi (an admin can raise one person's, up to 50Gi) |
| `HITCHQUILL_WORKSPACES_IDLE_MINUTES` | 30 |
| `HITCHQUILL_WORKSPACES_MAX_HOURS` | 12 |
| `HITCHQUILL_WORKSPACES_CPU_*`, `_MEMORY_*` | 500m/2 CPU, 2Gi/6Gi |
| `HITCHQUILL_WORKSPACES_RETAIN_DAYS` | 60 |

Usage limits and model controls apply as for any chat; Admin → Cloud tasks
lists running workspaces with Stop.

**Decision 4:** the sizes, idle and hard stops, the 20-at-once cap, 60-day
volume retention, and the quota increase that goes with them.

## 5. The browser side

- `/app/` opens an **environment picker** like Claude Code's: **Cloud** (the
  default, always present when the flag is on) and each of the person's
  computers that have the relay on. The footer's computer name becomes the
  environment name and switches between them. The relay's "Use HitchQuill on
  your computer from here" screen is shown only when the person picks a
  computer that is offline.
- Chats in the workspace and chats on a computer are separate histories, as a
  cloud environment and a local one are in Claude Code.
- Screens are unchanged. `app.info` reports `environment: "cloud"`, which hides
  what needs a desktop (as `remote` does today) and shows "Add repository" in
  place of "Add folder".

## 6. Build plan

Behind `HITCHQUILL_WORKSPACES_ENABLED`, off by default. One public PR and one
overlay MR.

**Public repo**

- `apps/control-plane`:
  - `workspaces.ts`: the workspace record (Postgres table `workspaces`:
    tenant, user, PVC, Job, state, started, last active, storage), start, stop,
    the idle reaper, the max-running cap; `buildWorkspaceJob` and the PVC on
    top of `remote-job.ts`.
  - Workspace tokens beside worker tokens; the relay accepts them for one
    computer id `cloud:<user>` and marks the line `kind: "cloud"`.
  - Model proxy accepts workspace tokens; usage recorded to the person.
  - `gitlab` cloud connection kind, its OAuth routes, PAT fallback, and
    `GET /v1/workspace/git-token` for the pod's credential helper.
  - `POST /v1/web/workspace/start`, `GET /v1/web/workspace`, `DELETE` (stop),
    and listing in `/v1/web/computers` with `kind`.
  - `/app/oauth/callback` handing `code`/`state` to the tab.
- `apps/hitchquill-app`:
  - `headless.ts --workspace`: workspace token, `/workspace` layout, the
    `cloud` policy, `busy` on heartbeats, Personal folder, repository clone
    (`workspace.addRepository`), Git credential helper, model proxy as the
    provider.
  - `connectors.oauthComplete` and the paste-the-address fallback.
  - Web page: environment picker, "Starting your workspace", "Add repository",
    the OAuth callback page.
- `infra/`: the workspace image is the worker image plus the app's
  `dist/headless.mjs` and daemon; Helm values for the flag, the PVC storage
  class and the Role's new `persistentvolumeclaims` verbs.
- Tests: workspace start/stop/reaper/cap and token scoping (control plane,
  Postgres integration); the relay's `cloud` line can be claimed only by a
  workspace token; the host's `cloud` policy; OAuth code relay; an end-to-end
  test with a fake Kubernetes API, the real control plane, the headless host
  in workspace mode and the page's transport.

**Overlay MR** (ask before merging; it changes production infrastructure)

- Role: `persistentvolumeclaims` create/get/delete; `pods` delete.
- The workspace NetworkPolicy (the worker's, selecting workspace pods too).
- The namespace quota raised for the agreed number of workspaces, plus a
  `requests.storage` quota.
- Control-plane environment: the flag (pilot users first), the GitLab OAuth
  application's client id and secret through the secret store.

## Decisions to sign off

1. **Isolation and storage:** one pod + one 10 GiB volume per person; no
   pairing code for one's own workspace; the browser has the `cloud` policy
   (settings, MCP and schedules allowed; desktop-only actions refused).
2. **Repositories:** server-side GitLab sign-in (needs a GitLab OAuth
   application; PAT as fallback), partial clones onto the volume, Git tokens
   fetched from the control plane, never stored in the pod.
3. **Sign-ins:** models through the model proxy (counted to the person);
   Databricks data through the stored sign-in (browser sign-in needs a
   Databricks OAuth app connection); Azure by device code; MCP OAuth through a
   server callback relayed to the host.
4. **Costs and limits:** 500m/2 GiB per running workspace, stop after 30 idle
   minutes or 12 hours, 20 at once, volumes deleted after 60 days unused, and
   the matching quota increase.
