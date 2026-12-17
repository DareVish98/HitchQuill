import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const extension = (path) =>
	readFile(new URL(`../extension/src/${path}`, import.meta.url), "utf8");
const core = (path) =>
	readFile(
		new URL(
			`../../../vendor/code-oss/src/vs/sessions/contrib/providers/hitchquill/${path}`,
			import.meta.url,
		),
		"utf8",
	);

test("Agents session settings use daemon ids and forward model capabilities", async () => {
	const [provider, bridge, native, picker] = await Promise.all([
		core("browser/hitchquillSessionsProvider.ts"),
		extension("hitchquillSessionsBridge.ts"),
		extension("nativeChat.ts"),
		core("browser/hitchquillEffortPicker.ts"),
	]);
	for (const setting of [
		"SetMode",
		"SetEffort",
		"SetPermissionMode",
		"SetMultitask",
	]) {
		assert.match(
			provider,
			new RegExp(`${setting}, session\\.repoRoot, session\\.daemonSessionId`),
		);
	}
	assert.match(provider, /vision: model\.supportsImageInput/);
	assert.match(bridge, /reasoningEffortLevels: model\.reasoningEffortLevels/);
	// Multitask is gone: the native chat no longer forwards it.
	assert.doesNotMatch(native, /multitaskEnabled/);
	assert.match(native, /user-attached chat/);
	assert.match(picker, /getModelReasoningEffortLevels/);
});

test("Agents offers multitask and usage controls", async () => {
	const [main, picker] = await Promise.all([
		readFile(
			new URL(
				"../../../vendor/code-oss/src/vs/sessions/sessions.common.main.ts",
				import.meta.url,
			),
			"utf8",
		),
		core("browser/hitchquillMultitaskPicker.ts"),
	]);
	assert.match(main, /hitchquillMultitaskPicker\.js/);
	assert.match(picker, /Queue & Multitask/);
	assert.match(picker, /native composer|full HitchQuill composer/i);
	assert.match(picker, /hitchquill\.openUsage/);
	assert.match(picker, /Open Full HitchQuill Chat/);
	const bridge = await extension("hitchquillSessionsBridge.ts");
	assert.match(bridge, /bundle\.chat\.openSession\(sessionId\)/);
	assert.match(bridge, /findBySessionIdInWorkspace\(sessionId, repoRoot\)/);
});
