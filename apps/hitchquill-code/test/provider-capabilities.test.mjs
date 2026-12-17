import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const rpc = await readFile(
	new URL("../extension/src/rpc.ts", import.meta.url),
	"utf8",
);
const extension = await readFile(
	new URL("../extension/src/extension.ts", import.meta.url),
	"utf8",
);

test("prompt dispatch uses available capabilities without waiting indefinitely for discovery", () => {
	const promptStart = rpc.indexOf("async prompt(");
	const promptEnd = rpc.indexOf("async resumeSession(", promptStart);
	const prompt = rpc.slice(promptStart, promptEnd);
	assert.match(prompt, /await optionalPromptDiscovery\(/);
	assert.match(prompt, /if \(negotiated\)/);
	assert.match(prompt, /!negotiated\.capabilities\.chat/);
	assert.match(prompt, /!negotiated\.capabilities\.streaming/);
	assert.match(prompt, /!negotiated\.capabilities\.tools/);
	assert.match(prompt, /!negotiated\.capabilities\.imageInput/);
	assert.match(prompt, /!negotiated\.capabilities\.reasoningEffort/);
	assert.match(prompt, /reasoningEffort !== "none"/);
	assert.ok(
		prompt.indexOf("does not support") < prompt.indexOf("this.client.prompt"),
		"unsupported requests must fail before JSON-RPC prompt dispatch",
	);
});

test("packaged deterministic provider has one coherent pre-dispatch path", () => {
	assert.match(rpc, /function usesDeterministicFakeProvider\(\)/);
	assert.match(rpc, /process\.env\.HITCHQUILL_SMOKE_PROVIDER === "fake"/);
	assert.match(rpc, /process\.env\.HITCHQUILL_PROVIDER === "fake"/);
	assert.match(rpc, /function deterministicFakeCapabilities/);
	assert.match(
		rpc,
		/if \(usesDeterministicFakeProvider\(\)\) return \[deterministicFakeModel\]/,
	);
	assert.match(
		rpc,
		/return deterministicFakeCapabilities\(model \|\| configuredChatModel\(\)\)/,
	);
	assert.match(rpc, /Unsupported HitchQuill provider kind/);
});

test("model picker omits models that cannot run the HitchQuill agent loop", () => {
	assert.match(extension, /const compatibleModels = models\.filter/);
	assert.match(extension, /model\.supportsChat !== false/);
	assert.match(extension, /model\.supportsStreaming !== false/);
	assert.match(extension, /model\.supportsTools !== false/);
	assert.match(extension, /No discovered model supports HitchQuill chat/);
});

test("readiness preserves actionable provider health categories", () => {
	assert.match(rpc, /PROVIDER_UNAUTHORIZED/);
	assert.match(rpc, /PROVIDER_MISCONFIGURED/);
	assert.match(rpc, /PROVIDER_OFFLINE/);
	assert.match(rpc, /hitchquill:\/\/diagnostics\/provider/);
});

test("provider test does not restart active runs and checks the selected model", () => {
	const start = extension.indexOf('command("hitchquill.testProvider"');
	const end = extension.indexOf('command("hitchquill.selectModel"', start);
	const command = extension.slice(start, end);
	assert.ok(start >= 0 && end > start);
	assert.doesNotMatch(command, /daemon\.restart\(\)/);
	assert.match(command, /await daemon\.start\(\)/);
	assert.match(
		command,
		/daemon\.getProviderCapabilities\(true, configuredChatModel\(\)\)/,
	);
	assert.match(command, /withProviderTestTimeout/);
});
