# macOS credentials

HitchQuill Code keeps secrets with Electron's `safeStorage`, through the
editor's `ExtensionContext.secrets` API. On macOS, Chromium owns one
generic-password Keychain item for the app:

- service: `HitchQuill Code Safe Storage`
- account: `HitchQuill Code Key`
- bundle identifier: `dev.hitchquill.code`

That item holds the key that encrypts HitchQuill's secret store. Inside the
store, HitchQuill uses stable logical names such as `hitchquill.provider.apiKey`
and `hitchquill.provider.oauthClientSecret`. Update verification keys are
public keys and don't use the Keychain.

## Process boundary

Only the HitchQuill Code host calls operating-system credential APIs. A
credential broker in the extension host serialises and caches access for the
session, and passes the credentials the daemon needs over a private inherited
pipe. Secrets are never placed in the daemon's arguments or environment, and
the daemon, CLI, sub-agents and bundled Node processes don't query the
Keychain. Cached buffers are overwritten when the broker is disposed.

The CLI accepts credentials only through its documented environment
variables, supplied by you or a secret manager. In Rider, the plugin uses
JetBrains Password Safe in the IDE process; its daemon doesn't call the
Keychain either.

A locked Keychain or a cancelled authorization is remembered for the session,
so automatic daemon reconnects don't prompt again. Unlock the Keychain and
relaunch, or use a HitchQuill credential command, to try again.

## Signing and the Keychain

macOS lets an app read its Keychain item based on the app's code signature.

- **Ad-hoc signatures** (local builds) change with every build, so after a
  rebuild macOS may ask for the Keychain password again. That is expected for
  development builds. Use a stable signing identity when you need to test
  credential behaviour across builds.
- **Release builds** should keep the same bundle identifier
  (`dev.hitchquill.code`), the same signing identity and team, the hardened
  runtime, and a stable designated requirement. `scripts/sign-release.sh`
  refuses ad-hoc identities, bundle-identifier drift, team-ID drift and an
  unstable designated requirement. See
  [Building from source](building-from-source.md#signing).

An existing `HitchQuill Code Safe Storage` item is reused in place. A correctly
signed upgrade may need one macOS authorization to replace an older ad-hoc
signature in the item's access list. HitchQuill never lists or deletes other
Keychain items, so credentials of other editors, Electron apps and providers
are untouched. Don't use `security set-key-partition-list` to hide signing
problems.

## Isolated test runs

For a throwaway smoke test of an ad-hoc build:

```sh
scripts/run-hitchquill-code-ephemeral-macos.sh \
  "path/to/HitchQuill Code.app" \
  "path/to/workspace"
```

It creates a temporary user-data and extensions profile and uses Code OSS's
in-memory secret storage, so credentials and history in that profile disappear
when the app exits. Never use it with a real profile or real credentials.
