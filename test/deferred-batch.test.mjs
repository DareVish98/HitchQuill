import assert from "node:assert/strict";
import test from "node:test";
import {
	submitBatch,
	summarizeBatchUsage,
	validateBatchInput,
} from "../scripts/deferred-batch.mjs";

test("validates a homogeneous batch with unique ids", () => {
	const input = [
		{
			custom_id: "one",
			method: "POST",
			url: "/v1/responses",
			body: { model: "example", input: "a" },
		},
		{
			custom_id: "two",
			method: "POST",
			url: "/v1/responses",
			body: { model: "example", input: "b" },
		},
	]
		.map(JSON.stringify)
		.join("\n");
	assert.deepEqual(validateBatchInput(input), {
		endpoint: "/v1/responses",
		count: 2,
	});
	assert.throws(
		() =>
			validateBatchInput(
				`${input}\n${JSON.stringify({ custom_id: "one", method: "POST", url: "/v1/responses", body: {} })}`,
			),
		/unique/,
	);
});

test("uploads then submits a batch", async () => {
	const previous = process.env.OPENAI_API_KEY;
	process.env.OPENAI_API_KEY = "test-key";
	const calls = [];
	try {
		const result = await submitBatch(
			JSON.stringify({
				custom_id: "one",
				method: "POST",
				url: "/v1/responses",
				body: { model: "example", input: "a" },
			}),
			async (url, options) => {
				calls.push({ url, options });
				return new Response(
					JSON.stringify(
						calls.length === 1
							? { id: "file_1" }
							: { id: "batch_1", status: "validating" },
					),
					{ status: 200 },
				);
			},
		);
		assert.equal(result.id, "batch_1");
		assert.equal(calls.length, 2);
		assert.match(calls[1].options.body, /"input_file_id":"file_1"/);
	} finally {
		if (previous === undefined) delete process.env.OPENAI_API_KEY;
		else process.env.OPENAI_API_KEY = previous;
	}
});

test("totals provider usage without counting failed requests", () => {
	const output = [
		{
			custom_id: "one",
			response: {
				status_code: 200,
				body: { usage: { input_tokens: 12, output_tokens: 3 } },
			},
		},
		{ custom_id: "two", error: { message: "failed" } },
	]
		.map(JSON.stringify)
		.join("\n");
	assert.deepEqual(summarizeBatchUsage(output), {
		completed: 1,
		failed: 1,
		inputTokens: 12,
		outputTokens: 3,
	});
});
