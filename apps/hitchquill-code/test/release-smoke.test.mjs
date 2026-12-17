import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	createSmokeEnvironment,
	redactDiagnostics,
} from "../../../scripts/hitchquill-code-smoke-harness.mjs";

const read = (path) =>
	readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");

// Chat and run history became plain JSON ("no history key to lose"), but the
// packaged-app smoke test still demanded encrypted files with no plaintext
// prompt, so the Mac release job failed at it on every build.

test("the packaged-app smoke test expects plain history, not encryption", () => {
	const smoke = read("scripts/hitchquill-code-renderer-smoke.mjs");
	assert.doesNotMatch(smoke, /not fully encrypted/);
	assert.doesNotMatch(smoke, /hitchquill-encrypted-session-store/);
	assert.doesNotMatch(smoke, /contains plaintext prompt/);
	assert.doesNotMatch(smoke, /enc1:/);
	// What it still checks: the prompt is saved and readable, files survive a
	// daemon restart, and the run's lifecycle was recorded.
	assert.match(smoke, /is not in the saved chat history/);
	assert.match(smoke, /Daemon restart lost saved chat history/);
	assert.match(smoke, /Daemon restart lost canonical run history/);
	assert.match(smoke, /canonical run lifecycle was incomplete/);
});

test("the release stops the app a smoke test leaves running and tries once more", () => {
	const release = read("scripts/release-mac.sh");
	assert.match(release, /stop_smoke_app\(\) \{/);
	assert.match(release, /trap stop_smoke_app EXIT/);
	assert.match(release, /trying once more/);
	// The stop is scoped to this build's own app, never a person's HitchQuill.
	assert.match(
		release,
		/pkill -f "\$REPO_ROOT\/apps\/hitchquill-code\/\.build\/VSCode-darwin-\$ARCH"/,
	);
});

// The smoke app inherited the whole CI environment and its verbose log printed
// it into the job log (cloud key ids, registry settings).

test("the smoke app gets a short allowlist of variables, not the CI environment", () => {
	const environment = createSmokeEnvironment(
		{
			PATH: "/usr/bin",
			HOME: "/Users/runner",
			AWS_ACCESS_KEY_ID: "AKIAEXAMPLE",
			STEWARDSHIP_AWS_ACCESS_KEY_ID: "AKIAEXAMPLE",
			PYPI_PROD_PASS: "hunter2",
			DOCKER_RO_USER: "svc",
			DATABRICKS_HOST: "https://example.test",
			CI_JOB_TOKEN: "x",
		},
		"/private/tmp/hitchquill-smoke/sessions.json",
	);
	for (const name of Object.keys(environment))
		assert.doesNotMatch(
			name,
			/AWS|PYPI|DOCKER|DATABRICKS|^CI_/,
			`${name} must not reach the app`,
		);
	assert.equal(environment.PATH, "/usr/bin");
	assert.equal(environment.HOME, "/Users/runner");
});

test("a failing smoke run prints no environment dump and no credential lines", () => {
	const printed = redactDiagnostics(
		[
			"[main] getUnixShellEnvironment#result {",
			"  PYPI_PROD_PASS: '[MASKED]',",
			"  STEWARDSHIP_AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE',",
			"  CI_PROJECT_TITLE: 'HitchQuill',",
			"}",
			"api_key=abc123 was rejected",
			"The prompt is not in the saved chat history",
		].join("\n"),
	);
	assert.doesNotMatch(printed, /AKIA|MASKED|CI_PROJECT_TITLE|abc123/);
	assert.match(printed, /The prompt is not in the saved chat history/);
});
