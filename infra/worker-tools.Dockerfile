# A task pod with the build tools most repositories need: the .NET 8 SDK,
# Node 22, Python 3, git and a C toolchain. Selected per task with
# `profile: "toolchain"` (see docs/remote-tasks.md, "What is in the pod").
#
# Self-contained on purpose: the deployment pipeline builds every Dockerfile
# from the repository root with no build arguments, so the worker and the
# agent daemon are built here from the same source as the control plane's own
# image, by the identical `worker-build` stage. A test keeps the two stages
# identical, so a task pod is still exactly the version that launched it.
#
# It is Alpine because the worker's native module (node-pty) is built there
# and Microsoft publishes an Alpine .NET SDK. Change DOTNET_SDK_IMAGE if the CI
# runners cannot pull from mcr.microsoft.com.
ARG DOTNET_SDK_IMAGE=mcr.microsoft.com/dotnet/sdk:8.0-alpine

FROM node:22-alpine AS worker-build
ENV CI=true
WORKDIR /workspace
RUN apk add --no-cache g++ make python3 linux-headers
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/cloud-worker/package.json apps/cloud-worker/package.json
COPY apps/agent-daemon/package.json apps/agent-daemon/package.json
COPY packages packages
RUN corepack pnpm install --frozen-lockfile \
    --filter @hitchquill/worker... --filter @hitchquill/daemon...
COPY apps/cloud-worker apps/cloud-worker
COPY apps/agent-daemon apps/agent-daemon
ARG BANNER="import { createRequire as __r } from 'node:module'; const require = __r(import.meta.url);"
RUN corepack pnpm --filter @hitchquill/protocol --filter @hitchquill/core \
        --filter @hitchquill/harness-sdk --filter @hitchquill/harness-opencode \
        --filter @hitchquill/client build \
    && corepack pnpm exec esbuild apps/cloud-worker/src/index.ts \
        --bundle --platform=node --format=esm --external:node-pty \
        --banner:js="$BANNER" --outfile=/out/index.js \
    && corepack pnpm exec esbuild apps/agent-daemon/src/index.ts \
        --bundle --platform=node --format=esm --external:node-pty \
        --banner:js="$BANNER" --outfile=/out/hitchquill-agent.js \
    && echo '{"type":"module"}' > /out/package.json \
    && cd /out && npm install --omit=dev --no-audit --no-fund node-pty@1.1.0

FROM node:22-alpine AS node

FROM ${DOTNET_SDK_IMAGE}
ENV NODE_ENV=production \
    DOTNET_NOLOGO=1 \
    DOTNET_CLI_TELEMETRY_OPTOUT=1
RUN apk add --no-cache git bash ca-certificates curl jq openssh-client \
        python3 py3-pip build-base libstdc++ linux-headers
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && ln -s ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack
# The Databricks CLI, for a task that signs in through a brokered sign-in
# (docs/remote-tasks.md, "Sign-ins and secrets"): the pod writes the profile and
# token cache the CLI reads, so `databricks auth token -p prod` returns a
# short-lived token with no browser. Pinned; the zip is checked against the
# release's own SHA256SUMS (integrity of the download, not a signature: pin
# DATABRICKS_CLI_SHA256 to the value you reviewed to make it a hard check).
ARG DATABRICKS_CLI_VERSION=0.290.0
ARG DATABRICKS_CLI_SHA256=
RUN set -eu; \
    case "$(uname -m)" in x86_64) arch=amd64;; aarch64) arch=arm64;; *) echo "unsupported arch" >&2; exit 1;; esac; \
    base="https://github.com/databricks/cli/releases/download/v${DATABRICKS_CLI_VERSION}"; \
    zip="databricks_cli_${DATABRICKS_CLI_VERSION}_linux_${arch}.zip"; \
    curl -fsSL -o "/tmp/${zip}" "${base}/${zip}"; \
    if [ -n "${DATABRICKS_CLI_SHA256}" ]; then want="${DATABRICKS_CLI_SHA256}"; \
    else curl -fsSL "${base}/databricks_cli_${DATABRICKS_CLI_VERSION}_SHA256SUMS" -o /tmp/sums; \
         want="$(grep " ${zip}\$" /tmp/sums | cut -d' ' -f1)"; fi; \
    [ -n "${want}" ] && echo "${want}  /tmp/${zip}" | sha256sum -c -; \
    python3 -c "import zipfile; zipfile.ZipFile('/tmp/${zip}').extract('databricks', '/usr/local/bin')"; \
    chmod 0755 /usr/local/bin/databricks; \
    rm -f "/tmp/${zip}" /tmp/sums; \
    databricks --version
COPY --from=worker-build /out /app/worker
# Extra CA certificates for a private network (see control-plane.Dockerfile).
COPY infra/certs/ /usr/local/share/hitchquill/
WORKDIR /workspace
USER 10001:10001
