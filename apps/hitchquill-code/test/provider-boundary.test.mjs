import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const boundary = await readFile(
	new URL("../extension/src/providerBoundary.ts", import.meta.url),
	"utf8",
);
const extension = await readFile(
	new URL("../extension/src/extension.ts", import.meta.url),
	"utf8",
);
const chat = await readFile(
	new URL("../extension/src/chat.ts", import.meta.url),
	"utf8",
);
const chatScript = await readFile(
	new URL("../extension/media/chat.js", import.meta.url),
	"utf8",
);
const manifest = JSON.parse(
	await readFile(new URL("../extension/package.json", import.meta.url), "utf8"),
);

test("every supported provider has an explicit data-boundary disclosure", () => {
	assert.match(boundary, /input\.kind === "databricks"/);
	assert.match(boundary, /input\.kind === "local" && loopback/);
	assert.match(boundary, /OpenAI-compatible provider/);
	assert.match(boundary, /prompts, selected source\/context/);
	assert.match(boundary, /retention and training terms apply/);
	assert.match(boundary, /excludes prompts, source, secrets, file paths/);
});

test("provider disclosure is reachable in-product", () => {
	assert.match(extension, /hitchquill\.inspectProviderDataBoundary/);
	assert.match(chat, /What leaves this device\?/);
	assert.match(chat, /message\.type === "providerBoundary"/);
	assert.match(chatScript, /empty-provider-boundary/);
	assert.ok(
		manifest.contributes.commands.some(
			(item) => item.command === "hitchquill.inspectProviderDataBoundary",
		),
	);
});
