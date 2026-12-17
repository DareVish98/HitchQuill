# Architecture

HitchQuill is local-first. The agent runs on your computer in a separate
daemon process; editors and the CLI are clients of that daemon. A team server
is optional and adds shared services around it.

```text
 HitchQuill Code ──┐
 (extension host)  │  newline-delimited JSON-RPC        ┌──────────────► model provider
                   ├──────────────────────────────► agent daemon        (local, OpenAI-compatible,
 Rider plugin ─────┤  (stdio, or a local socket)      │  tools, policy,    Databricks)
                   │                                  │  sessions, MCP
 hqai CLI ─────────┘                                  └──────────────► MCP servers, web
                                                      │
                                                      │ optional, HTTPS: sign-in, usage counts,
                                                      ▼ artifacts, catalog, cloud tasks
                                              control plane ── PostgreSQL, S3
                                               │        │
                                     admin site ┘        └──► Kubernetes Jobs (cloud worker)
```

## Components

| Path | Component |
|---|---|
| `apps/agent-daemon` | **The agent daemon.** A Node.js process that speaks newline-delimited JSON-RPC. It owns sessions, runs, the model provider adapters, tools (files, terminals, Git, browser, apps, MCP), the command policy and approvals, sub-agents and orchestrations, memory, scheduled tasks, usage records and artifact publishing. Sessions are stored as files and runs are journaled, so a run can be resumed or replayed |
| `apps/hitchquill-code` | **HitchQuill Code.** Product configuration, branding, and the built-in extension (`extension/`) that provides the chat UI, Review panel, Library, Grid and business window. It starts the bundled daemon with Electron's embedded Node and is the only process that talks to the OS credential store |
| `vendor/code-oss` | The pinned Code OSS source the desktop app is built from, with a small set of marked patches (dedicated windows for the Grid and Library) |
| `apps/hitchquill-cli` | **The `hqai` CLI.** Starts or reuses a daemon for the workspace over a local socket, and provides the terminal chat, one-shot runs, schedules and cloud task commands |
| `apps/rider-plugin`, `apps/resharper-bridge` | **JetBrains Rider.** A Kotlin plugin that embeds Node and the daemon, plus a narrow C# ReSharper bridge for semantic information. Credentials go through JetBrains Password Safe |
| `apps/control-plane` | **The control plane (optional).** A Fastify service with PostgreSQL (migrations in `migrations/`): OIDC sign-in, policy and editions, usage and prices, budgets, model routing for business users, the connector catalog, artifacts, scheduled cloud tasks, cloud task launching, the update channel and installer |
| `apps/admin-web` | **The admin site.** A React app: personal Usage and Artifacts pages, and the Admin section |
| `apps/cloud-worker` | **The cloud worker.** Runs inside a cloud task's pod: claims the run, clones the repository, runs the daemon headlessly, streams events back and pushes the result |
| `packages/protocol` | Schemas for the JSON-RPC protocol, tools and events |
| `packages/core` | Shared policy, path safety and update verification |
| `packages/client` | The typed daemon client used by the extension and CLI |
| `packages/harness-sdk`, `packages/harness-opencode` | The harness contract, and the optional OpenCode harness |
| `packages/sdk-typescript`, `packages/sdk-python` | Typed clients for HitchQuill agent runs and the server API |
| `infra/` | Dockerfiles, Docker Compose files (development and `self-host`), the Helm chart, and an optional CA folder |

## Boundaries

- **Clients don't run the agent.** The extension, Rider plugin and CLI render
  and approve; the daemon decides and acts. All of them use the same protocol,
  so a chat started in one shows the same state in the others.
- **Credentials stay with the host.** Only the app host reads the credential
  store, and it hands the daemon what it needs over a private pipe.
- **Model calls are direct.** The daemon calls the model provider itself.
  Prompts don't pass through the control plane, except for cloud tasks that use
  its model proxy.
- **The server sees counts, not content.** Usage reports carry model, token and
  timing counts and tool names, never prompts or chat titles.
- **Harnesses are pluggable but brokered.** The daemon is the built-in
  `native` harness. Others run out of process and can only propose tool calls,
  which HitchQuill checks against policy and approvals before running. See
  [Security](security.md#custom-harnesses).
- **Edits are checkpointed**, and parallel work uses separate Git worktrees.

## Data on disk

| Where | What |
|---|---|
| `~/.hitchquill/` | Personal memory, learned memory, MCP configuration, skills, daemon state |
| `<repo>/.hitchquill/` | Repository rules, skills, agents, knowledge manifest, artifact registry, large tool outputs |
| The app's own storage | Chats and history, scheduled tasks, provider capability cache |
| OS credential store | Keys and sign-ins |
| PostgreSQL (server) | Users, usage events, prices, routing, catalog, artifacts metadata, cloud task runs, sealed sign-ins and secrets |
| S3 (server, optional) | Artifact file bodies of 1 MiB or more |
