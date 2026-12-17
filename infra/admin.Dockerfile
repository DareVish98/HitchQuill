FROM node:22-alpine AS build
ENV CI=true
WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/admin-web/package.json apps/admin-web/package.json
RUN corepack pnpm install --frozen-lockfile --filter @hitchquill/admin-web...
COPY apps/admin-web apps/admin-web
RUN corepack pnpm --filter @hitchquill/admin-web build

FROM node:22-alpine
ENV NODE_ENV=production PORT=4320
USER node
WORKDIR /app
COPY --from=build --chown=node:node /workspace/apps/admin-web/dist ./public
COPY --chown=node:node infra/admin-server.mjs ./server.mjs
EXPOSE 4320
CMD ["node", "server.mjs"]
