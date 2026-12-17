import assert from "node:assert/strict";
import test from "node:test";
import {
	CanvasCreateParams,
	CanvasUpdateParams,
	ImageWorkflowParams,
	ToolRequest,
} from "../src/index.ts";

test("canvas protocol contracts", () => {
	const created = CanvasCreateParams.parse({
		path: "canvases/demo.canvas.tsx",
		source: 'import React from "react"; export default () => null;',
	});
	assert.equal(created.path.endsWith(".canvas.tsx"), true);

	const updated = CanvasUpdateParams.parse({
		...created,
		expectedDigest: "a".repeat(64),
	});
	assert.match(updated.expectedDigest, /^[a-f0-9]{64}$/);

	assert.equal(
		ToolRequest.parse({
			id: "tool-canvas",
			tool: "createCanvas",
			path: created.path,
			source: created.source,
		}).tool,
		"createCanvas",
	);
});

test("canvas protocol rejects payloads beyond the renderer safety budget", () => {
	assert.throws(() =>
		CanvasCreateParams.parse({
			path: "canvases/oversized.canvas.tsx",
			source: "x".repeat(256_001),
		}),
	);
	assert.throws(() =>
		CanvasCreateParams.parse({
			path: `${"x".repeat(1_025)}.canvas.tsx`,
			source: "export default () => null;",
		}),
	);
});

test("image workflow contracts require references for edits", () => {
	const provider = {
		kind: "openai-compatible",
		id: "images",
		baseUrl: "https://images.example.test/v1",
		auth: { type: "none" },
	};
	assert.throws(() =>
		ImageWorkflowParams.parse({
			operation: "edit",
			prompt: "Change the title",
			outputPath: "design/result.png",
			provider,
		}),
	);
	const generated = ImageWorkflowParams.parse({
		operation: "generate",
		prompt: "Create an icon",
		outputPath: "design/icon.png",
		provider,
		annotations: [
			{
				id: "title",
				label: "Primary mark",
				x: 0.5,
				y: 0.5,
				source: { path: "src/icon.tsx", line: 4 },
			},
		],
	});
	assert.equal(generated.size, "1024x1024");
	assert.equal(generated.annotations[0].source.path, "src/icon.tsx");
});
