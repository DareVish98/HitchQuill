# Model providers

HitchQuill talks to models through one of three provider kinds, set by
`hitchquill.provider.kind`:

| Kind | Use it for |
|---|---|
| `local` (default) | A model server on this computer: Ollama, LM Studio, vLLM, llama.cpp, or another OpenAI-compatible server |
| `openai-compatible` | Any hosted API that speaks the OpenAI Chat Completions protocol |
| `databricks` | Model serving endpoints in a Databricks workspace |

Set the provider up with **HitchQuill: Set Up Provider** (or **HitchQuill:
Configure Local Model Provider**), then run **HitchQuill: Test Provider
Connection**. The connection test makes a few small requests: it lists models,
sends an ordinary chat, a streamed chat, and a forced function call that does
nothing. It reports chat, streaming and tool support separately, because a
server can be reachable while a model cannot call tools. **HitchQuill: Provider
Health and Capabilities** shows the result again, and **HitchQuill: Inspect
Provider Data Boundary** shows where requests go.

Keys and sign-ins are kept in the operating system's credential store, never in
settings files or `.env`. Don't put credentials in a URL.

## Local model servers

HitchQuill connects to a server that is already running. It does not bundle,
download or install models or model runtimes. Start the server and load a
model first, then pick the server in HitchQuill. The built-in presets
(`hitchquill.provider.localServer`) are:

| Preset | Default address |
|---|---|
| `ollama` | `http://127.0.0.1:11434/v1` |
| `lm-studio` | `http://127.0.0.1:1234/v1` |
| `vllm` | `http://127.0.0.1:8000/v1` |
| `llama-cpp` | `http://127.0.0.1:8080/v1` |
| `openai-compatible` | `http://127.0.0.1:8000/v1` |

Change the address with `hitchquill.provider.baseUrl`. Ollama models are listed
from `/api/tags`; other servers from `/models` under the base URL. An API key is
optional; set one with **HitchQuill: Set Provider API Key**.

**Loopback only, unless you say otherwise.** A local profile accepts only
`localhost`, `127.0.0.1` and `::1`. To use a server on your network, in a
container or VM, turn on `hitchquill.provider.allowExternal`. Treat that
server as a remote service: code, prompts and tool results cross the network.
Prefer TLS and authentication, and don't bind a model server to `0.0.0.0`
unless access to it is restricted.

**Choosing a model.** Tool calling depends on the model and its chat template,
not only on the server. Use a coding or instruction model whose context window
fits what you plan to send, and re-run the connection test after changing
models or templates. If the server reports the wrong limits, override them with
`hitchquill.provider.manualContextWindow` and
`hitchquill.provider.manualOutputLimit`.

## OpenAI-compatible APIs

Set `hitchquill.provider.kind` to `openai-compatible`,
`hitchquill.provider.baseUrl` to the API's base URL (ending in `/v1` for most
services), and the key with **HitchQuill: Set Provider API Key**. The key is
sent as `Authorization: Bearer <key>`. Models are discovered from the API's
model list.

HitchQuill has no separate adapter for Anthropic's native Messages API. To use
Claude models, point HitchQuill at an endpoint that serves them through the
OpenAI Chat Completions protocol (a gateway you run, a hosted router, or
Databricks, below).

## Databricks

HitchQuill can use the chat endpoints in a Databricks workspace's model
serving, including the Databricks-hosted foundation models (the endpoints
named `databricks-*`, such as Claude, GPT and Llama models, depending on
what your workspace offers).

### Sign in

1. Set `hitchquill.provider.kind` to `databricks` and
   `hitchquill.provider.databricksHost` to your workspace, for example
   `https://my-workspace.cloud.databricks.com`.
2. Choose how to authenticate with `hitchquill.provider.databricksAuth`:

   | Value | How |
   |---|---|
   | `oauth-user` | **HitchQuill: Sign in with Databricks** opens the browser once. HitchQuill keeps the refresh token in the credential store |
   | `cli` | Uses a Databricks CLI profile (`hitchquill.provider.databricksCliProfile`, default `DEFAULT`). Sign it in with `databricks auth login --host <workspace> --profile <name>` |
   | `pat` | A personal access token, set with **HitchQuill: Set Provider API Key** |
   | `oauth-m2m` | A service principal: `hitchquill.provider.databricksClientId`, and the secret set with **HitchQuill: Set Databricks OAuth Client Secret** |

3. Run **HitchQuill: Test Provider Connection** and pick a model.

### Which endpoints are listed

By default HitchQuill lists only endpoints that are ready, are chat endpoints,
and whose names start with `databricks-`, which matches the Databricks-hosted
foundation models. Change the filters to fit how your workspace names and tags
its endpoints:

| Setting | Default | Meaning |
|---|---|---|
| `hitchquill.provider.databricksEndpointPrefix` | `databricks-` | Only list endpoints whose names start with this. Empty lists every endpoint |
| `hitchquill.provider.databricksEndpointTask` | `llm/v1/chat` | Only list endpoints with this task. Empty turns the filter off |
| `hitchquill.provider.databricksEndpointTagKey` | empty | Only list endpoints that carry this tag |
| `hitchquill.provider.databricksEndpointTagValue` | empty | ...with this value |
| `hitchquill.provider.databricksOnlyReadyEndpoints` | `true` | Hide endpoints that are not `READY` |
| `hitchquill.provider.databricksApiSurface` | `serving-endpoints` | Which OpenAI-compatible surface to call: `serving-endpoints` or `unity-ai-gateway` |
| `hitchquill.provider.databricksReasoningEffortModels` | `[]` | Overrides for reasoning endpoints. HitchQuill normally probes a model's supported effort levels itself and caches them |

### Cost estimates from your own tables (optional)

HitchQuill estimates cost from built-in list prices. If your workspace keeps
its own rate or cost tables in Unity Catalog, name them and HitchQuill reads
them through a SQL warehouse. None of these exist by default; leave them empty
and the lookup is off.

| Setting | Table contents |
|---|---|
| `hitchquill.provider.databricksSqlWarehouseId` | The SQL warehouse used for these queries |
| `hitchquill.provider.databricksCostHistoryTable` | Dated per-model rates: `model_name`, `service_tier`, `context_length`, `request_date`, and input, cached input, cache write and output cost per million tokens |
| `hitchquill.provider.databricksModelPricingTable` | Undated rates by model pattern: `model_pattern`, `service_tier`, input, cache read, cache write and output per million tokens, `priority` |
| `hitchquill.provider.databricksRequestCostTable` | The calculated cost of each request: `databricks_request_id`, `model_name`, `service_tier`, `total_cost` and token counts |

Table names are `catalog.schema.table`; anything else is ignored.

## Running the daemon directly

The app passes these settings to the daemon as environment variables. When you
run the daemon yourself (for scripts or development), set them directly:

```sh
# A local Ollama model
HITCHQUILL_PROVIDER=local \
HITCHQUILL_LOCAL_SERVER=ollama \
HITCHQUILL_MODEL=qwen2.5-coder \
corepack pnpm --filter @hitchquill/daemon start

# An OpenAI-compatible API
HITCHQUILL_PROVIDER=openai-compatible \
HITCHQUILL_OPENAI_BASE_URL=https://api.example.com/v1 \
HITCHQUILL_OPENAI_API_KEY=... \
HITCHQUILL_MODEL=some-model \
corepack pnpm --filter @hitchquill/daemon start

# Databricks with a CLI profile
HITCHQUILL_PROVIDER=databricks \
DATABRICKS_HOST=https://my-workspace.cloud.databricks.com \
DATABRICKS_CONFIG_PROFILE=DEFAULT \
corepack pnpm --filter @hitchquill/daemon start
```

For Databricks the daemon takes, in order of preference,
`HITCHQUILL_DATABRICKS_TOKEN_FILE`, `DATABRICKS_TOKEN`,
`DATABRICKS_REFRESH_TOKEN`, `DATABRICKS_CLIENT_ID` with
`DATABRICKS_CLIENT_SECRET` (scope `DATABRICKS_OAUTH_SCOPE`, default
`all-apis`), or `DATABRICKS_CONFIG_PROFILE`. `DATABRICKS_API_MODE` and
`DATABRICKS_OPENAI_BASE_URL` select the API surface, and
`HITCHQUILL_DATABRICKS_ENDPOINT_PREFIX`, `_ENDPOINT_TASK`,
`_ENDPOINT_TAG_KEY`, `_ENDPOINT_TAG_VALUE` and `_ONLY_READY_ENDPOINTS` match
the filters above. See [Configuration](configuration.md) for the rest.

Environment variables are the caller's responsibility: prefer a secret manager
to typing keys into a shell.

## Choosing models automatically

`hitchquill.modelSelection` set to `auto` lets HitchQuill pick a model for each
request from the models your provider lists, using weighted model-family
preferences per kind of work (`hitchquill.autoModel.preferences`) and,
optionally, a small classifier model (`hitchquill.autoModel.sortWithModel`).
**HitchQuill: Configure Auto** or `hqai auto edit` sets this up. Side work
(chat titles, summaries, commit messages) uses `hitchquill.models.utility`, or
the cheapest listed model when that is empty. Sub-agents can use their own
model through `hitchquill.subagents.model` or
`hitchquill.subagents.modelPolicy`.
