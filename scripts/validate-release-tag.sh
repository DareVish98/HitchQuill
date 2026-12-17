#!/usr/bin/env bash
set -euo pipefail

: "${CI_COMMIT_TAG:?release validation only runs for tags}"
: "${CI_COMMIT_SHA:?CI_COMMIT_SHA is required}"
: "${CI_API_V4_URL:?CI_API_V4_URL is required}"
: "${CI_PROJECT_ID:?CI_PROJECT_ID is required}"
: "${CI_JOB_TOKEN:?CI_JOB_TOKEN is required}"
: "${RELEASE_TAG_GPG_PUBLIC_KEYS:?protected file variable RELEASE_TAG_GPG_PUBLIC_KEYS is required}"

if [[ ! "$CI_COMMIT_TAG" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$ ]]; then
	echo "release tag must be semantic versioning prefixed with v" >&2
	exit 1
fi

version="${CI_COMMIT_TAG#v}"
git fetch --force origin "refs/tags/$CI_COMMIT_TAG:refs/tags/$CI_COMMIT_TAG"
if [[ "$(git rev-list -n 1 "$CI_COMMIT_TAG")" != "$CI_COMMIT_SHA" ]]; then
	echo "tag does not resolve to the pipeline commit" >&2
	exit 1
fi
gpg --batch --import "$RELEASE_TAG_GPG_PUBLIC_KEYS"
git verify-tag "$CI_COMMIT_TAG"

package_url="$CI_API_V4_URL/projects/$CI_PROJECT_ID/packages/generic/hitchquill/$version"
if curl --silent --show-error --fail \
	--header "JOB-TOKEN: $CI_JOB_TOKEN" \
	"$package_url/release.json" >/dev/null 2>&1; then
	echo "immutable package version $version already exists" >&2
	exit 1
fi
if curl --silent --show-error --fail \
	--header "JOB-TOKEN: $CI_JOB_TOKEN" \
	"$CI_API_V4_URL/projects/$CI_PROJECT_ID/releases/$CI_COMMIT_TAG" >/dev/null 2>&1; then
	echo "immutable GitLab release $CI_COMMIT_TAG already exists" >&2
	exit 1
fi

printf '{"version":"%s","tag":"%s","commit":"%s"}\n' \
	"$version" "$CI_COMMIT_TAG" "$CI_COMMIT_SHA" > release.json
