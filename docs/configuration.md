# Configuration

HitchQuill Code is configured through ordinary editor settings under
`hitchquill.*` (open **Settings** and search for "HitchQuill"). The app passes
what the daemon needs to it as `HITCHQUILL_*` environment variables, so the CLI
and a hand-run daemon use the same variables. Server settings are in
[Self-hosting](self-hosting.md#configuration-reference).

Secrets never go in settings or environment files. Use the HitchQuill commands
that store keys in the operating system's credential store.

## App settings

The full list, with descriptions, is in the Settings UI and in
`apps/hitchquill-code/extension/package.json` (`contributes.configuration`).
These are the ones most people touch.

### Provider and models

| Setting | Default | Purpose |
|---|---|---|
| `hitchquill.provider.kind` | `local` | `local`, `openai-compatible` or `databricks` |
| `hitchquill.provider.baseUrl` | `http://127.0.0.1:11434/v1` | OpenAI-compatible base URL |
| `hitchquill.provider.localServer` | `ollama` | `ollama`, `lm-studio`, `vllm`, `llama-cpp`, `openai-compatible` |
| `hitchquill.provider.allowExternal` | `false` | Let a local profile use a non-loopback host |
| `hitchquill.provider.databricks*` | | Databricks host, sign-in and endpoint filters; see [Model providers](model-providers.md#databricks) |
| `hitchquill.provider.manualContextWindow`, `manualOutputLimit` | `0` | Override a model's reported limits (0 uses what the provider reports) |
| `hitchquill.model` | `qwen2.5-coder` | Model used when selection is manual |
| `hitchquill.defaultModel`, `hitchquill.defaultEffort` | empty | What new chats start on; set from a chat's model menu with **Make default** |
| `hitchquill.modelSelection` | `manual` | `auto` picks a model per request; see `hitchquill.autoModel.*` |
| `hitchquill.models.utility` | empty | Cheap model for titles, summaries and commit messages |
| `hitchquill.subagents.model`, `hitchquill.subagents.modelPolicy` | | Models for sub-agents |
| `hitchquill.cloudTask.model` | empty | Model for cloud tasks (empty: the chat's model) |
| `hitchquill.harness.default` | `native` | `native` or `opencode`; `hitchquill.opencode.*` configures OpenCode |

### Chats and permissions

| Setting | Default | Purpose |
|---|---|---|
| `hitchquill.defaultPermissionMode` | `review` | `review`, `acceptEdits`, `sandbox`, `allowlist`, `unrestricted`. User settings only |
| `hitchquill.commandExecutionPolicy` | `always-ask` | `always-ask`, `sandbox`, `always-run`; see [Security](security.md#command-policy) |
| `hitchquill.chat.worktreeDefault` | `new` | `new` gives code-changing chats their own worktree; `shared` works in the open folder |
| `hitchquill.chat.branchPrefix` | `hitchquill/` | Prefix for branches HitchQuill creates |
| `hitchquill.chat.thinking` | `folded` | How much model reasoning is shown |
| `hitchquill.computerUse.grantMinutes` | `30` | How long an allowed app or browser tab stays allowed |
| `hitchquill.computerUse.trustedHosts` | `[]` | Private sites (for example `*.example.org`) to treat like public sites |
| `hitchquill.unattended.enabled` | `false` | Allow approved runs to continue unattended and keep the machine awake |
| `hitchquill.localHistoryRetentionDays` | `0` | Delete local chats not updated in this many days (0 keeps them) |
| `hitchquill.cleanup.taskFolderDays` | `14` | Remove finished task folders after this many days |

### Context and cost

| Setting | Default | Purpose |
|---|---|---|
| `hitchquill.context.strategy` | `auto` | Compaction: `auto`, `manual` or `off` |
| `hitchquill.context.compactionThresholdPercent` | `65` | When to compact, as a percent of the model's input window |
| `hitchquill.context.tokenBudget` | `16000` | Automatically found workspace context per prompt |
| `hitchquill.context.allowProviderSummaries` | `false` | Allow the provider to summarise transcripts during compaction |
| `hitchquill.cost.runBudgetUsd` | `10` | Soft warning per run, in US dollars (0 turns it off) |
| `hitchquill.cost.chatBudgetUsd` | `0` | Spend limit per chat (0: none) |
| `hitchquill.cost.stopAtBudgetMultiple` | `0` | Stop a run at this multiple of the run budget (0: never) |

### Server, updates and appearance

| Setting | Default | Purpose |
|---|---|---|
| `hitchquill.artifacts.serverUrl` | empty | Your team server. Empty means working on your own |
| `hitchquill.login.required` | `false` | Require sign-in at launch (set in an organisation's build) |
| `hitchquill.plugins.marketplaces` | `[]` | Plugin marketplaces: `{ name, source, ref }` Git repositories |
| `hitchquill.updates.enabled` | `true` | Check for updates (never installed without confirmation) |
| `hitchquill.updates.endpoint` | empty | Update source: a server's update proxy, or `github:<owner>/<repo>` |
| `hitchquill.updates.channel` | `stable` | `stable`, `beta` or `nightly` |
| `hitchquill.updates.trustedKeys` | `[]` | Ed25519 public keys that sign update manifests |
| `hitchquill.notifications.style` | `quiet` | `quiet`, `popups` or `off` |
| `hitchquill.theme.accent`, `hitchquill.theme.grey` | `indigo`, `charcoal` | Colours of the HitchQuill themes |
| `hitchquill.inlineCompletion.enabled` | `false` | Opt-in inline completions |

## Environment variables

These are read by the daemon. The app sets most of them from the settings
above; set them yourself when you run the daemon or CLI directly, or to change
behaviour that has no setting.

| Variable | Purpose |
|---|---|
| `HITCHQUILL_PROVIDER` | `local`, `openai-compatible` or `databricks` |
| `HITCHQUILL_LOCAL_SERVER`, `HITCHQUILL_LOCAL_ALLOW_EXTERNAL` | Local server preset, and allowing a non-loopback host |
| `HITCHQUILL_OPENAI_BASE_URL`, `HITCHQUILL_OPENAI_API_KEY` | OpenAI-compatible endpoint and key |
| `HITCHQUILL_MODEL` | Default model |
| `HITCHQUILL_MODEL_CONTEXT_WINDOW`, `HITCHQUILL_MODEL_OUTPUT_LIMIT` | Override a model's limits |
| `DATABRICKS_HOST`, `DATABRICKS_CONFIG_PROFILE`, `DATABRICKS_TOKEN`, `DATABRICKS_CLIENT_ID`, `DATABRICKS_CLIENT_SECRET` | Databricks; see [Model providers](model-providers.md#running-the-daemon-directly) |
| `HITCHQUILL_DEFAULT_HARNESS` | `native` or `opencode` |
| `HITCHQUILL_WEB_SEARCH` | Web search backend: `brave`, `searxng`, `duckduckgo` or `off`. Unset: Brave when a key is set, else SearXNG when a URL is set, else DuckDuckGo |
| `BRAVE_SEARCH_API_KEY` | Brave Search API key |
| `HITCHQUILL_SEARXNG_URL` | A SearXNG server you run (JSON output enabled) |
| `HITCHQUILL_MARKETPLACES` | Plugin marketplaces as JSON, overriding the setting |
| `HITCHQUILL_ARTIFACT_SERVER_URL`, `HITCHQUILL_ARTIFACT_SERVER_TOKEN` | Team server and a token for publishing from CLI or CI (the token is removed from the daemon's environment after start) |
| `HITCHQUILL_APP_INPUT` | `off` turns off clicking and typing in other apps |
| `HITCHQUILL_ALLOW_DEPRECATED_MACOS_SANDBOX` | `true` allows the deprecated `sandbox-exec` backend on macOS |
| `HITCHQUILL_USAGE_RECONCILE` | `off` stops the app checking its usage against the team server |
| `HITCHQUILL_STATE_HOME` | Where `.hitchquill` state lives (default: your home folder) |
| `HITCHQUILL_DAEMON_COMMAND` | (CLI) the daemon to run |
| `HITCHQUILL_API_URL`, `HITCHQUILL_API_TOKEN` | (CLI) a team server for cloud tasks and remote runs |
| `NODE_EXTRA_CA_CERTS` | A private CA's certificate, if your server or provider uses one |

The app also turns on the operating system's certificate store for the daemon
(`NODE_USE_SYSTEM_CA=1`), so a certificate your browser trusts usually works
without extra setup.

## Files HitchQuill reads

| Path | What it is |
|---|---|
| `~/.hitchquill/MEMORY.md` | Your personal rules |
| `~/.hitchquill/mcp.json` | Your MCP servers |
| `~/.hitchquill/skills/` | Your skills |
| `AGENTS.md`, `CLAUDE.md`, `.hitchquill/rules/*.md` | Repository rules |
| `.hitchquill/knowledge.json` | Repository knowledge manifest |
| `.hitchquill/skills/`, `.hitchquill/agents/` | Repository skills and agent definitions |
| `.vscode/mcp.json`, `.cursor/mcp.json` | Repository MCP servers |
| `.hitchquill/artifacts.json` | Which workspace files are published where |

## Building the app with your own defaults

An organisation can ship HitchQuill Code with its own defaults without forking
this repository. The default settings are in
`apps/hitchquill-code/extension/config.json` and the product identity in
`apps/hitchquill-code/product.json`. Keep your own copies in a separate folder:

```text
my-hitchquill-distribution/
  config.json    # for example server URL, "hitchquill.login.required": true, provider
  product.json   # for example update endpoint, trusted link domains
```

Build with `HITCHQUILL_DISTRIBUTION_DIR=/path/to/my-hitchquill-distribution`.
Each file there is merged over the shipped one when the editor is staged
(`scripts/code-oss-stage.mjs`). Settings from `config.json` are written to a
person's settings on first launch only where they have none.
