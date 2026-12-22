FROM node:22-alpine AS build
ENV CI=true
WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/admin-web/package.json apps/admin-web/package.json
RUN corepack pnpm install --frozen-lockfile --filter @hitchquill/admin-web...
COPY apps/admin-web apps/admin-web
RUN corepack pnpm --filter @hitchquill/admin-web build

# The HitchQuill app in a browser, served at /app/ (docs/web-app.md). Its page
# needs only esbuild, the codicons and the shared page sources.
FROM node:22-alpine AS web
WORKDIR /workspace
RUN npm install --no-save --no-package-lock \
	esbuild@0.28.2 @vscode/codicons@0.0.46-24
COPY apps/hitchquill-app/package.json apps/hitchquill-app/package.json
COPY apps/hitchquill-app/scripts apps/hitchquill-app/scripts
COPY apps/hitchquill-app/page apps/hitchquill-app/page
COPY apps/hitchquill-code/extension/media apps/hitchquill-code/extension/media
COPY apps/hitchquill-code/extension/src apps/hitchquill-code/extension/src
COPY vendor/code-oss/src/vs/workbench/browser/parts/titlebar vendor/code-oss/src/vs/workbench/browser/parts/titlebar
RUN node apps/hitchquill-app/scripts/build.mjs --web /workspace/web

FROM node:22-alpine
ENV NODE_ENV=production PORT=4320
USER node
WORKDIR /app
COPY --from=build --chown=node:node /workspace/apps/admin-web/dist ./public
COPY --from=web --chown=node:node /workspace/web ./public/app
COPY --chown=node:node infra/admin-server.mjs ./server.mjs
EXPOSE 4320
CMD ["node", "server.mjs"]
