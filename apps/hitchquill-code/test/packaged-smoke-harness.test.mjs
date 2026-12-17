import assert from "node:assert/strict";
import {
	access,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
	cleanupSmokeProfile,
	createSmokeEnvironment,
	redactDiagnostics,
	smokeRuntimeDirectory,
} from "../../../scripts/hitchquill-code-smoke-harness.mjs";

test("packaged smoke environment is hermetic and injects only test controls", () => {
	const environment = createSmokeEnvironment(
		{
			PATH: "/usr/bin",
			HITCHQUILL_PROVIDER_KIND: "external",
			HITCHQUILL_SESSION_STORE: "/user/history.json",
			OPENAI_API_KEY: "must-not-leak",
			GITHUB_TOKEN: "must-not-leak",
			PASSWORD: "must-not-leak",
			// Names the old filter let through: a CI runner's cloud and registry
			// credentials ended up in the app's environment and its verbose log.
			AWS_ACCESS_KEY_ID: "must-not-leak",
			PYPI_PROD_PASS: "must-not-leak",
			DATABRICKS_HOST: "must-not-leak",
			HOME: "/Users/someone",
			LANG: "C.UTF-8",
		},
		"/private/tmp/hitchquill-smoke/sessions.json",
	);

	assert.deepEqual(environment, {
		PATH: "/usr/bin",
		HOME: "/Users/someone",
		LANG: "C.UTF-8",
		HITCHQUILL_SMOKE_PROVIDER: "fake",
		HITCHQUILL_SESSION_STORE: "/private/tmp/hitchquill-smoke/sessions.json",
		HITCHQUILL_STATE_HOME: "/private/tmp/hitchquill-smoke",
		XDG_RUNTIME_DIR: smokeRuntimeDirectory("/private/tmp/hitchquill-smoke"),
		HITCHQUILL_SKIP_DEFAULT_CONFIG: "1",
	});
});

test("packaged smoke cleanup removes temporary state unless explicitly preserved", async () => {
	const profile = await mkdtemp(
		path.join(tmpdir(), "hitchquill-smoke-contract-"),
	);
	const runtime = smokeRuntimeDirectory(profile);
	await writeFile(path.join(profile, "sessions.json"), "encrypted-state");
	await mkdir(runtime, { recursive: true });
	await writeFile(path.join(runtime, "socket-state"), "runtime-state");

	const preserved = await cleanupSmokeProfile(profile, { keepProfile: true });
	assert.equal(preserved.removed, false);
	await access(path.join(profile, "sessions.json"));

	const removed = await cleanupSmokeProfile(profile);
	assert.equal(removed.removed, true);
	await assert.rejects(access(profile));
	await assert.rejects(access(runtime));
	await rm(profile, { recursive: true, force: true });
});

test("renderer smoke wires the hermetic harness through daemon restart recovery", async () => {
	const smoke = await readFile(
		new URL(
			"../../../scripts/hitchquill-code-renderer-smoke.mjs",
			import.meta.url,
		),
		"utf8",
	);
	assert.match(smoke, /createSmokeEnvironment\(\s*process\.env/);
	assert.match(smoke, /cleanupSmokeProfile\(profile/);
	assert.match(smoke, /HitchQuill: Restart Agent Daemon/);
	assert.match(smoke, /assertSessionStoreRetained/);
	assert.match(smoke, /daemon-restart-recovery\.png/);
});

test("re-registering a host output channel safely recreates its log", async () => {
	const source = await readFile(
		new URL(
			"../../../vendor/code-oss/src/vs/workbench/contrib/output/common/outputChannelModel.ts",
			import.meta.url,
		),
		"utf8",
	);
	assert.match(
		source,
		/this\.fileService\.createFile\(file, undefined, \{ overwrite: true \}\)/,
	);
});
