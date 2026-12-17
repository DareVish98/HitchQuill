# Building from source

## Requirements

- **Node.js 22 or newer** (the repository's `.nvmrc`) with pnpm through
  Corepack, for the workspace.
- **The Node version in `vendor/code-oss/.nvmrc`** (currently Node 24) to
  build the desktop app.
- macOS or Linux to package the desktop app. Linux needs the native build
  dependencies Code OSS uses, for example on Ubuntu:
  `libkrb5-dev libx11-dev libxkbfile-dev libsecret-1-dev`.
- **.NET 8+ and JDK 21** only for the Rider plugin.
- **Docker** only for the PostgreSQL-backed server tests and the server images.

## 1. Build the workspace

```sh
git clone https://github.com/DareVish98/HitchQuill.git
cd HitchQuill
corepack pnpm install --frozen-lockfile
corepack pnpm build
```

`corepack pnpm build` compiles every workspace package (`packages/*`,
`apps/*`). The app bundlers import the built output of packages such as
`@hitchquill/harness-sdk`, so this step is required before packaging the app;
skipping it fails with `Could not resolve "@hitchquill/harness-sdk"`.

The desktop app needs no `.env`. The root `.env.example` is only for running
the daemon and server by hand.

## 2. Build HitchQuill Code

The desktop app is built from the pinned Code OSS source in
`vendor/code-oss`. Install its dependencies with the Node version it pins, or
native modules are built for the wrong runtime and the app fails to start with
`Could not locate the bindings file`:

```sh
nvm install "$(cat vendor/code-oss/.nvmrc)"
nvm use "$(cat vendor/code-oss/.nvmrc)"
(cd vendor/code-oss && npm ci)
```

Don't pass `--ignore-scripts` to that `npm ci`: it skips the native module
build the app needs.

Then, from the repository root:

```sh
bash scripts/code-oss-build.sh run       # compile and open a development window
bash scripts/code-oss-build.sh package   # build an installable app
```

The script stages Code OSS with the HitchQuill overlay (product
configuration, branding, the bundled extension and daemon) in
`apps/hitchquill-code/.build/code-oss`, compiles the workbench, and checks that
the packaged app enables the bundled HitchQuill extension. `package` needs a Git
commit to stamp the build (or a 40-character `BUILD_SOURCEVERSION`).
`VSCODE_ARCH=arm64` or `x64` picks the architecture.

The packaged app is written to:

- macOS: `apps/hitchquill-code/.build/VSCode-darwin-<arch>/HitchQuill Code.app`
- Linux: `apps/hitchquill-code/.build/VSCode-linux-<arch>/`

To check a macOS build in a clean profile:

```sh
node scripts/hitchquill-code-renderer-smoke.mjs \
  "apps/hitchquill-code/.build/VSCode-darwin-arm64/HitchQuill Code.app"
```

This opens an isolated window and checks that the HitchQuill sidebar, daemon and
chat work without any existing profile.

### Installing your build on macOS

Quit HitchQuill Code, then copy the app to `/Applications`. When upgrading,
replace the whole bundle (Finder's **Replace**); never copy only part of it into
an older bundle.

```sh
cp -R "apps/hitchquill-code/.build/VSCode-darwin-arm64/HitchQuill Code.app" /Applications/
xattr -dr com.apple.quarantine "/Applications/HitchQuill Code.app"
```

A local build is ad-hoc signed, so Gatekeeper needs the quarantine flag
cleared (or right-click, **Open**) the first time.

### Building with your own defaults

Set `HITCHQUILL_DISTRIBUTION_DIR` to a folder with your own `config.json` and
`product.json` to merge them over the shipped ones. See
[Configuration](configuration.md#building-the-app-with-your-own-defaults).

## 3. Rider plugin

```sh
cd apps/rider-plugin
./gradlew test buildPlugin
```

The installable ZIP is written to `apps/rider-plugin/build/distributions`. It
embeds the current platform's Node executable and the bundled daemon, so build
each platform's ZIP on that platform and architecture. Don't relabel one
platform's ZIP for another.

## Signing

Unsigned and ad-hoc builds work for development. Sign before distributing
widely.

### macOS

`scripts/sign-release.sh <app> [output zip]` signs and notarizes a build with a
Developer ID. It needs:

| Variable | Value |
|---|---|
| `APPLE_SIGNING_IDENTITY` | A `Developer ID Application: ...` identity in your keychain |
| `APPLE_TEAM_ID` | Your Apple team ID |
| `APPLE_NOTARY_PROFILE` | A `notarytool` keychain profile |

The script refuses ad-hoc identities, a changed bundle identifier
(`dev.hitchquill.code`), a changed team ID and an unstable designated
requirement, because macOS ties Keychain access and granted permissions to the
signing identity. See [macOS credentials](macos-credentials.md).

Without an Apple Developer ID, `scripts/setup-mac-signing-identity.sh` creates
a self-signed code-signing identity in its own keychain file, so every build
you release has the same identity and macOS doesn't ask for Keychain access
again after each update. macOS does not trust that certificate for Gatekeeper,
so downloads still need the quarantine flag cleared. Back up the identity
(`~/.hitchquill-release/`): losing it gives the next release a new identity.

### Windows

`scripts/sign-windows-release.ps1` signs Windows artifacts with Authenticode.
Windows builds are not produced by the release workflow yet.

## Tests

See [CONTRIBUTING.md](../CONTRIBUTING.md#checks) for the test commands. For the
vendored editor's own type check, run this inside `vendor/code-oss`:

```sh
node --max-old-space-size=12288 node_modules/typescript/lib/tsc.js -p src/tsconfig.json --noEmit
```

## Updating Code OSS

`vendor/code-oss/HITCHQUILL_UPSTREAM.json` records the pinned upstream release
(repository, tag, archive URL and SHA-256). To move to a new release:

1. Pick a stable Code OSS release tag and download its source archive.
2. Check its SHA-256 and record it in `HITCHQUILL_UPSTREAM.json`.
3. Replace `vendor/code-oss` with the extracted source, keeping its license and
   third-party notices.
4. Reapply the HitchQuill patches. They are few and each is marked
   `HitchQuill:` in the source; prefer the overlay in `apps/hitchquill-code`
   and the extension API to changing upstream files.
5. Keep the security pins in `vendor/code-oss/package.json` until upstream
   fixes the affected dependency ranges, then regenerate the lockfile.
6. Run the upstream unit tests, the HitchQuill tests, a full package build and
   the renderer smoke test.

HitchQuill uses Open VSX. Don't point it at the Microsoft Marketplace or bundle
extensions whose licenses restrict them to Microsoft products, and don't copy
Microsoft's product branding, telemetry or update services.
