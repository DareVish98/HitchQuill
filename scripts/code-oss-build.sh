#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STAGE="${HITCHQUILL_CODE_STAGE:-apps/hitchquill-code/.build/code-oss}"
if [[ "$STAGE" != /* ]]; then
	STAGE="$REPO_ROOT/$STAGE"
fi

MODE="${1:-dev}"
NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
if (( NODE_MAJOR < 22 )); then
	echo "HitchQuill Code requires Node 22 or newer (found $(node --version)); use the version in vendor/code-oss/.nvmrc." >&2
	exit 1
fi
node "$REPO_ROOT/scripts/generate-brand-assets.mjs" --check
if [[ "$MODE" == "package" ]]; then
	node "$REPO_ROOT/scripts/code-oss-stage.mjs" --clean --copy-node-modules
	export HITCHQUILL_CODE_EXTENSION_DIR="$STAGE/extensions/hitchquill"
	node "$REPO_ROOT/scripts/bundle-agent.mjs"
	node "$REPO_ROOT/scripts/bundle-code-extension.mjs"
	node "$REPO_ROOT/scripts/bundle-cli.mjs"
	unset HITCHQUILL_CODE_EXTENSION_DIR
else
	node "$REPO_ROOT/scripts/bundle-agent.mjs"
	node "$REPO_ROOT/scripts/bundle-code-extension.mjs"
	node "$REPO_ROOT/scripts/bundle-cli.mjs"
	node "$REPO_ROOT/scripts/code-oss-stage.mjs" --clean
fi

if [[ ! -d "$STAGE/node_modules" ]]; then
	echo "Code OSS dependencies are unavailable in the staged tree."
	echo "Install them in vendor/code-oss through the approved bootstrap process, then rerun."
	exit 1
fi

if [[ ! -f "$STAGE/extensions/hitchquill/out/extension.js" ]]; then
	echo "Bundled HitchQuill extension is missing from the staged tree." >&2
	exit 1
fi

ARCH="${VSCODE_ARCH:-$(node -p "process.arch === 'arm64' ? 'arm64' : 'x64'")}"
if [[ "$MODE" == "package" ]]; then
	node "$REPO_ROOT/scripts/code-oss-native-bindings.mjs" prepare "$STAGE" "$ARCH"
fi

cd "$STAGE"

case "$MODE" in
	dev)
		echo "Compiling HitchQuill Code workbench"
		npm run compile-client
		;;
	run)
		npm run compile-client
		exec ./scripts/code.sh
		;;
	package)
		case "$(uname -s)" in
			Darwin) TARGET="vscode-darwin-$ARCH" ;;
			Linux) TARGET="vscode-linux-$ARCH" ;;
			*) echo "Package target is not configured for $(uname -s)." >&2; exit 2 ;;
		esac
		# The staged Code OSS tree has no .git directory. Its package task uses
		# BUILD_SOURCEVERSION to stamp product.json; without a commit the
		# workbench treats a packaged app as a development build and loads AMD
		# modules (including xterm) from node_modules instead of node_modules.asar.
		if [[ ! "${BUILD_SOURCEVERSION:-}" =~ ^[0-9a-fA-F]{40}$ ]]; then
			BUILD_SOURCEVERSION="$(git -C "$REPO_ROOT" rev-parse --verify HEAD)" || {
				echo "Cannot package HitchQuill Code without a source commit." >&2
				exit 1
			}
		fi
		export BUILD_SOURCEVERSION
		npm run gulp -- "$TARGET"
		OUTPUT_ROOT="$(dirname "$STAGE")/VSCode-${TARGET#vscode-}"
		if [[ "$(uname -s)" == "Darwin" ]]; then
			PACKAGED_APP="$OUTPUT_ROOT/HitchQuill Code.app"
		else
			PACKAGED_APP="$OUTPUT_ROOT"
		fi
		node "$REPO_ROOT/scripts/code-oss-native-bindings.mjs" verify-app "$PACKAGED_APP" "$ARCH"
		node "$REPO_ROOT/scripts/verify-hitchquill-package.mjs" "$PACKAGED_APP"
		if [[ "$(uname -s)" == "Darwin" ]]; then
			# The packager leaves only a linker signature whose identifier is
			# "Electron". macOS does not register an app like that for desktop
			# notifications, so HitchQuill Code never gets to show its own. An ad hoc
			# signature gives the bundle its real identifier. Release builds are
			# signed again with their own identity.
			codesign --force --deep --sign - "$PACKAGED_APP"
			# macOS keeps a person's permissions (files, photos, screen) per
			# identifier AND per exact signature. An ad hoc build is a new
			# signature every time, so a build that CI or a release job opens
			# under the real "dev.hitchquill.code" leaves entries that never match the
			# installed app, and the person is asked again after every update. Set
			# HITCHQUILL_ADHOC_IDENTIFIER and this build is a different app to macOS.
			if [[ -n "${HITCHQUILL_ADHOC_IDENTIFIER:-}" ]]; then
				codesign --force --sign - --identifier "$HITCHQUILL_ADHOC_IDENTIFIER" "$PACKAGED_APP"
			fi
			codesign --verify --deep --strict "$PACKAGED_APP"
		fi
		;;
	*)
		echo "usage: scripts/code-oss-build.sh [dev|run|package]" >&2
		exit 2
		;;
esac
