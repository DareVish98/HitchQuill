#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 1 ]]; then
	echo "usage: scripts/sign-release.sh <macOS .app> [output zip]" >&2
	exit 2
fi

APP_PATH="$1"
OUTPUT_ZIP="${2:-hitchquill-code-macos.zip}"
: "${APPLE_SIGNING_IDENTITY:?APPLE_SIGNING_IDENTITY is required}"
: "${APPLE_TEAM_ID:?APPLE_TEAM_ID is required}"
: "${APPLE_NOTARY_PROFILE:?APPLE_NOTARY_PROFILE is required}"

if [[ "$APPLE_SIGNING_IDENTITY" != "Developer ID Application:"* ]]; then
	echo "Production releases require a Developer ID Application identity." >&2
	exit 2
fi
if [[ ! "$APPLE_TEAM_ID" =~ ^[A-Z0-9]{10}$ ]]; then
	echo "APPLE_TEAM_ID must be the 10-character signing team identifier." >&2
	exit 2
fi

ENTITLEMENTS="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/vendor/code-oss/build/azure-pipelines/darwin/app-entitlements.plist"
IDENTIFIER="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP_PATH/Contents/Info.plist")"
if [[ "$IDENTIFIER" != "dev.hitchquill.code" ]]; then
	echo "Refusing to sign unexpected bundle identifier: $IDENTIFIER" >&2
	exit 2
fi

codesign --force --deep --options runtime --timestamp \
	--preserve-metadata=entitlements \
	--sign "$APPLE_SIGNING_IDENTITY" "$APP_PATH"
codesign --force --options runtime --timestamp \
	--entitlements "$ENTITLEMENTS" \
	--sign "$APPLE_SIGNING_IDENTITY" "$APP_PATH"
codesign --verify --deep --strict --verbose=2 "$APP_PATH"

SIGNATURE="$(codesign -dvvv "$APP_PATH" 2>&1)"
if [[ "$SIGNATURE" != *"TeamIdentifier=$APPLE_TEAM_ID"* ]]; then
	echo "Signed app team identifier does not match APPLE_TEAM_ID." >&2
	exit 2
fi
if [[ "$SIGNATURE" == *"Signature=adhoc"* ]]; then
	echo "Production package is still ad-hoc signed." >&2
	exit 2
fi
REQUIREMENT="$(codesign -d -r- "$APP_PATH" 2>&1)"
if [[ "$REQUIREMENT" != *'identifier "dev.hitchquill.code"'* ]] ||
	[[ "$REQUIREMENT" != *"anchor apple generic"* ]]; then
	echo "Signed app does not have the stable HitchQuill designated requirement." >&2
	exit 2
fi

ditto -c -k --sequesterRsrc --keepParent "$APP_PATH" "$OUTPUT_ZIP"
xcrun notarytool submit "$OUTPUT_ZIP" \
	--keychain-profile "$APPLE_NOTARY_PROFILE" \
	--team-id "$APPLE_TEAM_ID" \
	--wait
xcrun stapler staple "$APP_PATH"
xcrun stapler validate "$APP_PATH"
