#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
	echo "This development launcher is only for macOS." >&2
	exit 2
fi
if [[ $# -lt 1 ]]; then
	echo "usage: scripts/run-hitchquill-code-ephemeral-macos.sh <HitchQuill Code.app> [workspace]" >&2
	exit 2
fi

APP_PATH="$1"
WORKSPACE="${2:-$PWD}"
EXECUTABLE="$APP_PATH/Contents/MacOS/HitchQuill Code"
if [[ ! -x "$EXECUTABLE" ]]; then
	echo "HitchQuill Code executable not found: $EXECUTABLE" >&2
	exit 2
fi

SIGNATURE="$(codesign -dvvv "$APP_PATH" 2>&1 || true)"
if [[ "$SIGNATURE" != *"Signature=adhoc"* ]]; then
	echo "Refusing ephemeral mode for a signed production/development build." >&2
	echo "Launch signed builds normally so their persistent credential store is tested." >&2
	exit 2
fi

PROFILE="$(mktemp -d "${TMPDIR:-/tmp}/hitchquill-code-ephemeral.XXXXXX")"
cleanup() {
	rm -rf "$PROFILE"
}
trap cleanup EXIT INT TERM

echo "Launching isolated nonpersistent HitchQuill profile: $PROFILE"
echo "Credentials entered in this profile are discarded when HitchQuill exits."
HITCHQUILL_SESSION_STORE="$PROFILE/sessions.json" "$EXECUTABLE" \
	--user-data-dir "$PROFILE/user-data" \
	--shared-data-dir "$PROFILE/shared-data" \
	--extensions-dir "$PROFILE/extensions" \
	--use-inmemory-secretstorage \
	"$WORKSPACE"
