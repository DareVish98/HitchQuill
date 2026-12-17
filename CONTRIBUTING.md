# Contributing to HitchQuill

Thanks for helping. This guide covers setting up, checking your change, and how
a pull request gets merged.

## Set up

You need Node.js 22 or newer (see `.nvmrc`) with pnpm through Corepack. Docker
is needed only for the PostgreSQL-backed server tests, and .NET 8+ and JDK 21
only for the Rider plugin.

```sh
git clone https://github.com/DareVish98/HitchQuill.git
cd HitchQuill
corepack pnpm install
corepack pnpm build
```

To build and run the desktop app, see
[Building from source](docs/building-from-source.md). To run the daemon
against a local model, see
[Model providers](docs/model-providers.md#running-the-daemon-directly).
[Architecture](docs/architecture.md) explains how the pieces fit together.

## Checks

CI runs these on every pull request. Run them from the repository root before
you push:

```sh
node scripts/lint-tracked.mjs   # Biome lint of every tracked file (also: corepack pnpm lint)
corepack pnpm typecheck
corepack pnpm test              # every workspace package
corepack pnpm secrets:check
```

`node scripts/lint-tracked.mjs` lints only files Git tracks, so `git add` new
files first. `corepack pnpm format` fixes formatting.

Tests per area:

| Area | Command |
|---|---|
| Daemon | `corepack pnpm --filter @hitchquill/daemon test` (rebuild `packages/protocol` first if types look stale) |
| Control plane | `corepack pnpm --filter @hitchquill/control-plane test` (the PostgreSQL integration tests are skipped without a database) |
| CLI | `corepack pnpm --filter @hitchquill/cli test` |
| Admin site | `corepack pnpm --filter @hitchquill/admin-web test` |
| Cloud worker | `corepack pnpm --filter @hitchquill/worker test` |
| Shared packages | `corepack pnpm --filter "./packages/*" test` |
| HitchQuill Code extension | `cd apps/hitchquill-code/extension && npm test` |
| Repository scripts | `node --test test/*.test.mjs` |
| Release scripts | `corepack pnpm test:release` |
| Rider plugin | `cd apps/rider-plugin && ./gradlew test buildPlugin` |

## Pull requests

1. Fork the repository and create a branch from `main`.
2. Keep each pull request to one change, and add or update tests with it.
3. Describe the user-visible effect and how you checked it. Update the docs in
   `docs/` when behaviour or settings change.
4. Make sure the checks above pass.

All changes are reviewed and approved by the maintainer,
[@DareVish98](https://github.com/DareVish98), who is the code owner for the
whole repository (see `.github/CODEOWNERS`). Only the maintainer merges pull
requests, creates tags and publishes releases. A pull request needs their
approval and passing CI, and nobody pushes to `main` directly. A sign-off (DCO)
line is not required.

Some ground rules:

- Never commit credentials, tokens, private hostnames or personal data. Use
  `example.com` addresses and made-up names in tests and fixtures.
- Don't add telemetry or send user content anywhere new. Prompts and chat
  content stay on the user's computer.
- New settings go in `apps/hitchquill-code/extension/package.json`
  (`contributes.configuration`) with a clear description, and in
  [Configuration](docs/configuration.md) if people are likely to change them.

## Bugs and feature requests

Open a GitHub issue with steps to reproduce, what you expected and what
happened. Output from **Copy Details for Support** (or `hqai support`) helps;
it contains no message text. Report security problems privately as
[SECURITY.md](SECURITY.md) describes, never in a public issue.

## License

By contributing, you agree that your contributions are licensed under the
[Apache License 2.0](LICENSE).
