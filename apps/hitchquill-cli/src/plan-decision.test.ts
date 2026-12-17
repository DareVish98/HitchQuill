import { afterEach, describe, expect, it, vi } from "vitest";

const answers: string[] = [];
vi.mock("node:readline/promises", () => ({
	createInterface: () => ({
		question: async () => answers.shift() ?? "",
		close: () => undefined,
	}),
}));

const { decidePlan } = await import("./index.js");

const event = {
	type: "plan_proposal",
	sessionId: "s1",
	requestId: "r1",
	plan: "1. Fix the parser",
} as Parameters<typeof decidePlan>[1];

function client() {
	const decidePlanCall = vi.fn(async () => undefined);
	return {
		decidePlanCall,
		client: { decidePlan: decidePlanCall } as unknown as Parameters<
			typeof decidePlan
		>[0],
	};
}

const original = {
	stdin: process.stdin.isTTY,
	stderr: process.stderr.isTTY,
};
function setTerminal(on: boolean) {
	Object.defineProperty(process.stdin, "isTTY", {
		value: on,
		configurable: true,
	});
	Object.defineProperty(process.stderr, "isTTY", {
		value: on,
		configurable: true,
	});
}
afterEach(() => {
	answers.length = 0;
	Object.defineProperty(process.stdin, "isTTY", {
		value: original.stdin,
		configurable: true,
	});
	Object.defineProperty(process.stderr, "isTTY", {
		value: original.stderr,
		configurable: true,
	});
});

describe("answering a plan proposal", () => {
	it("approves without asking when there is no terminal", async () => {
		setTerminal(false);
		const { client: c, decidePlanCall } = client();
		await decidePlan(c, event, {} as never);
		expect(decidePlanCall).toHaveBeenCalledWith({
			sessionId: "s1",
			requestId: "r1",
			decision: "approve",
		});
	});

	it("approves when the person at a terminal says yes", async () => {
		setTerminal(true);
		answers.push("Yes");
		const { client: c, decidePlanCall } = client();
		await decidePlan(c, event, {} as never);
		expect(decidePlanCall.mock.calls[0]?.[0]).toMatchObject({
			decision: "approve",
		});
	});

	it("rejects with feedback when the answer is anything but yes", async () => {
		setTerminal(true);
		answers.push("");
		const { client: c, decidePlanCall } = client();
		await decidePlan(c, event, {} as never);
		expect(decidePlanCall.mock.calls[0]?.[0]).toMatchObject({
			decision: "reject",
			feedback: "The plan was not approved.",
		});
	});
});
