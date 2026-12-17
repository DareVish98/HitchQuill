#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

corepack pnpm lint
corepack pnpm typecheck
corepack pnpm test
corepack pnpm test:release
corepack pnpm audit --audit-level high
corepack pnpm eval
corepack pnpm build
node scripts/bundle-agent.mjs
node scripts/bundle-code-extension.mjs
node scripts/bundle-cli.mjs

(
	cd apps/hitchquill-code/extension
	npm run typecheck
	npm test
)
dotnet test \
	"apps/resharper-bridge/test/HitchQuill.Rider.Backend.Tests/HitchQuill.Rider.Backend.Tests.csproj" \
	--configuration Release
(
	cd apps/rider-plugin
	./gradlew test buildPlugin
)

artifacts=()
while [[ $# -gt 0 ]]; do
	artifacts+=("$1")
	shift
done
node scripts/generate-provenance.mjs "${artifacts[@]}"
