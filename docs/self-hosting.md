# Self-hosting a team server

The server is optional. Run one when a team wants shared sign-in, usage and
budgets, an admin site, published artifacts, a connector catalog, or cloud
tasks. Each person's agent still runs on their own computer and calls the model
provider directly; prompts don't pass through the server (cloud tasks are the
exception, see [Cloud tasks](remote-tasks.md)).

| You want                             | Use                                                             |
| ------------------------------------ | --------------------------------------------------------------- |
| A server for a team, on one machine  | Docker Compose (`infra/self-host`), this page                   |
| A cluster deployment, or cloud tasks | Helm (`infra/helm/hitchquill`), see [Kubernetes](kubernetes.md) |

## What the server is made of

| Component                                                                                   | Image                                                                            | Port |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ---- |
| Control plane: sign-in, API, usage, prices, routing, catalog, artifacts, updates, installer | `ghcr.io/darevish98/hitchquill-control-plane` (`infra/control-plane.Dockerfile`) | 4310 |
| Admin site: Usage, Artifacts and the Admin section                                          | `ghcr.io/darevish98/hitchquill-admin` (`infra/admin.Dockerfile`)                 | 4320 |
| PostgreSQL                                                                                  | `postgres:17-alpine`                                                             | 5432 |
| S3-compatible storage for artifact files (optional)                                         | MinIO, or any S3 service                                                         | 9000 |
| Cloud task worker (Kubernetes only)                                                         | `ghcr.io/darevish98/hitchquill-worker` (`infra/worker-tools.Dockerfile`)         |      |

The release workflow publishes the images for each version tag (see
[Releasing](releasing.md)). You can also build them from a checkout.

## Docker Compose on one machine

`infra/self-host` runs Caddy (HTTPS with an automatic Let's Encrypt
certificate), the control plane, the admin site, PostgreSQL and MinIO.

You need:

- a machine with Docker and Docker Compose;
- a hostname whose DNS points at the machine, with ports 80 and 443 reachable
  (for the certificate);
- an OpenID Connect provider for sign-in.

### 1. Register HitchQuill with your sign-in provider

Create a confidential web application (client) in your identity provider:

- redirect URI: `https://<your-hostname>/auth/callback`
- post-logout redirect URI: `https://<your-hostname>/`
- grant type: authorization code (HitchQuill uses PKCE)
- scopes: `openid profile email offline_access`

Note the issuer URL, client ID and client secret. Any standard OIDC provider
works, for example Keycloak, Authentik, Auth0, Okta or Google. For Microsoft
Entra ID, see [Microsoft Entra ID](#microsoft-entra-id) below.

### 2. Configure

```sh
cd infra/self-host
cp .env.example .env
```

Fill in `.env`:

| Variable                                                                               | Value                                                                                                         |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `HITCHQUILL_HOSTNAME`                                                                  | The public hostname, for example `hitchquill.example.com`                                                     |
| `POSTGRES_PASSWORD`                                                                    | A random secret (`openssl rand -base64 32`)                                                                   |
| `MINIO_PASSWORD`                                                                       | A random secret                                                                                               |
| `HITCHQUILL_COOKIE_ENCRYPTION_KEY`                                                     | A random 32-byte key, base64 (`openssl rand -base64 32`). Seals sessions, app tokens and artifact view grants |
| `HITCHQUILL_OIDC_ISSUER`, `HITCHQUILL_OIDC_CLIENT_ID`, `HITCHQUILL_OIDC_CLIENT_SECRET` | From step 1                                                                                                   |
| `HITCHQUILL_ADMIN_USERS`                                                               | Comma-separated emails that get the admin role (yours, at least)                                              |
| `HITCHQUILL_UPDATE_GITHUB_REPO`                                                        | `owner/repo` whose GitHub releases the app updates from                                                       |
| `HITCHQUILL_IMAGE_PREFIX`, `HITCHQUILL_VERSION`                                        | Optional: which images to run (default `ghcr.io/darevish98/hitchquill`, `latest`)                             |

Never commit `.env`.

### 3. Start

```sh
docker compose up -d
```

Migrations run when the control plane starts. To build the images from your
checkout instead of pulling them, run `docker compose build` first.

The admin site is at `https://<your-hostname>/`. Caddy sends `/health`,
`/install`, `/download*`, `/auth*`, `/v1*` and `/artifact*` to the control
plane, `/api/*` to the control plane on behalf of the admin site, and
everything else to the admin site. The admin site also serves the HitchQuill
app for the browser at `https://<your-hostname>/app/`: turn on "Use this
computer from the browser" in the app's profile menu to use it (see
[HitchQuill in the browser](web-app.md)).

### 4. Point the app at it

In HitchQuill Code set `hitchquill.artifacts.serverUrl` to
`https://<your-hostname>`, then sign in from the Library. Updates then come
from the same server unless `hitchquill.updates.endpoint` says otherwise. To require sign-in for everyone, set `hitchquill.login.required`
to `true`, or build the app with your own defaults (see
[Configuration](configuration.md#building-the-app-with-your-own-defaults)).

### Backups

Back up the `postgres-data` volume (or take `pg_dump` backups) and the
`minio-data` volume. The cookie encryption key and `HITCHQUILL_SECRET_KEYS`
(if you set it) are needed to read sealed data; keep them with your secrets,
apart from the backups.

## Sign-in

### Any OIDC provider

With `HITCHQUILL_OIDC_ISSUER` set and no Entra tenant, everyone who signs in
belongs to one tenant, named by `HITCHQUILL_TENANT_ID` (default `default`). The
audience defaults to the client ID; set `HITCHQUILL_OIDC_AUDIENCE` if your
provider issues tokens for a different audience.

The control plane checks the token's signature against the issuer's published
keys, and its issuer, audience, expiry and nonce. It does not trust identity
headers from a proxy.

**Roles.** Everyone gets the `user` role. Admins are the emails or subject IDs
in `HITCHQUILL_ADMIN_USERS`, plus anyone with a `HitchQuill.Admin` or `admin`
role claim. To map groups from the token's `groups` claim to roles and teams:

```sh
HITCHQUILL_OIDC_GROUP_ROLE_MAP='{"<group>":"admin","<other group>":"operator"}'
HITCHQUILL_OIDC_GROUP_TEAM_MAP='{"<group>":"<team id>"}'
```

Use the group values exactly as your provider puts them in the `groups` claim.

**Editions.** Everyone gets the developer edition unless you configure
otherwise. See [Business mode](business-mode.md#who-gets-which-edition) for
`HITCHQUILL_OIDC_EDITION_GROUP_MAP_JSON` and `HITCHQUILL_DEFAULT_EDITION`.

### Microsoft Entra ID

Set `HITCHQUILL_ENTRA_TENANT_ID`, `HITCHQUILL_ENTRA_CLIENT_ID` and
`HITCHQUILL_ENTRA_CLIENT_SECRET` instead of the generic OIDC variables. The
issuer then defaults to `https://login.microsoftonline.com/<tenant>/v2.0`, the
audience to `api://<client id>`, and the Entra tenant ID becomes the HitchQuill
tenant.

In the Entra admin center:

1. Register an application for "Accounts in this organizational directory
   only" (single tenant).
2. Under **Authentication**, add a **Web** platform with redirect URI
   `https://<your-hostname>/auth/callback` and the logout URL
   `https://<your-hostname>/`. Leave implicit grant and hybrid flows off, and
   leave the front-channel logout URL empty.
3. Under **Expose an API**, set the Application ID URI to `api://<client id>`
   (or set `HITCHQUILL_OIDC_AUDIENCE` to what you use).
4. Under **Certificates & secrets**, create a client secret with a short
   lifetime and deliver it as `HITCHQUILL_ENTRA_CLIENT_SECRET` through your
   secret manager.
5. Delegated Microsoft Graph permissions: `openid`, `profile`, `email`,
   `offline_access`.
6. Under **Token configuration**, add a groups claim that emits only **groups
   assigned to the application**, and assign the groups you use for roles and
   editions to the enterprise application. This avoids Entra's group overage,
   where a user in many groups gets no `groups` claim at all.
7. Optionally define app roles `HitchQuill.Admin` and `HitchQuill.Operator` and
   assign them through groups.

To rotate the client secret, create the new one, update the secret, restart the
control plane, check that sign-in works, then delete the old secret.

### Local development

For development only, `HITCHQUILL_ALLOW_INSECURE_DEV_AUTH=true` bypasses
sign-in when `NODE_ENV` is not `production`. Never set it on a real server.

## Artifact storage

Artifact files of 1 MiB or more go to S3-compatible storage when
`HITCHQUILL_ARTIFACT_BUCKET` is set; smaller files, and every file when it is
unset, are stored in PostgreSQL.

| Variable                                     | Purpose                                                                                                                                |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `HITCHQUILL_ARTIFACT_BUCKET`                 | Bucket name. Unset keeps everything in PostgreSQL                                                                                      |
| `HITCHQUILL_ARTIFACT_S3_ENDPOINT`            | Endpoint for MinIO or another S3-compatible service (path-style addressing)                                                            |
| `HITCHQUILL_ARTIFACT_BUCKET_REGION`          | Region (default `AWS_REGION`, else `us-east-1`)                                                                                        |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | Credentials, read through the standard AWS SDK chain (or an IAM role on AWS)                                                           |
| `HITCHQUILL_ARTIFACT_QUOTA_BYTES`            | Artifact storage each person may use, counted over the live version of each of their artifacts (default 20 GiB; 0 turns the limit off) |
| `HITCHQUILL_ARTIFACT_KEEP_VERSIONS`          | Versions of each artifact kept besides the live one; older ones are deleted on publish (default 10)                                    |

The Compose setup creates a `hitchquill-artifacts` bucket in MinIO for you.

Limits per published version: 256 MiB of content and 255 files. Publishing a
large file holds roughly three times its size in memory while it is parsed, so
size the control plane's memory to match.

## TLS

- With Compose, Caddy gets and renews a Let's Encrypt certificate for
  `HITCHQUILL_HOSTNAME`.
- Behind your own proxy or ingress, terminate TLS there and forward to the
  control plane on port 4310 and the admin site on 4320, with the same routes
  as `infra/self-host/Caddyfile`. Set `HITCHQUILL_PUBLIC_BASE_URL` to the public
  `https://` address.
- The app requires `https` for a server address, except `localhost` during
  development.
- If the server's certificate comes from a private CA, people's computers
  must trust it. The app's daemon uses the operating system's certificate
  store; `NODE_EXTRA_CA_CERTS` also works. For cloud task pods, see
  [`infra/certs`](../infra/certs/README.md).

## App updates from your server

The control plane can serve the app's update channel and a one-line installer
(`curl -fsSL https://<your-hostname>/install | bash`). Point it at where
releases are published:

| Variable                                                                                                                                      | Source                                                            |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `HITCHQUILL_UPDATE_GITHUB_REPO`                                                                                                               | GitHub releases of `owner/repo` (see [Releasing](releasing.md))   |
| `HITCHQUILL_UPDATE_STATIC_BASE_URL`                                                                                                           | The same files on any static host                                 |
| `HITCHQUILL_UPDATE_GITLAB_API_URL`, `HITCHQUILL_UPDATE_GITLAB_PROJECT_ID`, `HITCHQUILL_UPDATE_GITLAB_TOKEN`, `HITCHQUILL_UPDATE_PACKAGE_NAME` | A GitLab generic package registry (the token stays on the server) |

`HITCHQUILL_UPDATE_PUBLIC_BASE_URL` is the public address used in update links.
Update manifests are signed, and the app verifies them against its trusted
keys whichever source serves them.

## Configuration reference

All control-plane settings are environment variables.

| Variable                                                                                                                                                                                                            | Purpose                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `DATABASE_URL`                                                                                                                                                                                                      | PostgreSQL connection string                                                                                             |
| `HITCHQUILL_DATABASE_SSL`                                                                                                                                                                                           | `disable` for a database without TLS                                                                                     |
| `HITCHQUILL_DATABASE_POOL_SIZE`, `HITCHQUILL_DATABASE_IDLE_TIMEOUT_MS`, `HITCHQUILL_DATABASE_CONNECT_TIMEOUT_MS`                                                                                                    | Connection pool                                                                                                          |
| `HITCHQUILL_MIGRATE_ON_START`, `HITCHQUILL_MIGRATIONS_DIR`                                                                                                                                                          | Run migrations at startup (`true`), and where they are                                                                   |
| `PORT`, `HOST`                                                                                                                                                                                                      | Listen address (default `0.0.0.0:4310`)                                                                                  |
| `HITCHQUILL_PUBLIC_BASE_URL`                                                                                                                                                                                        | Public address used in links                                                                                             |
| `HITCHQUILL_ADMIN_URL`                                                                                                                                                                                              | Admin site address, used in budget notifications                                                                         |
| `HITCHQUILL_OIDC_ISSUER`, `HITCHQUILL_OIDC_CLIENT_ID`, `HITCHQUILL_OIDC_CLIENT_SECRET`, `HITCHQUILL_OIDC_AUDIENCE`, `HITCHQUILL_OIDC_SCOPES`, `HITCHQUILL_OIDC_REDIRECT_URI`, `HITCHQUILL_OIDC_LOGOUT_REDIRECT_URI` | Sign-in with any OIDC provider                                                                                           |
| `HITCHQUILL_TENANT_ID`                                                                                                                                                                                              | Tenant name for generic OIDC (default `default`)                                                                         |
| `HITCHQUILL_ENTRA_TENANT_ID`, `HITCHQUILL_ENTRA_CLIENT_ID`, `HITCHQUILL_ENTRA_CLIENT_SECRET`                                                                                                                        | Sign-in with Microsoft Entra ID instead                                                                                  |
| `HITCHQUILL_OIDC_GROUP_ROLE_MAP`, `HITCHQUILL_OIDC_GROUP_TEAM_MAP`                                                                                                                                                  | Groups to roles and teams (JSON objects)                                                                                 |
| `HITCHQUILL_OIDC_EDITION_GROUP_MAP_JSON`, `HITCHQUILL_DEFAULT_EDITION`                                                                                                                                              | Groups to editions, and the edition for everyone else                                                                    |
| `HITCHQUILL_ADMIN_USERS`                                                                                                                                                                                            | Comma-separated admin emails or subject IDs                                                                              |
| `HITCHQUILL_COOKIE_ENCRYPTION_KEY`                                                                                                                                                                                  | 32-byte base64 key for sessions, app tokens and view grants. Changing it signs everyone out                              |
| `HITCHQUILL_SESSION_TTL_SECONDS`, `HITCHQUILL_CLIENT_TOKEN_TTL_SECONDS`                                                                                                                                             | Browser session and app token lifetimes (app tokens default to the session lifetime, 8 hours)                            |
| `HITCHQUILL_TRUST_PROXY` | The proxies whose `X-Forwarded-For` the control plane believes: a hop count, or addresses/CIDR ranges, comma separated (the self-host compose file sets `1` for Caddy). Unset trusts none |
| `HITCHQUILL_SECRET_KEYS`, `HITCHQUILL_SECRET_REWRAP`                                                                                                                                                                | Keys for stored sign-ins and secrets used by cloud tasks; see [Cloud tasks](remote-tasks.md#stored-sign-ins-and-secrets) |
| `HITCHQUILL_CONNECTION_HOSTS`                                                                                                                                                                                       | Extra hosts (`host` or `*.suffix`) allowed for stored Databricks sign-ins                                                |
| `HITCHQUILL_PRICE_SEED`, `HITCHQUILL_PRICE_SEED_FILE`                                                                                                                                                               | Model prices: `off`, or a seed file (default `apps/control-plane/seed/model-prices.json`)                                |
| `HITCHQUILL_ROUTING_SEED`, `HITCHQUILL_ROUTING_SEED_FILE`                                                                                                                                                           | Auto-routing table: `off`, or a seed file (default `apps/control-plane/seed/routing-table.json`)                         |
| `HITCHQUILL_USAGE_RETENTION_DAYS`                                                                                                                                                                                   | How long usage events are kept                                                                                           |
| `HITCHQUILL_USAGE_LIMITS_DEFAULT_ENABLED`                                                                                                                                                                           | `false` ships per-edition usage limits switched off until an admin saves them                                            |
| `HITCHQUILL_BUDGET_ALLOW_SELF_APPROVAL`, `HITCHQUILL_BUDGET_APPROVER_IDS`, `HITCHQUILL_BUDGET_APPROVAL_STAGES`, `HITCHQUILL_BUDGET_AUTO_APPROVAL_RULES`, `HITCHQUILL_BUDGET_AUTO_APPROVAL_SERVICE_ID`               | Budget increase approvals                                                                                                |
| `HITCHQUILL_BUDGET_NOTIFICATION_WEBHOOK_URL`, `HITCHQUILL_BUDGET_NOTIFICATION_WEBHOOK_TOKEN`                                                                                                                        | Optional webhook for budget requests (treat both as secrets)                                                             |
| `HITCHQUILL_LEARNED_MEMORY`                                                                                                                                                                                         | `enabled` allows suggested memory for business users by default                                                          |
| `HITCHQUILL_AUDIT_READS`                                                                                                                                                                                            | `true` also audits successful reads (default: changes and refusals only)                                                 |
| `HITCHQUILL_ARTIFACT_*`, `AWS_*`                                                                                                                                                                                    | Artifact storage, above                                                                                                  |
| `HITCHQUILL_UPDATE_*`                                                                                                                                                                                               | App updates, above                                                                                                       |
| `HITCHQUILL_REMOTE_TASKS_*`, `HITCHQUILL_MODEL_PROXY_*`                                                                                                                                                             | Cloud tasks; see [Cloud tasks](remote-tasks.md#server-settings)                                                          |
| `HITCHQUILL_ALLOW_INSECURE_DEV_AUTH`                                                                                                                                                                                | Development only                                                                                                         |

## Running the server from a checkout

For development, `infra/docker-compose.yml` runs PostgreSQL, MinIO and the
control plane in watch mode from your checkout, with insecure development
sign-in. Set `HITCHQUILL_LOCAL_DATABASE_PASSWORD`,
`HITCHQUILL_LOCAL_DATABASE_URL`, `HITCHQUILL_LOCAL_MINIO_USER` and
`HITCHQUILL_LOCAL_MINIO_PASSWORD`, then:

```sh
docker compose -f infra/docker-compose.yml up
```

Point the app at `http://localhost:4310`. `corepack pnpm dev` at the repository
root runs the daemon, control plane and admin site in watch mode instead, with
your own database.

To look at the admin site with made-up data and no database, run
`node preview/mock-server.mjs` and `npm run dev` in `apps/admin-web`.
