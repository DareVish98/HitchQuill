# Releasing

Releases are cut by pushing a version tag. Only the maintainer can push tags
to the main repository.

```sh
git tag v1.2.0
git push origin v1.2.0
```

| Tag | Update channel |
|---|---|
| `v1.2.0` | stable |
| `v1.3.0-beta.1`, `v1.3.0-rc.1` | beta |
| `v1.3.0-nightly.1` | nightly |

## What the workflows do

- **`.github/workflows/ci.yml`** runs on pull requests and pushes: secret
  scan, Biome lint, build, type check and tests.
- **`.github/workflows/images.yml`** builds the server images on each tag and
  pushes them to the GitHub container registry as
  `ghcr.io/<owner>/<repo>-control-plane`, `-admin` and `-worker`, tagged with
  the version (and `latest` for stable versions).
- **`.github/workflows/release-app.yml`** builds HitchQuill Code for macOS
  (arm64 and x64) and Linux (x64) on each tag and attaches
  `hitchquill-code-macos-arm64.zip`, `hitchquill-code-macos-x64.zip` and
  `hitchquill-code-linux-x64.tar.gz` to the GitHub release. A daily scheduled
  run re-signs the update manifests before they expire.

The macOS builds are not signed with an Apple Developer ID; people clear the
quarantine flag on first launch (see [Getting started](getting-started.md)).
To sign them, see [Building from source](building-from-source.md#signing).

## Signed in-app updates

Without the settings below, a release still works and people download new
versions from the releases page. With them, each build trusts your release key
and checks this repository's releases for updates (`github:<owner>/<repo>`),
and installs only updates whose manifests your key signed.

1. Make a release key once, on your own machine. Keep the private key safe:
   losing it means everyone must reinstall by hand.

   ```sh
   openssl genpkey -algorithm ed25519 -out hitchquill-release-key.pem
   openssl pkey -in hitchquill-release-key.pem -pubout -out hitchquill-release-key.pub
   base64 < hitchquill-release-key.pem | tr -d '\n'   # the secret's value
   ```

2. In the repository's **Settings > Secrets and variables > Actions**, add:
   - secret `HITCHQUILL_UPDATE_PRIVATE_KEY_B64`: the base64 line from step 1;
   - variable `HITCHQUILL_UPDATE_KEY_ID`: a name for the key, such as
     `hitchquill-2027`;
   - variable `HITCHQUILL_UPDATE_PUBLIC_KEY_PEM`: the contents of
     `hitchquill-release-key.pub`.

   Protect the secret with a GitHub environment or tag protection so only
   release runs can use it.

The publish job signs the channel manifest and keeps it, with a signed list of
versions, on a release tagged `channels`. Manifests last 14 days, and the
scheduled run signs them again before they expire. A team server with
`HITCHQUILL_UPDATE_GITHUB_REPO` set serves the same files to its users (see
[Self-hosting](self-hosting.md#app-updates-from-your-server)).

### What the app checks

`verifyUpdateManifest` in `packages/core/src/update.ts` is the trust contract:
channel-scoped Ed25519 keys, expiry, increasing sequence numbers, HTTPS
download URLs, SHA-256 digests, key revocation, and explicitly signed rollback.
Unsigned, expired, cross-channel or rolled-back metadata is rejected. Updates
are never installed without the person's confirmation.

### Rolling back

To move a channel back to an earlier version:

```sh
GITHUB_ACTIONS=true GITHUB_REPOSITORY=<owner>/<repo> GITHUB_TOKEN=... \
HITCHQUILL_UPDATE_PRIVATE_KEY_B64=... HITCHQUILL_UPDATE_KEY_ID=... \
node scripts/update-metadata.mjs rollback --channel stable --to 1.1.2 --reason "..."
```

The token needs permission to edit releases.

## Before tagging

- CI is green on `main`.
- `corepack pnpm test:release` passes (release metadata, update metadata and
  release evidence tests).
- A packaged build passes the renderer smoke test on macOS
  (`node scripts/hitchquill-code-renderer-smoke.mjs <app>`).
- The Docker Compose file and Helm chart still match the control plane's
  settings.

Release evidence scripts are available for a fuller signed pipeline:
`scripts/generate-provenance.mjs`, `scripts/generate-cli-sbom.mjs` and
`node scripts/verify-release-evidence.mjs <dir>`, which fails unless every
artifact has a SHA-256 entry and detached signature and the set includes
`LICENSE`, `NOTICE`, an SPDX SBOM and provenance.

## The HitchQuill app

The HitchQuill app (`apps/hitchquill-app`, installed as `HitchQuill.app`) is
released apart from HitchQuill Code and installs beside it. Its tags start with
`app-v`:

```bash
git tag -a app-v2.0.0 -m "HitchQuill app 2.0.0" && git push origin app-v2.0.0
```

- On GitHub, `release-hitchquill-app.yml` builds it for both Mac CPUs, opens
  each packaged build with `apps/hitchquill-app/scripts/smoke.mjs`, attaches the
  zips to the `app-v…` release (never marked Latest), and signs
  `app-<channel>.json` onto the `channels` release.
- With a control plane, `scripts/release-mac-app.sh <version>` does the same on
  a Mac runner. It signs the build with the release identity, uploads it, and
  publishes `app-<channel>.json` next to HitchQuill Code's channel files. People
  install it with `curl -fsSL <control-plane>/install-app | bash`.

The app checks `/v1/updates/app/<channel>` (or `app-<channel>.json` on
GitHub). It downloads the build in the background, checks it against the signed
size and SHA-256 and its code signature, and the footer then offers "Restart
to update". Its kept versions and list are `app-archive-<version>.json` and
`app-index-<channel>.json`. The scheduled refresh signs them again with HitchQuill
Code's, and `update-metadata.mjs rollback --product app` rolls its channel back.

To package one on your own Mac:

```bash
cd apps/hitchquill-app
node scripts/build.mjs
node node_modules/electron/install.js   # once
node scripts/package-mac.mjs --out out  # prints out/HitchQuill.app
codesign --force --deep --sign - out/HitchQuill.app
```
