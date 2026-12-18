#!/usr/bin/env bash
# Builds, signs (with the release identity), uploads and publishes a macOS release of HitchQuill Code.
# Run it on a macOS machine for a pushed tag.
#
# Users install with `curl -fsSL <control-plane-url>/install | bash`
# and the app then updates itself from the same channel. A curl download
# carries no quarantine flag, so an ad-hoc-signed app opens without a
# Gatekeeper prompt; no Apple Developer ID is needed.
set -euo pipefail

if [[ $# -ne 1 ]]; then
	echo "usage: scripts/release-mac.sh <version, e.g. 0.2.0>" >&2
	exit 2
fi
VERSION="$1"
if [[ ! "$VERSION" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$ ]]; then
	echo "version must be semantic, like 0.2.0 or 0.3.0-beta.1" >&2
	exit 2
fi
: "${CI_API_V4_URL:?run from CI: CI_API_V4_URL is required}"
: "${CI_PROJECT_ID:?CI_PROJECT_ID is required}"
: "${CI_JOB_TOKEN:?CI_JOB_TOKEN is required}"
: "${CI_PIPELINE_IID:?CI_PIPELINE_IID is required}"
: "${HITCHQUILL_UPDATE_PRIVATE_KEY_B64:?the update signing key is missing; run scripts/setup-mac-release-runner.sh}"
: "${HITCHQUILL_UPDATE_KEY_ID:?HITCHQUILL_UPDATE_KEY_ID is missing; run scripts/setup-mac-release-runner.sh}"
PUBLIC_BASE_URL="${HITCHQUILL_UPDATE_PUBLIC_BASE_URL:-https://hitchquill.example.com}"
ARCHES="${HITCHQUILL_RELEASE_ARCHES:-arm64}"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
OUT="$REPO_ROOT/release/artifacts"
rm -rf "$REPO_ROOT/release"
mkdir -p "$OUT"

case "$VERSION" in
*-nightly.*) CHANNEL=nightly ;;
*-beta.* | *-rc.*) CHANNEL=beta ;;
*) CHANNEL=stable ;;
esac

# The app reports the extension's version and the updater compares it with
# the channel's, so stamp the tag's version into this checkout first.
node -e '
const fs = require("node:fs");
const file = "apps/hitchquill-code/extension/package.json";
const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
pkg.version = process.argv[1];
fs.writeFileSync(file, `${JSON.stringify(pkg, null, "\t")}\n`);
' "$VERSION"

for ARCH in $ARCHES; do
	echo "Building HitchQuill Code $VERSION for macOS $ARCH"
	# The build is opened for the smoke test before it is signed for release.
	# Under its own identifier macOS does not mix its permission entries with the
	# installed app's (see code-oss-build.sh).
	HITCHQUILL_ADHOC_IDENTIFIER=dev.hitchquill.code.build VSCODE_ARCH="$ARCH" \
		bash scripts/code-oss-build.sh package
	APP="apps/hitchquill-code/.build/VSCode-darwin-$ARCH/HitchQuill Code.app"
	# The smoke test opens the packaged app. A failed run can leave that app
	# running, and a later run on a busy Mac then times out, so stop it either way
	# and try once more before giving up.
	stop_smoke_app() {
		pkill -f "$REPO_ROOT/apps/hitchquill-code/.build/VSCode-darwin-$ARCH" 2>/dev/null || true
	}
	trap stop_smoke_app EXIT
	# Its own home folder too: on a release Mac someone also uses, the smoke
	# app would otherwise share ~/.hitchquill (and its running agent daemons)
	# with the installed HitchQuill, restart them under that person, and carry
	# their Tandem folders over as a side effect.
	smoke() {
		SMOKE_HOME="$(mktemp -d "${TMPDIR:-/tmp}/hitchquill-smoke-home-XXXXXX")"
		[ -f "$HOME/.gitconfig" ] && cp "$HOME/.gitconfig" "$SMOKE_HOME/"
		# macOS looks for keychains under $HOME: without them Electron's safe
		# storage puts up a "Keychain Not Found" dialog (whose default button
		# resets the person's login keychain) and the smoke test stalls.
		mkdir -p "$SMOKE_HOME/Library"
		ln -s "$HOME/Library/Keychains" "$SMOKE_HOME/Library/Keychains"
		HOME="$SMOKE_HOME" node scripts/hitchquill-code-renderer-smoke.mjs "$APP" "$REPO_ROOT"
		local status=$?
		rm -rf "${SMOKE_HOME:?}"
		return $status
	}
	if ! smoke; then
		echo "The packaged app's smoke test failed; stopping it and trying once more." >&2
		stop_smoke_app
		sleep 10
		smoke
	fi
	stop_smoke_app
	# Apple silicon won't run unsigned binaries at all, and any signature is
	# enough when the download isn't quarantined. Prefer this Mac's release
	# identity (scripts/setup-mac-signing-identity.sh): every build then has the
	# same designated requirement, so the keychain keeps trusting the app across
	# updates instead of asking for the password after each one. Without it the
	# build is signed ad hoc, which the keychain sees as a new program every time.
	SIGN_DIR="${HITCHQUILL_SIGNING_DIR:-$HOME/.hitchquill-release}"
	SIGN_NAME="${HITCHQUILL_SIGNING_NAME:-HitchQuill Code Release}"
	SIGN_KEYCHAIN="$SIGN_DIR/signing.keychain-db"
	SIGN_IDENTITY="-"
	if [[ -f "$SIGN_KEYCHAIN" && -f "$SIGN_DIR/keychain-password" ]]; then
		security unlock-keychain -p "$(cat "$SIGN_DIR/keychain-password")" "$SIGN_KEYCHAIN"
		# codesign only finds identities in keychains on the search list.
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
	# An ad hoc release is a new program to macOS: every person who installs it
	# is asked for files, photos and the keychain again. Never ship one by
	# accident; HITCHQUILL_ALLOW_ADHOC_RELEASE=1 says it is on purpose.
	if [[ "$SIGN_IDENTITY" == "-" && "${HITCHQUILL_ALLOW_ADHOC_RELEASE:-}" != "1" ]]; then
		echo "Refusing to publish an ad hoc signed release. Run scripts/setup-mac-signing-identity.sh, or set HITCHQUILL_ALLOW_ADHOC_RELEASE=1 to publish one anyway." >&2
		exit 1
	fi
	codesign --force --deep --sign "$SIGN_IDENTITY" "$APP"
	codesign --verify --deep --strict "$APP"
	if [[ "$SIGN_IDENTITY" != "-" ]]; then
		codesign -d -r- "$APP" 2>&1 | grep -q 'identifier "dev.hitchquill.code" and certificate leaf' ||
			{ echo "Signed app does not have the stable designated requirement." >&2; exit 1; }
	fi
	ditto -c -k --sequesterRsrc --keepParent "$APP" "$OUT/hitchquill-code-macos-$ARCH.zip"
done

bash scripts/upload-release-assets.sh "$VERSION" "$OUT"/*.zip

node scripts/generate-release-metadata.mjs \
	--version "$VERSION" \
	--channel "$CHANNEL" \
	--sequence "$CI_PIPELINE_IID" \
	--base-url "$PUBLIC_BASE_URL/v1/updates/assets/$VERSION" \
	--release-notes-url "${CI_PROJECT_URL:-https://gitlab.example.com}/-/releases/v$VERSION" \
	--minimum-supported-version "${HITCHQUILL_MINIMUM_SUPPORTED_VERSION:-0.0.0}" \
	--rollout "${HITCHQUILL_ROLLOUT_PERCENTAGE:-100}" \
	--key-id "$HITCHQUILL_UPDATE_KEY_ID" \
	--artifacts "$OUT" \
	--output release/metadata

# Keep a long-lived signed manifest for this version and list it, so a person can
# install it by name later ("Install a different version…"). Before the channel
# is moved, so a failure here does not leave a release half published. The summary
# is what the release changed: the last non-merge commit's subject.
node scripts/update-metadata.mjs archive \
	--channel "$CHANNEL" \
	--summary "$(git log --no-merges -1 --format=%s)"

CHANNEL_BASE="$CI_API_V4_URL/projects/$CI_PROJECT_ID/packages/generic/hitchquill/channels"
curl --fail --location --retry 3 --header "JOB-TOKEN: $CI_JOB_TOKEN" \
	--upload-file "release/metadata/$CHANNEL.json" "$CHANNEL_BASE/$CHANNEL.json"

printf '# HitchQuill %s\n\nInstall or update on a Mac:\n\n```bash\ncurl -fsSL %s/install | bash\n```\n\nBuilt from `%s`.\n' \
	"$VERSION" "$PUBLIC_BASE_URL" "${CI_COMMIT_SHA:-unknown}" >release/notes.md
node scripts/create-gitlab-release.mjs "$VERSION" release/notes.md "$OUT"/*.zip
echo "Published HitchQuill Code $VERSION to the $CHANNEL channel."
