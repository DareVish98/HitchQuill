import { describe, expect, it } from "vitest";
import { RequestError } from "./check.js";
import { type HostContext, mergeFields, partialHandler } from "./types.js";

const context = {} as HostContext;

describe("a request that takes only what changes", () => {
	const needsBoth = (input: Record<string, unknown>) => {
		if (typeof input.a !== "string" || typeof input.b !== "string")
			throw new RequestError("a and b are needed");
		return { a: input.a, b: input.b };
	};

	it("fills what is left out from what is saved, and checks the whole", async () => {
		const saved: unknown[] = [];
		const request = partialHandler(
			() => ({ a: "old-a", b: "old-b" }),
			needsBoth,
			(params) => {
				saved.push(params);
				return params;
			},
		);
		const run = async (input: Record<string, unknown>) =>
			request.run(request.check(input) as never, context);
		await run({ b: "new-b" });
		await run({ a: "1", b: "2" });
		expect(saved).toEqual([
			{ a: "old-a", b: "new-b" },
			{ a: "1", b: "2" },
		]);
		await expect(run({ a: 5 })).rejects.toThrow(RequestError);
	});

	it("takes the settings loose or in the field they sit in", async () => {
		const request = partialHandler(
			() => ({ prefs: { a: "old-a", b: "old-b" } }),
			(input) => needsBoth(input.prefs as Record<string, unknown>),
			(params) => params,
			"prefs",
		);
		const run = async (input: Record<string, unknown>) =>
			request.run(request.check(input) as never, context);
		expect(await run({ a: "loose" })).toEqual({ a: "loose", b: "old-b" });
		expect(await run({ prefs: { b: "in" } })).toEqual({ a: "old-a", b: "in" });
	});

	it("merges objects key by key and replaces lists", () => {
		expect(
			mergeFields(
				{ quiet: { on: false, from: "22:00" }, list: [1, 2], x: 1 },
				{ quiet: { on: true }, list: [3] },
			),
		).toEqual({ quiet: { on: true, from: "22:00" }, list: [3], x: 1 });
	});
});
