import { describe, expect, it } from "vitest";
import { ControlPlaneError, HttpControlPlane } from "./control-plane.js";

function fakeFetch(responses: Array<Response | Error>) {
	const calls: Array<{ url: string; init: RequestInit }> = [];
	const fetch = (async (url: string, init: RequestInit) => {
		calls.push({ url, init });
		const next = responses.shift();
		if (!next) throw new Error("no more responses");
		if (next instanceof Error) throw next;
		return next;
	}) as unknown as typeof globalThis.fetch;
	return { fetch, calls };
}

const json = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), { status });

describe("HttpControlPlane", () => {
	it("sends the bearer token and a stable command id when retrying an event", async () => {
		const { fetch, calls } = fakeFetch([
			json(503, {}),
			json(202, { duplicate: false }),
		]);
		const control = new HttpControlPlane({
			baseUrl: "https://cp.example/",
			token: "t0ken",
			fetch,
			retryDelayMs: 0,
		});
		await control.appendEvent("run-1", "progress", { toolCalls: 1 });
		expect(calls).toHaveLength(2);
		expect(calls[0]?.url).toBe("https://cp.example/v1/agent-runs/run-1/events");
		expect(
			((calls[0]?.init.headers ?? {}) as Record<string, string>).authorization,
		).toBe("Bearer t0ken");
		const first = JSON.parse(String(calls[0]?.init.body));
		const second = JSON.parse(String(calls[1]?.init.body));
		expect(first.commandId).toBe(second.commandId);
	});

	it("uses a new command id for each distinct event", async () => {
		const { fetch, calls } = fakeFetch([json(202, {}), json(202, {})]);
		const control = new HttpControlPlane({
			baseUrl: "https://cp.example",
			token: "t",
			fetch,
		});
		await control.appendEvent("r", "started", {});
		await control.appendEvent("r", "progress", {});
		const ids = calls.map(
			(call) => JSON.parse(String(call.init.body)).commandId,
		);
		expect(new Set(ids).size).toBe(2);
	});

	it("does not retry a 4xx", async () => {
		const { fetch, calls } = fakeFetch([
			json(409, { error: "run is not claimable" }),
		]);
		const control = new HttpControlPlane({
			baseUrl: "https://cp.example",
			token: "t",
			fetch,
			retryDelayMs: 0,
		});
		await expect(control.claimRun("r", "w", 300)).rejects.toMatchObject({
			status: 409,
		});
		expect(calls).toHaveLength(1);
	});

	it("gives up after the configured attempts on network errors", async () => {
		const { fetch, calls } = fakeFetch([
			new Error("down"),
			new Error("down"),
			new Error("down"),
		]);
		const control = new HttpControlPlane({
			baseUrl: "https://cp.example",
			token: "t",
			fetch,
			attempts: 3,
			retryDelayMs: 0,
		});
		await expect(control.getRun("r")).rejects.toThrow("down");
		expect(calls).toHaveLength(3);
	});

	it("claims with the worker id and unwraps the run", async () => {
		const { fetch, calls } = fakeFetch([
			json(202, { run: { id: "r", leaseToken: "lease" } }),
		]);
		const control = new HttpControlPlane({
			baseUrl: "https://cp.example",
			token: "t",
			fetch,
		});
		const run = await control.claimRun("r", "w1", 120);
		expect(run.leaseToken).toBe("lease");
		expect(JSON.parse(String(calls[0]?.init.body))).toMatchObject({
			workerId: "w1",
			leaseSeconds: 120,
		});
	});

	it("rejects a non-HTTP url", () => {
		expect(
			() => new HttpControlPlane({ baseUrl: "file:///etc", token: "t" }),
		).toThrow("HTTP");
	});

	it("exposes ControlPlaneError status", () => {
		expect(new ControlPlaneError(404, "x").status).toBe(404);
	});
});
