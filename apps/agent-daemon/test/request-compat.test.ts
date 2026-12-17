import { beforeEach, describe, expect, it } from "vitest";
import {
	plainSchema,
	recordCompatRejection,
	requestCompat,
	resetRequestCompat,
} from "../src/request-compat.js";

describe("request compatibility retries", () => {
	beforeEach(resetRequestCompat);

	it("drops stream_options once an endpoint names it", () => {
		const body = 'Unknown name "stream_options" at generation_config';
		expect(recordCompatRejection("p", "gemini", 400, body)).toBe(true);
		expect(requestCompat("p", "gemini").noStreamOptions).toBe(true);
		// Already dropped: the same body is not ours to fix again.
		expect(recordCompatRejection("p", "gemini", 400, body)).toBe(false);
		expect(requestCompat("p", "other").noStreamOptions).toBeUndefined();
	});

	it("simplifies tool schemas when constraints are rejected", () => {
		expect(
			recordCompatRejection(
				"p",
				"gemma",
				400,
				"Invalid JSON schema - integer types do not support minimum",
			),
		).toBe(true);
		expect(
			plainSchema({
				type: "object",
				properties: {
					limit: { type: "integer", minimum: 1, maximum: 5, description: "n" },
					minimum: { type: "string" },
				},
			}),
		).toEqual({
			type: "object",
			properties: {
				limit: { type: "integer", description: "n" },
				minimum: { type: "string" },
			},
		});
	});

	it("does not mistake a context-length error for a schema or field problem", () => {
		// Reviewer's body: the error type comes before the message, which
		// matched "invalid ... maximum" and stripped every tool's constraints for
		// the life of the process.
		const body = JSON.stringify({
			error: {
				type: "invalid_request_error",
				message: "This model's maximum context length is 128000 tokens",
			},
		});
		expect(recordCompatRejection("p", "big", 400, body)).toBe(false);
		expect(requestCompat("p", "big").plainSchemas).toBeUndefined();
		expect(
			recordCompatRejection(
				"p",
				"big",
				400,
				"unsupported value: invalid date format",
			),
		).toBe(false);
		expect(requestCompat("p", "big").plainSchemas).toBeUndefined();
		// A body that only echoes the request is not an objection to a field.
		expect(
			recordCompatRejection(
				"p",
				"echo",
				400,
				JSON.stringify({
					error: "bad request",
					request: { stream_options: { include_usage: true }, messages: [] },
				}),
			),
		).toBe(false);
		expect(requestCompat("p", "echo").noStreamOptions).toBeUndefined();
	});

	it("still recognises the phrasings real endpoints use", () => {
		for (const [model, body] of [
			["a", "Unrecognized request argument supplied: stream_options"],
			["b", "stream_options is not supported for this model"],
		] as const) {
			expect(recordCompatRejection("p", model, 400, body)).toBe(true);
			expect(requestCompat("p", model).noStreamOptions).toBe(true);
		}
		for (const [model, body] of [
			["c", "Invalid JSON schema - integer types do not support minimum"],
			["d", "tool schema: unsupported keyword maximum in parameters"],
			["e", "In tools[0].function.parameters: 'format' is not supported"],
		] as const) {
			expect(recordCompatRejection("p", model, 400, body)).toBe(true);
			expect(requestCompat("p", model).plainSchemas).toBe(true);
		}
	});

	it("ignores errors that are about something else", () => {
		expect(recordCompatRejection("p", "m", 400, "context too long")).toBe(
			false,
		);
		expect(recordCompatRejection("p", "m", 500, "stream_options")).toBe(false);
	});
});
