# HitchQuill documentation

Start with [Getting started](getting-started.md). Everything else is grouped by
what you want to do.

## Use HitchQuill

| Page | What it covers |
|---|---|
| [Getting started](getting-started.md) | Install the app or the CLI, first run, working on your own with no server |
| [Model providers](model-providers.md) | Local servers, OpenAI-compatible APIs, Databricks model serving |
| [Using HitchQuill](using-hitchquill.md) | Chats, permission modes, worktrees, sub-agents, canvases, artifacts, scheduled tasks, MCP servers, apps and browser tabs |
| [Memory and rules](memory-and-rules.md) | Personal memory, repository rules, project knowledge, suggested memory |
| [CLI](cli.md) | The `hqai` command: chat in a terminal, scripting, schedules, cloud tasks |
| [Configuration](configuration.md) | The main `hitchquill.*` settings and `HITCHQUILL_*` environment variables |
| [Business mode](business-mode.md) | The chat-first edition for people who don't need an editor |
| [Benchmarks](benchmarks.md) | Speed and cost against other coding agents on the same model and tasks |

## Run a team server (optional)

| Page | What it covers |
|---|---|
| [Self-hosting](self-hosting.md) | Docker Compose on one machine: sign-in with any OIDC provider, storage, TLS, updates |
| [Kubernetes](kubernetes.md) | The Helm chart, its secrets, and turning on cloud tasks |
| [Cloud tasks](remote-tasks.md) | Long-running agent tasks as Kubernetes Jobs |

## Security and internals

| Page | What it covers |
|---|---|
| [Security](security.md) | Trust model, approvals, command policy, sandboxing, where credentials live |
| [macOS credentials](macos-credentials.md) | How HitchQuill Code uses the macOS Keychain, and signing requirements |
| [Architecture](architecture.md) | How the app, daemon, CLI, Rider plugin and control plane fit together |

## Build and release

| Page | What it covers |
|---|---|
| [Building from source](building-from-source.md) | Build the workspace, the HitchQuill Code app and the Rider plugin |
| [Releasing](releasing.md) | Tag-driven GitHub releases, container images, signed in-app updates |

Contributing guidelines are in [CONTRIBUTING.md](../CONTRIBUTING.md). Report
security problems as [SECURITY.md](../SECURITY.md) describes.
