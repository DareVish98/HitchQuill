#!/usr/bin/env bash
# Builds, smoke-tests, signs, uploads and publishes a macOS release of the
# HitchQuill app (HitchQuill.app, apps/hitchquill-app). Run it on a macOS
# machine for a pushed `app-v<version>` tag. It installs beside HitchQuill Code:
#
#   curl -fsSL <control-plane-url>/install-app | bash
#
# and then updates itself from its own channel (app-<channel>.json, next to
# HitchQuill Code's; see scripts/update-metadata.mjs).
set -euo pipefail

if [[ $# -ne 1 ]]; then
	echo "usage: scripts/release-mac-app.sh <version, e.g. 2.0.0>" >&2
	exit 2
fi
VERSION="$1"
if [[ ! "$VERSION" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$ ]]; then
	echo "version must be semantic, like 2.0.0 or 2.1.0-beta.1" >&2
	exit 2
fi
: "${CI_API_V4_URL:?run from CI: CI_API_V4_URL is required}"
: "${CI_PROJECT_ID:?CI_PROJECT_ID is required}"
: "${CI_JOB_TOKEN:?CI_JOB_TOKEN is required}"
: "${CI_PIPELINE_IID:?CI_PIPELINE_IID is required}"
: "${HITCHQUILL_UPDATE_PRIVATE_KEY_B64:?the update signing key is missing; run scripts/setup-mac-release-runner.sh}"
: "${HITCHQUILL_UPDATE_KEY_ID:?HITCHQUILL_UPDATE_KEY_ID is missing; run scripts/setup-mac-release-runner.sh}"
PUBLIC_BASE_URL="${HITCHQUILL_UPDATE_PUBLIC_BASE_URL:-https://hitchquill.example.com}"
ARCH="$(uname -m | sed 's/x86_64/x64/')"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
OUT="$REPO_ROOT/release/artifacts"
rm -rf "$REPO_ROOT/release"
mkdir -p "$OUT"
APP_DIR="$REPO_ROOT/apps/hitchquill-app"

case "$VERSION" in
*-nightly.*) CHANNEL=nightly ;;
*-beta.* | *-rc.*) CHANNEL=beta ;;
*) CHANNEL=stable ;;
esac

# The app reports its package.json version and the updater compares it with
# the channel's, so stamp the tag's version first.
node -e '
const fs = require("node:fs");
const file = "apps/hitchquill-app/package.json";
const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
pkg.version = process.argv[1];
fs.writeFileSync(file, `${JSON.stringify(pkg, null, "\t")}\n`);
' "$VERSION"

echo "Building the HitchQuill app $VERSION for macOS $ARCH"
(cd "$APP_DIR" && node scripts/build.mjs)
# pnpm does not run Electron's download step by itself.
(cd "$APP_DIR" && [ -d node_modules/electron/dist/Electron.app ] || node node_modules/electron/install.js)
APP="$(cd "$APP_DIR" && node scripts/package-mac.mjs --version "$VERSION" --out "$REPO_ROOT/release/app")"

# Signed before the smoke test: Apple silicon will not open an unsigned copy,
# and the test should open what ships. Prefer this Mac's release identity
# (scripts/setup-mac-signing-identity.sh), as HitchQuill Code's release does,
# so the keychain trusts every version; never ship an ad hoc build by accident.
SIGN_DIR="${HITCHQUILL_SIGNING_DIR:-$HOME/.hitchquill-release}"
SIGN_NAME="${HITCHQUILL_SIGNING_NAME:-HitchQuill Code Release}"
SIGN_KEYCHAIN="$SIGN_DIR/signing.keychain-db"
SIGN_IDENTITY="-"
if [[ -f "$SIGN_KEYCHAIN" && -f "$SIGN_DIR/keychain-password" ]]; then
	security unlock-keychain -p "$(cat "$SIGN_DIR/keychain-password")" "$SIGN_KEYCHAIN"
	if ! security list-keychains -d user | grep -q "signing.keychain-db"; then
		security list-keychains -d user -s \
			"$(security default-keychain -d user | tr -d '" ')" "$SIGN_KEYCHAIN"
	fi
	if security find-identity -v -p codesigning "$SIGN_KEYCHAIN" | grep -q "$SIGN_NAME"; then
		SIGN_IDENTITY="$SIGN_NAME"
	else
		echo "Signing identity '$SIGN_NAME' is not trusted for code signing." >&2
	fi
else
	echo "No release signing identity on this Mac." >&2
fi
if [[ "$SIGN_IDENTITY" == "-" && "${HITCHQUILL_ALLOW_ADHOC_RELEASE:-}" != "1" ]]; then
	echo "Refusing to publish an ad hoc signed release. Run scripts/setup-mac-signing-identity.sh, or set HITCHQUILL_ALLOW_ADHOC_RELEASE=1 to publish one anyway." >&2
	exit 1
fi
codesign --force --deep --sign "$SIGN_IDENTITY" "$APP"
codesign --verify --deep --strict "$APP"
if [[ "$SIGN_IDENTITY" != "-" ]]; then
	codesign -d -r- "$APP" 2>&1 | grep -q 'identifier "dev.hitchquill.app" and certificate leaf' ||
		{ echo "Signed app does not have the stable designated requirement." >&2; exit 1; }
fi

# Its own home folder, so the test never shares the person's daemons or chats
# on a release Mac someone also uses.
smoke() {
	SMOKE_HOME="$(mktemp -d "${TMPDIR:-/tmp}/hitchquill-app-smoke-XXXXXX")"
	[ -f "$HOME/.gitconfig" ] && cp "$HOME/.gitconfig" "$SMOKE_HOME/"
	mkdir -p "$SMOKE_HOME/Library"
	ln -s "$HOME/Library/Keychains" "$SMOKE_HOME/Library/Keychains"
	local status=0
	HOME="$SMOKE_HOME" node "$APP_DIR/scripts/smoke.mjs" "$APP" "$VERSION" || status=$?
	rm -rf "${SMOKE_HOME:?}"
	return $status
}
if ! smoke; then
	echo "The packaged app's smoke test failed; trying once more." >&2
	sleep 10
	smoke
fi

ZIP="$OUT/hitchquill-app-macos-$ARCH.zip"
ditto -c -k --sequesterRsrc --keepParent "$APP" "$ZIP"

bash scripts/upload-release-assets.sh "$VERSION" "$ZIP"

node scripts/generate-release-metadata.mjs \
	--version "$VERSION" \
	--channel "$CHANNEL" \
	--sequence "$CI_PIPELINE_IID" \
	--base-url "$PUBLIC_BASE_URL/v1/updates/assets/$VERSION" \
	--release-notes-url "${CI_PROJECT_URL:-https://gitlab.example.com}/-/releases/app-v$VERSION" \
	--minimum-supported-version "${HITCHQUILL_MINIMUM_SUPPORTED_VERSION:-0.0.0}" \
	--rollout "${HITCHQUILL_ROLLOUT_PERCENTAGE:-100}" \
	--key-id "$HITCHQUILL_UPDATE_KEY_ID" \
	--artifacts "$OUT" \
	--output release/metadata

# Kept by version and listed before the channel moves, as for HitchQuill Code.
node scripts/update-metadata.mjs archive \
	--product app \
	--channel "$CHANNEL" \
	--summary "$(git log --no-merges -1 --format=%s)"

CHANNEL_BASE="$CI_API_V4_URL/projects/$CI_PROJECT_ID/packages/generic/hitchquill/channels"
curl --fail --location --retry 3 --header "JOB-TOKEN: $CI_JOB_TOKEN" \
	--upload-file "release/metadata/$CHANNEL.json" "$CHANNEL_BASE/app-$CHANNEL.json"

printf '# HitchQuill app %s\n\nInstall or update on a Mac:\n\n```bash\ncurl -fsSL %s/install-app | bash\n```\n\nIt installs as HitchQuill.app, beside HitchQuill Code. Built from `%s`.\n' \
	"$VERSION" "$PUBLIC_BASE_URL" "${CI_COMMIT_SHA:-unknown}" >release/notes.md
node scripts/create-gitlab-release.mjs "$VERSION" release/notes.md "$ZIP"
echo "Published the HitchQuill app $VERSION to the $CHANNEL channel."
