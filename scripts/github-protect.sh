#!/usr/bin/env bash
# Locks down the GitHub repository so only the owner can merge to main, create
# a tag or publish a release. Run it once, as the
# repository owner, after the first push (it is safe to run again):
#
#   gh auth login            # as the owner
#   scripts/github-protect.sh [owner/repo]
#
# What it sets:
# - main: changes only through pull requests, with one approving review from a
#   code owner (.github/CODEOWNERS), the CI check passing, conversations
#   resolved, stale approvals dismissed on new pushes, linear history, and no
#   force pushes or deletion. Only repository admins can update main at all, and
#   only by merging a pull request: an approved pull request still cannot be
#   merged by anyone else with write access. Keep the owner the only admin.
# - Tags: only repository admins can create, move or delete any tag (a v* tag
#   starts the release and image workflows).
# - Actions: the workflow token is read-only by default and cannot approve pull
#   requests; workflows from forks wait for approval for every outside
#   contributor; only GitHub's own and Docker's actions may run, pinned to a
#   full commit SHA.
# - Environments: `release` (publishing a release or images) waits for the
#   owner's approval and runs only for v* tags; `update-signing` (the scheduled
#   re-sign of the update manifest) runs only from main.
# - Security: Dependabot alerts and security updates, secret scanning with push
#   protection, and private vulnerability reporting.
# - Merging: squash only, branches deleted after merge, no auto-merge.
# - Wiki: off (a public wiki can be open to edits from anyone).
set -euo pipefail

REPO="${1:-DareVish98/HitchQuill}"
OWNER_LOGIN="${REPO%%/*}"
api() { gh api -H "Accept: application/vnd.github+json" -H "X-GitHub-Api-Version: 2022-11-28" "$@"; }

OWNER_ID="$(api "users/$OWNER_LOGIN" --jq .id)"
echo "Protecting $REPO (owner id $OWNER_ID)"

echo "- merge settings and security features"
api -X PATCH "repos/$REPO" --input - >/dev/null <<JSON
{
  "allow_squash_merge": true,
  "allow_merge_commit": false,
  "allow_rebase_merge": false,
  "allow_auto_merge": false,
  "delete_branch_on_merge": true,
  "allow_update_branch": true,
  "web_commit_signoff_required": false,
  "has_wiki": false,
  "security_and_analysis": {
    "secret_scanning": { "status": "enabled" },
    "secret_scanning_push_protection": { "status": "enabled" }
  }
}
JSON
api -X PUT "repos/$REPO/vulnerability-alerts" >/dev/null
api -X PUT "repos/$REPO/automated-security-fixes" >/dev/null
api -X PUT "repos/$REPO/private-vulnerability-reporting" >/dev/null

echo "- Actions: read-only token, fork pull requests need approval"
api -X PUT "repos/$REPO/actions/permissions/workflow" --input - >/dev/null <<JSON
{ "default_workflow_permissions": "read", "can_approve_pull_request_reviews": false }
JSON
api -X PUT "repos/$REPO/actions/permissions/fork-pr-contributor-approval" --input - >/dev/null <<JSON
{ "approval_policy": "all_external_contributors" }
JSON
api -X PUT "repos/$REPO/actions/permissions" --input - >/dev/null <<JSON
{ "enabled": true, "allowed_actions": "selected", "sha_pinning_required": true }
JSON
api -X PUT "repos/$REPO/actions/permissions/selected-actions" --input - >/dev/null <<JSON
{ "github_owned_allowed": true, "verified_allowed": false, "patterns_allowed": ["docker/*"] }
JSON

# Replaces a ruleset of the same name, so the script can run again.
ruleset() {
	local name="$1" body="$2" existing
	existing="$(api "repos/$REPO/rulesets" --jq ".[] | select(.name == \"$name\") | .id" || true)"
	if [[ -n "$existing" ]]; then
		api -X PUT "repos/$REPO/rulesets/$existing" --input - >/dev/null <<<"$body"
	else
		api -X POST "repos/$REPO/rulesets" --input - >/dev/null <<<"$body"
	fi
}

echo "- ruleset: protect main (only admins merge)"
ruleset "Protect main" '{
  "name": "Protect main",
  "target": "branch",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "bypass_actors": [
    { "actor_id": 5, "actor_type": "RepositoryRole", "bypass_mode": "pull_request" }
  ],
  "rules": [
    { "type": "update" },
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    { "type": "required_linear_history" },
    { "type": "pull_request", "parameters": {
        "required_approving_review_count": 1,
        "require_code_owner_review": true,
        "dismiss_stale_reviews_on_push": true,
        "require_last_push_approval": true,
        "required_review_thread_resolution": true,
        "allowed_merge_methods": ["squash"]
    } },
    { "type": "required_status_checks", "parameters": {
        "strict_required_status_checks_policy": true,
        "required_status_checks": [ { "context": "check" } ]
    } }
  ]
}'

echo "- ruleset: tags (only admins)"
ruleset "Release tags" '{
  "name": "Release tags",
  "target": "tag",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["~ALL"], "exclude": [] } },
  "bypass_actors": [
    { "actor_id": 5, "actor_type": "RepositoryRole", "bypass_mode": "always" }
  ],
  "rules": [ { "type": "creation" }, { "type": "update" }, { "type": "deletion" } ]
}'

echo "- environment: release (owner approves, v* tags only)"
api -X PUT "repos/$REPO/environments/release" --input - >/dev/null <<JSON
{
  "wait_timer": 0,
  "prevent_self_review": false,
  "reviewers": [ { "type": "User", "id": $OWNER_ID } ],
  "deployment_branch_policy": { "protected_branches": false, "custom_branch_policies": true }
}
JSON
api "repos/$REPO/environments/release/deployment-branch-policies" --jq '.branch_policies[].name' | grep -qx 'v*' ||
	api -X POST "repos/$REPO/environments/release/deployment-branch-policies" -f name='v*' -f type=tag >/dev/null

echo "- environment: update-signing (main only)"
api -X PUT "repos/$REPO/environments/update-signing" --input - >/dev/null <<JSON
{ "deployment_branch_policy": { "protected_branches": false, "custom_branch_policies": true } }
JSON
api "repos/$REPO/environments/update-signing/deployment-branch-policies" --jq '.branch_policies[].name' | grep -qx 'main' ||
	api -X POST "repos/$REPO/environments/update-signing/deployment-branch-policies" -f name=main -f type=branch >/dev/null

echo "Done. Put HITCHQUILL_UPDATE_PRIVATE_KEY_B64 (if you sign updates) in the"
echo "release and update-signing environments' secrets, not the repository's."
