# HitchQuill

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="apps/hitchquill-code/branding/logo-dark.svg">
    <img src="apps/hitchquill-code/branding/logo.svg" alt="HitchQuill" width="420">
  </picture>
</p>

HitchQuill is a local-first, provider-neutral AI agent for coding and everyday
work. The agent runs on your computer, works with the model provider you
choose, asks before it acts, and checkpoints every edit. Use it on your own
with no server and no account, or run an optional team server for shared
sign-in, usage, published pages and long-running cloud tasks.

It comes as:

- **The HitchQuill app** (`apps/hitchquill-app`, HitchQuill.app): Headquarters,
  Workspace, Orchestrations, Scheduled and Library in one window, for every
  project on your computer, and the same workspace in a browser from the team
  server. HitchQuill Code, the earlier app built on Code OSS, is retired.
- **The `hqai` CLI** (also `hitchquill`, `hitchq` and `hquill`): the same agent
  in a terminal, for interactive chats and scripts.
- **A JetBrains Rider plugin.**

## A look around

<p>
  <img src="docs/images/headquarters.jpg" alt="Headquarters: a city map of your projects, with a badge over each place that needs you, a While you were away summary, and the approvals waiting on the right." width="880">
</p>

**Headquarters** shows what needs you and what is working. Each project is a
city on the map, a badge marks where an approval is waiting, and you can
approve or deny right there.

<p>
  <img src="docs/images/workspace.png" alt="Workspace: chats grouped by project on the left, a chat in the middle, and what the chat made on the right." width="880">
</p>

**Workspace** has every chat, grouped by project, with what is waiting for you
on top. What a chat makes (pages, spreadsheets, presentations, changes to
review) sits beside it.

<table>
  <tr>
    <td width="33%"><img src="docs/images/orchestrations.png" alt="Orchestrations: multi-agent work with its status."></td>
    <td width="33%"><img src="docs/images/scheduled.png" alt="Scheduled: recurring tasks with their schedules and status."></td>
    <td width="33%"><img src="docs/images/library.png" alt="Library: chats, connectors, skills, canvases, memory, usage and more."></td>
  </tr>
  <tr>
    <td><b>Orchestrations</b>: work split across several agents, and which steps need your input.</td>
    <td><b>Scheduled</b>: recurring work that runs on its own. Missed runs catch up once.</td>
    <td><b>Library</b>: chats, connectors, skills, canvases, memory, usage and notifications.</td>
  </tr>
</table>

Screenshots use made-up data.

## Fast and cheap to run

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/benchmarks/harness-dark.svg">
    <img src="docs/benchmarks/harness-light.svg" alt="Cost per run and median time on five models: HitchQuill is cheaper and faster than Claude Code on Opus, Sonnet and Haiku 5.5, and than Codex on GPT-6.1 Sol and GPT-6 Luna." width="880">
  </picture>
</p>

Same model, same 11 coding tasks, 329 runs. Against Claude Code on Claude
models HitchQuill was **2.1× cheaper and 33% faster**, and against Codex on GPT
models **1.6× cheaper and 30% faster**, solving as many tasks or more. It does
more in each model call and keeps the prompt cache warm, so most of every call
is billed at the cache price.

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/benchmarks/pi-dark.svg">
    <img src="docs/benchmarks/pi-light.svg" alt="On Claude Sonnet 4.6, HitchQuill took 28 s and $0.09 per task (median), Pi 26 s and $0.11, Claude Code 37 s and $0.18, OpenCode 56 s and $0.69." width="880">
  </picture>
</p>

In an earlier run that also included Pi and OpenCode, HitchQuill had the
lowest cost of the four and was within two seconds of Pi.
[Full results, method and limits](docs/benchmarks.md).

## Features

- **Any model provider.** Local servers (Ollama, LM Studio, vLLM, llama.cpp),
  any OpenAI-compatible API, or Databricks model serving. Automatic model
  selection per task is optional.
- **Safe by default.** Every edit and command asks first unless you choose
  otherwise. Command grants are scoped, protected paths and Git operations are
  always checked, and a real sandbox is used where the platform has one.
  Credentials stay in the operating system's credential store.
- **Parallel work.** Chats that change code get their own Git worktree and
  branch. Sub-agents and multi-step orchestrations run side by side, and the
  Grid shows several live chats at once.
- **Review everything.** Hunk-level review of a chat's changes, rewind, fork,
  and plans you approve before work starts.
- **Memory and rules.** Personal memory, repository rules (`AGENTS.md`,
  `.hitchquill/rules/`), project knowledge loaded on demand, and opt-in
  suggested memory.
- **Extensible.** MCP servers (with OAuth sign-in), skills, custom agents,
  plugin marketplaces and pluggable agent harnesses.
- **More than code.** Canvases (sandboxed React components), documents and
  decks, scheduled tasks, and on macOS, working with apps and existing browser
  tabs.
- **Team server (optional).** OIDC sign-in with any provider, usage and
  budgets, an admin site that shows numbers only (never prompts), published
  artifacts, a connector catalog, and cloud tasks that run in Kubernetes while
  your computer is off.

## Quick start

1. Download the HitchQuill app for macOS from the
   [releases page](https://github.com/DareVish98/HitchQuill/releases) (the
   `app-v*` releases), install it with your team server's installer
   (`curl -fsSL https://<server>/install | bash`), or
   [build it from source](docs/building-from-source.md).
2. On macOS, move it to `/Applications` and clear the quarantine flag once
   (release builds are not signed with an Apple Developer ID):

   ```sh
   xattr -dr com.apple.quarantine "/Applications/HitchQuill.app"
   ```

3. Open it and pick a model provider. For a fully local setup, start
   [Ollama](https://ollama.com) with a coding model that supports tool calls
   and choose **Ollama**.
4. Go to **Workspace**, choose **New**, pick a project (or *No project*) and
   ask for something.

There is no sign-in and nothing is sent anywhere except to the model provider
you chose. The app puts the `hqai` command in `~/.local/bin` the first time it
opens.
[Getting started](docs/getting-started.md) has the details.

## Documentation

| | |
|---|---|
| [Getting started](docs/getting-started.md) | Install, first run, working on your own |
| [Model providers](docs/model-providers.md) | Local, OpenAI-compatible and Databricks |
| [Using HitchQuill](docs/using-hitchquill.md) | Chats, permission modes, worktrees, MCP, canvases, artifacts, schedules |
| [CLI](docs/cli.md) | The `hqai` command |
| [Configuration](docs/configuration.md) | Settings and environment variables |
| [Benchmarks](docs/benchmarks.md) | Speed and cost against other coding agents |
| [Self-hosting](docs/self-hosting.md) | A team server with Docker Compose |
| [Kubernetes](docs/kubernetes.md) and [Cloud tasks](docs/remote-tasks.md) | Helm chart and long-running tasks |
| [Security](docs/security.md) | Approvals, command policy, sandboxing, credentials |
| [Architecture](docs/architecture.md) | How the pieces fit together |
| [Building from source](docs/building-from-source.md) and [Releasing](docs/releasing.md) | Build, sign and release |

The full index is in [docs/README.md](docs/README.md).

## Repository layout

| Path | What it is |
|---|---|
| `apps/agent-daemon` | The local agent daemon: runs, tools, policy, providers, sessions |
| `apps/hitchquill-app` | The HitchQuill app (HitchQuill.app), its host and its page |
| `apps/hitchquill-code` | HitchQuill Code (retired): the shared extension modules and pages the app still builds from (`extension/`) |
| `apps/hitchquill-cli` | The `hqai` CLI |
| `apps/rider-plugin`, `apps/resharper-bridge` | The JetBrains Rider plugin and its ReSharper bridge |
| `apps/control-plane` | The optional team server (Fastify and PostgreSQL) |
| `apps/admin-web` | The server's admin site (React) |
| `apps/cloud-worker` | Runs inside cloud task pods |
| `packages/` | Protocol, core policy, daemon client, harness SDK, OpenCode harness, TypeScript and Python SDKs |
| `vendor/code-oss` | Pinned Code OSS source the desktop app is built from |
| `infra/` | Dockerfiles, Docker Compose (development and `self-host`), Helm chart |
| `scripts/` | Build, bundle, release and validation scripts |
| `canvases/` | Example canvases |
| `docs/` | Documentation |

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) and the
[Code of Conduct](CODE_OF_CONDUCT.md). Report security problems privately as
[SECURITY.md](SECURITY.md) describes, not in a public issue.

## Coming from Tandem

HitchQuill was called Tandem. On first start it copies an existing Tandem
setup over (`~/.tandem`, each repository's `.tandem` folder, Tandem Code's
settings and stored files) and still reads `TANDEM_*` environment variables
when the `HITCHQUILL_*` ones are unset. Nothing is moved or deleted, so a
Tandem install can keep running beside it. Keys kept in the operating
system's keychain are not carried over; sign in again once.

## License

Copyright 2026 Darvesh Singh.

HitchQuill is licensed under the [Apache License 2.0](LICENSE). The vendored
Code OSS source keeps its upstream MIT license; see [NOTICE](NOTICE).
