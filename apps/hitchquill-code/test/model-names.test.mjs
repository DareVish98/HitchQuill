import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const load = async (entry) => {
	const output = await build({
		entryPoints: [path.join(here, entry)],
		bundle: true,
		platform: "node",
		format: "esm",
		write: false,
		loader: { ".svg": "text" },
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
	);
};

const IDS = [
	"databricks-claude-opus-5-5",
	"team_claude-sonnet-4-5",
	"claude-3-5-haiku",
	"claude-fable-5-2",
	"databricks-gpt-6-astra",
	"gpt-6-2-sol",
	"gemini-3-1-flash-lite",
	"meta-llama-3-3-70b-instruct",
	"grok-4-7",
	"qwen35-coder",
	"coder",
	"auto",
	"",
];

test("the extension's model names match the chat's", async () => {
	const ext = await load("../extension/src/modelNames.ts");
	const chat = await load("../extension/media/chat-ui.mjs");
	for (const id of IDS)
		assert.equal(ext.modelDisplayName(id), chat.modelDisplayName(id), id);
	assert.equal(
		ext.modelLabel({ id: "databricks-claude-opus-5-5" }),
		"Opus 5.5",
	);
	assert.equal(
		ext.modelLabel({
			id: "databricks-gpt-6-astra",
			displayName: "databricks-gpt-6-astra",
		}),
		"GPT-6 Astra",
	);
	assert.equal(
		ext.modelLabel({ id: "x", displayName: "My model" }),
		"My model",
	);
});
