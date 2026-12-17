# Cloud tasks

A cloud task is an agent run that happens on your team server's Kubernetes
cluster instead of your computer, so it keeps going while your laptop is closed.
Each task is one Kubernetes Job. You can watch it, open a terminal in it, and
review the result as a branch when you come back.

Cloud tasks are optional and off by default. They need a control plane on
Kubernetes with remote tasks turned on ([Kubernetes](kubernetes.md#cloud-tasks)).

## Current requirements

- **Repositories on GitLab.** A task clones from and pushes to a GitLab
  repository, using your own GitLab token from the `glab` CLI, and opens a
  draft merge request when it finishes. Other Git hosts are not supported yet.
  A task can also run with no repository at all (see below).
- **Models through Databricks.** A task reaches models either with a Databricks
  sign-in of its own (made when the task starts) or through the server's model
  proxy, which uses a Databricks credential on the server. Without either, a
  task is refused.

## Starting a task

- **In a chat:** type `/cloud fix the failing tests`. The chat says which
  branch the task will push to, and the Review panel's **Cloud** tab shows it.
- **From a terminal:** `hqai cloud run "fix the failing tests" --follow` (see
  [CLI](cli.md#cloud-tasks)).
- **On a schedule:** a scheduled task set to run in the cloud (or
  `hqai schedule add ... --cloud`) runs on the server.

When something is missing (a GitLab sign-in, say), the chat says what and
offers a one-click fix.

### Where a task starts from

A pod only sees what is in the remote repository. If your checkout has
unpushed commits or uncommitted changes, HitchQuill pushes a snapshot of it to
a branch named `hitchquill/start-<id>` and the task starts from that. Your own
branch, index, working tree and stash are left untouched. New files that look
like secrets (`.env` files, keys, `credentials.json` and similar) and new files
over 5 MB are left out, and HitchQuill says so. A clean checkout on a pushed
commit is used as it is. `--no-snapshot` starts from the commit `HEAD` is on.

Snapshot branches are not deleted automatically.

### Branches

A task pushes to `hitchquill/<task id>` by default, or a name derived from the
chat's branch and the task. If your personal memory describes how you name
branches (for example "name branches {alias}-{ticket}-{summary}"), the task's
agent is asked once, before it starts, what to call its branch. The name is
used only if it is a safe, unused branch name. When the task ends it pushes its
work and opens a draft merge request.

### Tasks without a repository

A task can start from files you attach, or from nothing ("check the release
notes and summarise them"). Its answer comes back as a report
(`outputs/REPORT.md` and other files in `outputs/`).

### What goes with a task

- **Your memory:** the first 4,000 characters of `~/.hitchquill/MEMORY.md`
  (`--no-memory` sends none).
- **MCP servers:** HTTPS servers from your MCP configuration whose credential
  is a saved token or header, up to 10. Servers that run a local program, sign
  in with a browser, or are on `localhost` stay behind. In a pod nobody can
  approve a call, so only tools that read are allowed. `--no-mcp` sends none.
- **Package feed logins:** environment variables the server allows by name
  (`HITCHQUILL_REMOTE_TASKS_FORWARDED_ENV`) that are set in your environment.

All of these, and your GitLab token, travel in the task's own Kubernetes
Secret. They are never stored in the run record, logs or API responses, and
the Secret is deleted with the Job. Anything the task's agent runs can read
them, because they are in the pod: they are your own credentials, in your own
task.

## Watching and controlling a task

- The **Cloud** tab in the Review panel lists all your tasks with their
  status, activity, branch, and **Open terminal**, **Open branch** and
  **Cancel** controls. You get one notification when a task you started ends.
- `hqai cloud status ID`, `follow ID`, `logs ID [--pod]` and `cancel ID` do
  the same from a terminal.
- **Terminal:** **Open terminal** or `hqai cloud shell ID` opens a shell in the
  task's checkout, as the pod's non-root user. Only the person who started the
  task can open one. At most three per task; a terminal closes after 30
  minutes without typing and after 4 hours in any case. You need no cluster
  access: the control plane relays it.
- **Changing the model:** a running task's model can be changed from the
  Cloud tab; the task carries on with the new model.

## Budgets and limits

- `--token-budget N` and `--budget USD` (up to $10,000) cap a task. The server
  counts each model call as it happens, and when a cap or your own usage limit
  is reached, the task saves its work to its branch and stops with the reason.
  A call whose model has no price cannot be counted against a dollar budget.
- Each person may have `HITCHQUILL_REMOTE_TASKS_MAX_PER_USER` tasks queued or
  running (default 5).
- A task runs for at most `HITCHQUILL_REMOTE_TASKS_MAX_SECONDS` (default 24
  hours).
- The namespace's resource quota is what really bounds the cluster. Size it for
  the number of concurrent tasks you want.

## Profiles: what is in the pod

The `default` profile uses the image in `HITCHQUILL_REMOTE_TASKS_IMAGE`. A task
that must build or test code needs that code's tools, so it can ask for another
profile (`--profile NAME`; `hqai cloud profiles` lists them).

- `HITCHQUILL_REMOTE_TASKS_TOOLCHAIN_IMAGE` publishes a `toolchain` profile
  (the worker image from `infra/worker-tools.Dockerfile`: .NET 8 SDK, Node 22,
  Python 3, git and a C toolchain) with larger limits.
- `HITCHQUILL_REMOTE_TASKS_PROFILES` adds your own, as JSON:
  `{"name": {"image": "...", "description": "...", "memoryLimit": "8Gi", "cpuLimit": "4", "ephemeralStorageLimit": "20Gi"}}`.

The pod's root filesystem is read-only. `HOME`, package caches and `/tmp` live
in the workspace volume, which has a size limit.

## Stored sign-ins and secrets

Scheduled cloud tasks often need credentials a pod doesn't have. The server can
keep two kinds, encrypted:

- **Sign-ins:** a person signs in to Databricks once (Library, Sign-ins). The
  server keeps the login encrypted and fresh, and a task that declares it gets
  short-lived tokens and a `~/.databrickscfg` profile in the pod.
- **Secrets:** named values (or the lines of a `.env` file) for a scheduled
  task, given to the task's commands as environment variables. Values are never
  sent back to the app.

Both need `HITCHQUILL_SECRET_KEYS` on the control plane: one or more
`id:base64key` entries (32 bytes each), comma-separated. The first key seals new
values; every listed key can open them.

```sh
echo "k1:$(openssl rand -base64 32)"
```

Without a key these features answer "not set up on this server"; nothing is
ever stored in the clear. To rotate, set `HITCHQUILL_SECRET_KEYS=k2:<new>,k1:<old>`
and `HITCHQUILL_SECRET_REWRAP=true`, start the control plane (it re-wraps every
stored data key under `k2`), then remove `k1` and the flag. Losing every key
loses the stored sign-ins and secrets; people sign in and enter secrets again.

Stored Databricks sign-ins may point only at Databricks workspace hosts, plus
any you list in `HITCHQUILL_CONNECTION_HOSTS`.

## The model proxy

For tasks that bring no sign-in of their own (a script, for example), the
control plane can proxy model calls to Databricks with its own credential. The
pod is configured with the proxy as its Databricks host and the run's worker
token as its credential, so no shared model credential reaches the pod.

- The proxy accepts only a running task's worker token and forwards only
  listing, describing and invoking serving endpoints. Everything else is
  refused.
- Token usage is counted against the task's budget, and calls are recorded
  against the person who started the task.
- This is a deliberate exception to "prompts don't pass through the server":
  prompts for these tasks pass through the control plane's memory (they are
  not stored).

Set `HITCHQUILL_MODEL_PROXY_DATABRICKS_HOST` and either
`HITCHQUILL_MODEL_PROXY_DATABRICKS_TOKEN` or
`HITCHQUILL_MODEL_PROXY_DATABRICKS_CLIENT_ID` and
`HITCHQUILL_MODEL_PROXY_DATABRICKS_CLIENT_SECRET`. Without a host the proxy is
unavailable. `HITCHQUILL_REMOTE_TASKS_MODEL_PROXY=false` turns it off.

## Server settings

The Helm chart sets the first group for you when `remoteTasks.enabled` is on.

| Variable | Default | Purpose |
|---|---|---|
| `HITCHQUILL_REMOTE_TASKS_ENABLED` | | `true` turns cloud tasks on |
| `HITCHQUILL_REMOTE_TASKS_NAMESPACE` | | Namespace for task Jobs (the chart uses the release's namespace) |
| `HITCHQUILL_REMOTE_TASKS_IMAGE` | | Image for the `default` profile |
| `HITCHQUILL_REMOTE_TASKS_API_URL` | | Where pods reach the control plane |
| `HITCHQUILL_REMOTE_TASKS_SERVICE_ACCOUNT` | `hitchquill-worker` | Service account for task pods |
| `HITCHQUILL_REMOTE_TASKS_MAX_PER_USER` | `5` | Tasks per person, queued or running |
| `HITCHQUILL_REMOTE_TASKS_ALLOW_COMMANDS` | `false` | Let tasks run commands |
| `HITCHQUILL_REMOTE_TASKS_MAX_SECONDS` | 86400 | Job deadline |
| `HITCHQUILL_REMOTE_TASKS_TTL_SECONDS` | 3600 | How long finished Jobs are kept |
| `HITCHQUILL_REMOTE_TASKS_CPU_REQUEST`, `_CPU_LIMIT` | `500m`, `2` | Pod CPU |
| `HITCHQUILL_REMOTE_TASKS_MEMORY_REQUEST`, `_MEMORY_LIMIT` | `1Gi`, `4Gi` | Pod memory |
| `HITCHQUILL_REMOTE_TASKS_STORAGE_LIMIT` | `10Gi` | Workspace volume size |
| `HITCHQUILL_REMOTE_TASKS_RUNTIME_CLASS` | | A RuntimeClass for stronger isolation (for example gVisor) |
| `HITCHQUILL_REMOTE_TASKS_NODE_SELECTOR`, `_TOLERATIONS` | | JSON node selector and tolerations for task pods |
| `HITCHQUILL_REMOTE_TASKS_IMAGE_PULL_SECRET` | | Pull secret for private task images |
| `HITCHQUILL_REMOTE_TASKS_PROFILES`, `_TOOLCHAIN_IMAGE` | | Extra profiles, above |
| `HITCHQUILL_REMOTE_TASKS_FORWARDED_ENV` | none | Comma-separated variable names a task may bring |
| `HITCHQUILL_REMOTE_TASKS_GIT_HOSTS` | the GitLab update host | Comma-separated Git hosts tasks may clone from |
| `HITCHQUILL_REMOTE_TASKS_GIT_TOKEN` | | Optional shared Git token; people normally bring their own |
| `HITCHQUILL_REMOTE_TASKS_LINGER_SECONDS` | 0 | Keep a finished pod up this long for its terminal (at most 3600) |
| `HITCHQUILL_REMOTE_TASKS_EXTRA_CA_FILE` | | A private CA file inside the image |
| `HITCHQUILL_REMOTE_TASKS_MODEL_PROXY` | on | `false` turns the model proxy off |
| `HITCHQUILL_MODEL_PROXY_DATABRICKS_*` | | Model proxy upstream, above |
| `HITCHQUILL_SECRET_KEYS`, `HITCHQUILL_SECRET_REWRAP` | | Stored sign-ins and secrets, above |

### Running tasks in another cluster

The control plane can launch tasks in a different cluster from the one it runs
in:

| Variable | Purpose |
|---|---|
| `HITCHQUILL_REMOTE_TASKS_CLUSTER_SERVER` | That cluster's API server (https) |
| `HITCHQUILL_REMOTE_TASKS_CLUSTER_TOKEN` | A service account token there |
| `HITCHQUILL_REMOTE_TASKS_CLUSTER_CA` | Its CA, PEM or base64 PEM (optional for a publicly trusted endpoint) |
| `HITCHQUILL_REMOTE_TASKS_CLUSTER_NAMESPACE` | Namespace there |
| `HITCHQUILL_REMOTE_TASKS_CLUSTER_API_URL` | The control plane's address as that cluster's pods reach it |
| `HITCHQUILL_REMOTE_TASKS_REMOTE_CLUSTER_ONLY` | `true` never falls back to the local cluster |

Give the service account in the other cluster the same Role the chart creates
(see [Kubernetes](kubernetes.md#cloud-tasks)), and apply an equivalent
NetworkPolicy there.

## Security notes

- The control plane is the only component that talks to the Kubernetes API.
  The app holds no kubeconfig, and pods accept no inbound connections.
- Each task's pod gets its own Secret and a worker token that is good only for
  that run's routes, and only while it runs.
- A task can do no more than the person who started it could with the
  credentials they sent. Repository code it runs is treated as untrusted: no
  cluster permissions, a restrictive network policy, a read-only root
  filesystem and a non-root user.
