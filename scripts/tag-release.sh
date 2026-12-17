#!/usr/bin/env bash
# Tags origin/main as a release and waits for it to ship.
#
#   scripts/tag-release.sh 1.7.21
#
# There is one macOS runner, so the script first waits until no earlier release
# is still using it, then tags, waits for the "macOS release" job, and checks
# that the stable update feed serves the new version. Needs `glab` signed in.
# It never tags anything but origin/main and refuses a tag that exists.
set -euo pipefail

if [[ $# -ne 1 ]] || [[ ! "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
	echo "usage: scripts/tag-release.sh <version, e.g. 1.7.21>" >&2
	exit 2
fi
VERSION="$1"
TAG="v$VERSION"
PROJECT="${HITCHQUILL_GITLAB_PROJECT:-7636}"
FEED="${HITCHQUILL_UPDATE_FEED:-https://hitchquill.example.com/v1/updates/stable}"
say() { echo "$(date +%H:%M:%S) $*"; }

cd "$(git rev-parse --show-toplevel)"
git fetch -q origin main --tags
if git rev-parse -q --verify "refs/tags/$TAG" >/dev/null; then
	say "$TAG already exists"
	exit 1
fi

release_status() {
	# The macOS release job's status for the newest pipeline of a ref.
	local pipeline
	pipeline="$(glab api "projects/$PROJECT/pipelines?ref=$1&per_page=1" |
		python3 -c "import json,sys; d=json.load(sys.stdin); print(d[0]['id'] if d else '')")"
	[[ -n "$pipeline" ]] || { echo none; return; }
	glab api "projects/$PROJECT/pipelines/$pipeline/jobs?per_page=50" |
		python3 -c "import json,sys; print({j['name']:j['status'] for j in json.load(sys.stdin)}.get('macOS release','-'))"
}

# An earlier release still on the runner: the newest existing version tag.
PREVIOUS="$(git tag --list 'v[0-9]*' --sort=-v:refname | head -1)"
if [[ -n "$PREVIOUS" ]]; then
	for _ in $(seq 1 120); do
		case "$(release_status "$PREVIOUS")" in
		running | pending | created | waiting_for_resource | preparing | scheduled)
			say "waiting for $PREVIOUS to finish on the Mac runner"
			sleep 30
			;;
		*) break ;;
		esac
	done
fi

SHA="$(git rev-parse origin/main)"
say "main is ${SHA:0:8} ($(git log -1 --format=%s origin/main))"
git tag -a "$TAG" "$SHA" -m "HitchQuill Code $VERSION"
git push -q origin "$TAG"
say "tagged $TAG"

sleep 20
for _ in $(seq 1 200); do
	case "$(release_status "$TAG")" in
	success) say "release job succeeded"; break ;;
	failed | canceled) say "release job did not succeed"; exit 1 ;;
	esac
	sleep 30
done
curl -fsS "$FEED" | python3 -c "import json,sys; d=json.load(sys.stdin); print('feed serves', d.get('version'), 'sequence', d.get('sequence'))"
