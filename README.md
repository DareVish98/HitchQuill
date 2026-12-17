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

- **HitchQuill Code**, a desktop app built on Code OSS with the agent in the
  sidebar. It has two editions: *developer* (the full editor) and *business*
  (a chat-first window for people who never need an editor).
- **The `hqai` CLI** (also `hitchquill`, `hitchq` and `hquill`): the same agent
  in a terminal, for interactive chats and scripts.
- **A JetBrains Rider plugin.**

## Cheaper to run, just as capable

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/benchmarks/overview-dark.svg">
    <img src="docs/benchmarks/overview-light.svg" alt="On 8 Claude models HitchQuill solved 94% of runs at $0.14 per run, Claude Code 94% at $0.23 and Pi 85% at $0.12. On all 20 models HitchQuill solved 92% at $0.094 and Pi 90% at $0.10." width="880">
  </picture>
</p>

858 runs: the same six coding tasks, three times each, graded by hidden tests.
On the eight Claude models HitchQuill solved as many tasks as Claude Code at
**1.7× lower cost**, and it was cheaper on every one of them. Across 20 models
from ten families it solved more than Pi for less. It makes fewer model calls
and sends about a third as much input per run as Claude Code. Speed is about
the same as either.

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/benchmarks/harness-dark.svg">
    <img src="docs/benchmarks/harness-light.svg" alt="Cost per run and median time on eight Claude models: HitchQuill costs less than Claude Code on every model, from $0.043 against $0.10 on Haiku 4.5 to $0.21 against $0.45 on Opus 5." width="880">
  </picture>
</p>

[Every model, every task, the method and its limits](docs/benchmarks.md).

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

1. Download HitchQuill Code for macOS or Linux from the
   [releases page](https://github.com/DareVish98/HitchQuill/releases), or
   [build it from source](docs/building-from-source.md).
2. On macOS, move it to `/Applications` and clear the quarantine flag once
   (release builds are not signed with an Apple Developer ID):

   ```sh
   xattr -dr com.apple.quarantine "/Applications/HitchQuill Code.app"
   ```

3. Open it and pick a model provider. For a fully local setup, start
   [Ollama](https://ollama.com) with a coding model that supports tool calls
   and choose **Ollama**.
4. Open a folder, click the HitchQuill icon, and ask for something.

There is no sign-in and nothing is sent anywhere except to the model provider
you chose. The `hqai` command is installed alongside the app.
[Getting started](docs/getting-started.md) has the details.

## Documentation

| | |
|---|---|
| [Getting started](docs/getting-started.md) | Install, first run, working on your own |
| [Model providers](docs/model-providers.md) | Local, OpenAI-compatible and Databricks |
| [Using HitchQuill](docs/using-hitchquill.md) | Chats, permission modes, worktrees, MCP, canvases, artifacts, schedules |
| [CLI](docs/cli.md) | The `hqai` command |
| [Configuration](docs/configuration.md) | Settings and environment variables |
| [Benchmarks](docs/benchmarks.md) | Cost, speed and results against other coding agents |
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
| `apps/hitchquill-code` | HitchQuill Code: product configuration, branding and the built-in extension (`extension/`) |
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
