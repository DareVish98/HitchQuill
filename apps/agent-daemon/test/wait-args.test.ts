import { describe, expect, it } from "vitest";
import { runCommandParts } from "../src/provider.js";
import {
	argumentList,
	validateWaitRequest,
	waitForRequestFromArgs,
} from "../src/wait-tool.js";

const LOG = "/Users/me/src/beacon-page-context/.hitchquill/fe_checks.log";
const readOnly = () => true;
const build = (args: Record<string, unknown>) =>
	waitForRequestFromArgs("w", {
		condition: "command",
		description: "frontend tests",
		successPattern: "DONE",
		...args,
	}) as Parameters<typeof validateWaitRequest>[0];

describe("wait_for arguments sent as text", () => {
	it("unpacks a JSON list written out as a string (this chat's wait)", () => {
		const request = build({ command: "cat", args: JSON.stringify([LOG]) });
		expect(request.args).toEqual([LOG]);
		expect(() => validateWaitRequest(request, readOnly)).not.toThrow();
	});

	it("unpacks a list whose item is a JSON list written out (the live chat's wait)", () => {
		const request = build({ command: "cat", args: [JSON.stringify([LOG])] });
		expect(request.args).toEqual([LOG]);
		expect(() => validateWaitRequest(request, readOnly)).not.toThrow();
	});

	it("keeps a quoted pattern together", () => {
		expect(argumentList('-E "DONE|FAILED" .hitchquill/a.log')).toEqual([
			"-E",
			"DONE|FAILED",
			".hitchquill/a.log",
		]);
	});

	it("refuses a file that still has list brackets or quotes on it", () => {
		const request = build({ command: "cat", args: [`["${LOG}`] });
		expect(() => validateWaitRequest(request, readOnly)).toThrow(
			/list brackets or quotes/,
		);
	});

	it("leaves brackets in a grep pattern or jq filter alone", () => {
		for (const args of [
			["-E", "[Dd]one", ".hitchquill/a.log"],
			["-E", "[a b]", ".hitchquill/a.log"],
			[".[0].status", "status.json"],
		])
			expect(() =>
				validateWaitRequest(
					build({ command: args[0] === "-E" ? "grep" : "jq", args }),
					readOnly,
				),
			).not.toThrow();
	});
});

describe("run arguments sent as text", () => {
	it("unpacks a JSON list written out as a string", () => {
		expect(runCommandParts("sh", '["-c", "make test"]')).toEqual({
			command: "sh",
			args: ["-c", "make test"],
		});
	});
});
