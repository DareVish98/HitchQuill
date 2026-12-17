# Security

HitchQuill runs an AI agent that can read files, edit them, run commands, call
MCP tools and use a browser on your computer. This page describes the controls
around that. To report a vulnerability, see [SECURITY.md](../SECURITY.md).

## Trust model

- **Everything the agent reads is untrusted input**: repository contents,
  prompts pasted from elsewhere, model output, MCP responses, web pages and
  tool results. Any of them can contain instructions meant to steer the agent.
- **Approvals are defence in depth, not a sandbox.** A person approving an
  action is one layer. Policy checks that run before any approval, credential
  isolation and (where available) a real process sandbox are others.
- **Reads are allowed by default; effects are not.** Workspace reads are
  permitted. Writes, process execution and network access need a grant, which
  can be scoped by path, command pattern, host and duration.
- **Every side-effecting tool declares its effect** and goes through the same
  policy engine, whatever started it: the chat, a sub-agent, a queued message,
  an automation or a hook. A source label is recorded for audit and never
  grants anything by itself.

## Permission modes

Each chat has a mode, chosen in the picker under the message box. The default
for new chats is `hitchquill.defaultPermissionMode`, which only your own user
settings can change, never a repository's settings.

| Mode | Behaviour |
|---|---|
| Review each action (`review`, default) | Ask before every edit and command |
| Accept edits (`acceptEdits`) | Apply edits without asking; ask before commands |
| Sandbox (`sandbox`) | Run actions in a constrained sandbox; fails closed when no sandbox backend is available |
| Allowlist (`allowlist`) | Run only commands on your allowlist; ask for the rest |
| Unrestricted (`unrestricted`, shown in amber) | Never ask. Edits, commands, MCP and browser actions all run without approval |

Some actions ask in **every** mode, including Unrestricted, because they can't
be taken back or send your content elsewhere:

- sending or scheduling a message to a chat service as you;
- publishing an artifact to a server;
- each new app or browser site the agent wants to control.

## Command policy

`hitchquill.commandExecutionPolicy` is the workspace command policy:

- `always-ask` (default): each command needs approval.
- `sandbox`: commands run only in a real constrained backend; with none
  available, they fail.
- `always-run`: runs commands covered by an unexpired workspace grant, and
  asks for the rest.

A command approval offers **This time**, **Always (this workspace)**, **Run in
sandbox** and **Reject**. An "always" grant is scoped to the workspace, a
command pattern, its effect, and optionally a source and an expiry. Grants are
stored with mode 0600 and can be reviewed and revoked with **HitchQuill:
Inspect or Revoke Command Grants**.

These checks run **before** grants, and no grant overrides them: protected Git
operations, network hosts that are not allowed, secret environment variables,
protected paths, and paths outside the workspace.

In the CLI, an approval with nobody to answer it is denied. There is no "yes to
everything" switch.

## Sandboxing

| Platform | Backend |
|---|---|
| Linux | Bubblewrap (`bwrap`): namespaces, a limited filesystem view, a cleared environment and no network |
| macOS | None by default. Apple has deprecated `sandbox-exec`; it is used only with `HITCHQUILL_ALLOW_DEPRECATED_MACOS_SANDBOX=true` set when the daemon starts, and its profile denies network access |
| Windows | None built in |

Without a backend, sandbox mode and read-only or verifier sub-agents' shell
commands fail closed. A Git worktree is not a sandbox: it separates files
between chats but does not restrict what a process can read, reach or see in
its environment.

## Web, apps and browser tabs

- After a chat has read a public web page, requests to private or internal
  addresses ask every time, because the public page could be steering them.
  List sites you trust in `hitchquill.computerUse.trustedHosts` to treat them
  like public sites.
- Cloud metadata addresses are always refused.
- Controlling an app or browser tab needs approval per app and per site. The
  approval lasts `hitchquill.computerUse.grantMinutes`. Visible password fields
  are refused, sign-in and credential URLs are hidden from tab lists, and
  incognito windows are never read.

## Unattended runs

`hitchquill.unattended.enabled` (off by default) lets approved runs continue
with nobody watching and keeps the machine awake while they run. It holds one
operating-system power assertion that stops idle sleep only:

- macOS: `caffeinate -i -w <daemon pid>`;
- Linux: `systemd-inhibit --what=idle:sleep` (if it is missing, HitchQuill says
  so and does not fall back to anything else);
- Windows: `SetThreadExecutionState` with `ES_SYSTEM_REQUIRED`.

It never disables the screen lock, keeps the display on, simulates input or
blocks an explicit sleep or shutdown. `hitchquill.unattended.acPowerOnly`
(default on) and `hitchquill.unattended.maxDurationMinutes` (default 60) limit
it, and **HitchQuill: Stop Unattended Wake** releases it.

## Credentials

- **Where they live.** API keys, OAuth tokens and sign-ins are kept in the
  operating system's credential store through the editor's secret storage
  (macOS Keychain, Windows Credential Manager, or the Linux Secret Service),
  or in JetBrains Password Safe for Rider. They are never written to
  settings, repository files or `.env`. See
  [macOS credentials](macos-credentials.md) for the Keychain details.
- **How the daemon gets them.** Only the app host calls the credential store.
  It passes the credentials the daemon needs over a private inherited pipe, never
  in command-line arguments or the daemon's environment. The daemon, CLI,
  sub-agents and child processes don't query the credential store themselves.
- **The CLI** accepts credentials only through its documented environment
  variables, supplied by you or a secret manager.
- **Redaction.** Secrets are redacted from context manifests, logs and support
  reports, and dropped folders always exclude common secret files.
- **MCP tokens** go to the credential store, not to `mcp.json`.

## What stays on your computer

- Chats, history, memory and usage records stay on your computer. The CLI and
  app never upload transcripts.
- Without a server configured, nothing is sent to a HitchQuill server at all.
- With a server, the daemon reports usage counts only: model, tokens, timings,
  tool, connector and skill names, with chat IDs hashed. No prompts, replies or
  chat titles. Crash reports carry codes only.
- Model requests go straight from your computer to your model provider, not
  through the server. Cloud tasks that use the server's model proxy are the one
  exception (see [Cloud tasks](remote-tasks.md#the-model-proxy)).

## The server

- The control plane validates OIDC tokens itself (signature, issuer, audience,
  expiry, nonce) and never trusts identity headers.
- Browser sessions use `__Host-` cookies with CSRF protection on changes.
- App tokens are issued through a loopback PKCE flow and are scoped (for
  example to artifacts, or to cloud tasks).
- Published artifacts are served with an opaque origin in a sandboxed frame,
  so user HTML cannot act with the server's cookies.
- Stored sign-ins and secrets for cloud tasks are sealed with
  `HITCHQUILL_SECRET_KEYS` (AES-256-GCM, envelope encryption). Without a key
  those features are off; nothing is stored in the clear.
- Cloud task pods run as non-root with a read-only root filesystem, no
  Kubernetes permissions, and a network policy that blocks inbound traffic and
  the cloud metadata range.

## Custom harnesses

HitchQuill Native is the default agent harness. An alternative harness (such as
OpenCode, or one you register) is never loaded into the editor or daemon
process; it runs as a separate process, container or endpoint. Its output is
treated as data: every tool it proposes is checked against its declared
capabilities, the workspace roots, policy and approvals before HitchQuill runs
it. Undeclared tools fail closed. Unverified local harnesses need an explicit
confirmation when registered.
