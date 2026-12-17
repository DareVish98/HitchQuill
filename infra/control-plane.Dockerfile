# The control plane must not pull in node-pty (it is only installed for the
# worker): import @hitchquill/core subpaths (./events, ./model-controls), never the
# barrel, or the image fails at start and the migrations Job fails with it.
# The grep after the bundle step enforces that.
FROM node:22-alpine AS build
ENV CI=true
WORKDIR /workspace
RUN apk add --no-cache g++ make python3
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/control-plane/package.json apps/control-plane/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/protocol/package.json packages/protocol/package.json
RUN corepack pnpm install --frozen-lockfile --filter @hitchquill/control-plane...
COPY apps/control-plane apps/control-plane
COPY packages/core packages/core
COPY packages/protocol packages/protocol
RUN corepack pnpm --filter @hitchquill/protocol build \
    && corepack pnpm --filter @hitchquill/core build \
    && corepack pnpm --filter @hitchquill/control-plane build \
    && corepack pnpm exec esbuild apps/control-plane/src/index.ts \
        --bundle --platform=node --format=esm \
        --external:fastify --external:pg --external:zod --external:ws \
        --external:@aws-sdk/client-s3 \
        --outfile=/tmp/control-plane.mjs \
    && ! grep -q 'node-pty' /tmp/control-plane.mjs \
    && corepack pnpm --filter @hitchquill/control-plane deploy --legacy --prod /out \
    && cp /tmp/control-plane.mjs /out/dist/index.mjs

# The remote-task worker and the agent daemon it drives. Remote tasks run this
# same image (see docs/remote-tasks.md): the worker is always exactly the
# version of the control plane that launched it, and no second image has to be
# built, published and kept in step.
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

FROM node:22-alpine
ENV NODE_ENV=production
# git is for remote-task pods, which clone and push as the user.
RUN apk add --no-cache git
USER node
WORKDIR /app
COPY --from=build --chown=node:node /out ./
COPY --from=worker-build /out /app/worker
# Extra CA certificates for a private network (none in this repository): put
# them in infra/certs before building, and point HITCHQUILL_REMOTE_TASKS_EXTRA_CA_FILE
# at /usr/local/share/hitchquill/<file> so task pods trust them too.
COPY infra/certs/ /usr/local/share/hitchquill/
COPY --from=build --chown=node:node /workspace/apps/control-plane/migrations ./migrations
COPY --from=build --chown=node:node /workspace/apps/control-plane/seed ./seed
EXPOSE 4310
CMD ["node", "dist/index.mjs"]
