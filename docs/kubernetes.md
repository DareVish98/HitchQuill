# Kubernetes

`infra/helm/hitchquill` is a starting-point Helm chart for the control plane,
and optionally for [cloud tasks](remote-tasks.md). Read
[Self-hosting](self-hosting.md) first: the configuration is the same, only the
packaging differs.

## What the chart deploys

- The control plane: a Deployment (2 replicas by default, spread across nodes),
  a Service on port 4310, a PodDisruptionBudget and, when
  `autoscaling.enabled`, a HorizontalPodAutoscaler. Pods run as non-root with a
  read-only root filesystem and all capabilities dropped. Probes use `/health`
  and `/health/live`.
- Optionally an `ExternalSecret` that fills the runtime Secret from your secret
  store (needs the External Secrets Operator).
- With `remoteTasks.enabled`, the worker service account, a Role and
  RoleBinding for the control plane, and a NetworkPolicy for task pods.

It does **not** deploy PostgreSQL, object storage, the admin site
(`ghcr.io/darevish98/hitchquill-admin`, port 4320) or an ingress. Bring your
own, and route paths the way `infra/self-host/Caddyfile` does: `/health`,
`/install`, `/download*`, `/auth*`, `/v1*` and `/artifact*` to the control
plane, `/api/*` to the control plane with the `/api` prefix removed, and
everything else to the admin site.

## Install

```sh
kubectl create namespace hitchquill
kubectl -n hitchquill create secret generic hitchquill-runtime-secrets \
  --from-literal=DATABASE_URL='postgres://...' \
  --from-literal=HITCHQUILL_COOKIE_ENCRYPTION_KEY="$(openssl rand -base64 32)" \
  --from-literal=HITCHQUILL_SECRET_KEYS="k1:$(openssl rand -base64 32)" \
  --from-literal=HITCHQUILL_OIDC_CLIENT_ID=... \
  --from-literal=HITCHQUILL_OIDC_CLIENT_SECRET=...
helm install hitchquill infra/helm/hitchquill -n hitchquill -f my-values.yaml
```

In `my-values.yaml`, set `config.oidcIssuer` to your provider's issuer and the
`config.oidcRedirectUri` / `config.oidcLogoutRedirectUri` addresses. For
Microsoft Entra, leave `config.oidcIssuer` empty and put
`HITCHQUILL_ENTRA_TENANT_ID`, `HITCHQUILL_ENTRA_CLIENT_ID` and
`HITCHQUILL_ENTRA_CLIENT_SECRET` in the Secret instead of the two OIDC keys.

Prefer your secret manager (or `externalSecret.enabled`) to typing secrets on a
command line. Never put secrets in a values file.

### The runtime Secret

The Deployment reads these keys from the Secret named by
`secretRefs.runtime` (default `hitchquill-runtime-secrets`). Only the first two
must exist; the rest are optional, and the control plane says at start-up which
key its configuration still needs:

| Key | Purpose |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string (required) |
| `HITCHQUILL_COOKIE_ENCRYPTION_KEY` | 32-byte base64 key for sessions and tokens (required) |
| `HITCHQUILL_SECRET_KEYS` | Keys that encrypt stored sign-ins and task secrets (see [Self-hosting](self-hosting.md)) |
| `HITCHQUILL_OIDC_CLIENT_ID`, `HITCHQUILL_OIDC_CLIENT_SECRET` | Sign-in with any OpenID Connect provider |
| `HITCHQUILL_ENTRA_TENANT_ID`, `HITCHQUILL_ENTRA_CLIENT_ID`, `HITCHQUILL_ENTRA_CLIENT_SECRET` | Sign-in with Microsoft Entra instead |
| `HITCHQUILL_UPDATE_GITLAB_TOKEN` (name set by `secretRefs.updateGitlabTokenKey`) | Token for a GitLab update source, only if you use one |

With `externalSecret.enabled`, an ExternalSecret copies every property stored
at `externalSecret.remoteKey`, in the store named by
`externalSecret.secretStoreRef`, into the Secret.

Other control-plane variables from the
[configuration reference](self-hosting.md#configuration-reference) can be added
to the Deployment's environment the same way.

### Values

| Value | Default | Purpose |
|---|---|---|
| `image.repository`, `image.tag` | `ghcr.io/darevish98/hitchquill-control-plane`, `0.1.0` | Control-plane image |
| `replicaCount`, `autoscaling.*` | 2; 2 to 8 at 70% CPU | Scaling |
| `config.oidcIssuer`, `oidcAudience` | empty | Your OpenID Connect issuer and (optional) audience; empty for Entra |
| `config.oidcRedirectUri`, `oidcLogoutRedirectUri`, `oidcScopes` | placeholders | Sign-in addresses and scopes (see [Self-hosting](self-hosting.md#sign-in)) |
| `config.oidcGroupRoleMap`, `config.oidcGroupTeamMap` | `{}` | Groups to roles and teams |
| `config.sessionTtlSeconds` | `28800` | Session lifetime |
| `config.budget*` | | Budget approval settings |
| `config.usageRetentionDays` | `400` | Usage retention |
| `config.databasePoolSize` | `8` | Connections per pod |
| `config.update*` | empty | App update source (GitLab or static) |
| `resources` | 100m/128Mi requests, 500m/512Mi limits | Raise the memory limit if people publish large artifacts |
| `remoteTasks.*` | off | Cloud tasks, below |

Migrations run at startup only when `HITCHQUILL_MIGRATE_ON_START=true`. The
chart does not set it; either add it, or run `node dist/index.mjs migrate` in
the control-plane image as a Job before each upgrade.

## Cloud tasks

Cloud tasks run as Kubernetes Jobs in the release's namespace. Turn them on in
your values:

```yaml
remoteTasks:
  enabled: true
  image: ghcr.io/darevish98/hitchquill-worker:<version>
  maxPerUser: 3
  allowCommands: false
  blockedCidrs:
    - 10.0.0.0/8      # your pod, service and node ranges
```

| Value | Purpose |
|---|---|
| `remoteTasks.image` | The worker image, built from `infra/worker-tools.Dockerfile` (.NET 8 SDK, Node 22, Python 3, git and a C toolchain). Pin a version |
| `remoteTasks.apiUrl` | Where task pods reach the control plane. Defaults to the in-cluster Service |
| `remoteTasks.workerServiceAccount` | Service account for task pods (`hitchquill-worker`). It has no permissions and no mounted token |
| `remoteTasks.maxPerUser` | Tasks one person may have queued or running |
| `remoteTasks.allowCommands` | Let tasks run commands (builds, tests) as well as edit files |
| `remoteTasks.blockedCidrs` | Address ranges task pods may not reach. List your cluster's pod, service and node ranges so tasks cannot reach other workloads |

What the chart grants:

- **The control plane's Role**: create, get and delete Jobs; create, patch and
  delete Secrets (no get or list, so it never reads another run's credentials
  back); get and list pods; and `pods/exec`, used only to open a terminal on a
  task's pod for the person who started it.
- **The worker NetworkPolicy**: no inbound traffic; outbound DNS to
  `kube-system`, the control plane on 4310, and HTTPS (443) anywhere except
  the cloud metadata range `169.254.0.0/16` and `blockedCidrs`.

The control plane also needs `HITCHQUILL_SECRET_KEYS` for stored sign-ins and
secrets, and a way for tasks to reach a model. See
[Cloud tasks](remote-tasks.md#server-settings) for every setting, including
running tasks in a different cluster.

### Private certificate authorities

If task pods call services behind a private CA, put its PEM file in
`infra/certs/` before building the images. The images copy it to
`/usr/local/share/hitchquill/`; set `HITCHQUILL_REMOTE_TASKS_EXTRA_CA_FILE` to
the copied path. See [`infra/certs`](../infra/certs/README.md).

## Cloud workspaces

A cloud workspace is a person's own pod and volume running HitchQuill on the
server, so the web app at `/app/` works with their computer off
([design](design/cloud-workspace.md)). Workspaces need cloud tasks: they run
in the same namespace, as the same `hitchquill-worker` service account, with
the same hardening, and their pods carry the worker label, so the worker
NetworkPolicy above covers them. Off by default.

```yaml
workspaces:
  enabled: true
  image: ghcr.io/darevish98/hitchquill-workspace:<version>
  users: []          # empty: everyone; or emails / user ids for a pilot
  maxRunning: 20
  storage: 10Gi
```

| Value | Variable | Default | Purpose |
|---|---|---|---|
| `workspaces.enabled` | `HITCHQUILL_WORKSPACES_ENABLED` | off | The feature flag |
| `workspaces.users` | `HITCHQUILL_WORKSPACES_USERS` | everyone | Comma-separated emails or user ids allowed a workspace |
| `workspaces.image` | `HITCHQUILL_WORKSPACES_IMAGE` | the `toolchain` profile's image, else the task image | Must contain `/app/hitchquill/headless.mjs` |
| `workspaces.maxRunning` | `HITCHQUILL_WORKSPACES_MAX_RUNNING` | 20 | Workspaces starting or running at once; past it, a start answers "the server is full" |
| `workspaces.storage` | `HITCHQUILL_WORKSPACES_STORAGE` | 10Gi | Each person's volume |
| `workspaces.storageClass` | `HITCHQUILL_WORKSPACES_STORAGE_CLASS` | the cluster's default | Storage class of the volumes |
| `workspaces.idleMinutes` | `HITCHQUILL_WORKSPACES_IDLE_MINUTES` | 30 | Stop a workspace not busy and not used this long (an open tab alone does not count) |
| `workspaces.maxHours` | `HITCHQUILL_WORKSPACES_MAX_HOURS` | 12 | Stop any workspace after this long |
| `workspaces.cpuRequest`, `cpuLimit` | `HITCHQUILL_WORKSPACES_CPU_REQUEST`, `_CPU_LIMIT` | 500m, 2 | Pod CPU |
| `workspaces.memoryRequest`, `memoryLimit` | `HITCHQUILL_WORKSPACES_MEMORY_REQUEST`, `_MEMORY_LIMIT` | 2Gi, 6Gi | Pod memory |
| `workspaces.gitlabOauth.clientId` | `HITCHQUILL_GITLAB_OAUTH_CLIENT_ID` | | GitLab OAuth application for "Connect GitLab" in the browser |
| (runtime Secret) | `HITCHQUILL_GITLAB_OAUTH_CLIENT_SECRET` | | Its secret |
| `workspaces.gitlabOauth.baseUrl` | `HITCHQUILL_GITLAB_OAUTH_BASE_URL` | the first Git host | The GitLab it signs in to |
| | `HITCHQUILL_GITLAB_OAUTH_REDIRECT_URI` | `<public url>/api/v1/web/oauth/gitlab/callback` | Register this as the application's redirect |

The chart's Role also lets the control plane create, get and delete
PersistentVolumeClaims and delete pods. Size the namespace's
resource quota for `maxRunning` workspaces (each requests `cpuRequest` and
`memoryRequest`) beside your tasks, and add a `requests.storage` quota for the
volumes.

What the control plane does:

- **Start** (`POST /v1/web/workspace/start`): makes the person's volume on
  first use, a Secret with a token for this start only, and a Job. The pod
  dials the relay as the person's "Cloud" computer.
- **Token**: `hitchquill-ws.…` acts as the person with a client token's scopes
  (no admin), plus the pod's heartbeat, its Git token and the model proxy. It
  stops working the moment the workspace stops.
- **Stop**: when asked, after `idleMinutes` without use, after `maxHours`, or
  when its pod has gone. The Job, its Secret and its token go; the volume stays.
- **Git**: the pod's credential helper asks `GET /v1/workspace/git-token` for a
  current token from the person's GitLab sign-in on the server (Library,
  Sign-ins: OAuth, or a pasted personal access token). Nothing Git-related is
  kept in the pod.
