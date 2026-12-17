#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 2 ]]; then
	echo "usage: scripts/upload-release-assets.sh <version> <file> [file...]" >&2
	exit 2
fi
: "${CI_API_V4_URL:?CI_API_V4_URL is required}"
: "${CI_PROJECT_ID:?CI_PROJECT_ID is required}"
: "${CI_JOB_TOKEN:?CI_JOB_TOKEN is required}"

version="$1"
shift
base="$CI_API_V4_URL/projects/$CI_PROJECT_ID/packages/generic/hitchquill/$version"
for file in "$@"; do
	if [[ ! -f "$file" ]]; then
		echo "missing release file: $file" >&2
		exit 1
	fi
	name="$(basename "$file")"
	if curl --silent --show-error --fail \
		--header "JOB-TOKEN: $CI_JOB_TOKEN" \
		"$base/$name" >/dev/null 2>&1; then
		echo "refusing to replace immutable asset: $version/$name" >&2
		exit 1
	fi
	curl --fail --location --retry 3 \
		--header "JOB-TOKEN: $CI_JOB_TOKEN" \
		--upload-file "$file" \
		"$base/$name"
done
