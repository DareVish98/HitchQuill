import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	discoverRuntimeHooks,
	HookRuntime,
	parseHookRuntimeConfig,
} from "../src/hook-runtime.js";

function config(id: string, priority: number) {
	return {
		schemaVersion: 1 as const,
		id,
		stage: "prompt" as const,
		priority,
		enabled: true,
		trust: "trusted" as const,
		command: "hook",
		args: [],
		timeoutMs: 100,
		maxOutputBytes: 1_000,
	};
}

describe("hook runtime", () => {
	it("strictly validates versioned hook configuration", () => {
		expect(parseHookRuntimeConfig(config("review", 1)).id).toBe("review");
		expect(() =>
			parseHookRuntimeConfig({ ...config("review", 1), extra: true }),
		).toThrow("unknown hook config field");
	});

	it("discovers contained configs with provenance and rejects symlink escapes", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-hooks-"));
		const outside = await mkdtemp(join(tmpdir(), "hitchquill-hooks-outside-"));
		const directory = join(root, ".hitchquill", "hooks");
		await mkdir(directory, { recursive: true });
		await writeFile(
			join(directory, "review.json"),
			JSON.stringify(config("review", 1)),
		);
		await writeFile(
			join(outside, "escape.json"),
			JSON.stringify(config("escape", 2)),
		);
		await symlink(join(outside, "escape.json"), join(directory, "escape.json"));
		const result = await discoverRuntimeHooks({ workspaceRoot: root });
		expect(result.hooks).toHaveLength(1);
		expect(result.hooks[0]).toMatchObject({
			config: { id: "review", enabled: true, trust: "untrusted" },
			provenance: { scope: "project", trust: "untrusted" },
		});
		expect(result.hooks[0]?.provenance.digest).toMatch(/^[a-f0-9]{64}$/);
		expect(result.diagnostics[0]?.message).toContain("outside the workspace");
	});

	it("orders hooks, chains modifications, and returns audit-safe traces", async () => {
		const hooks = [
			config("approve", 3),
			config("second", 2),
			config("first", 1),
		].map((item) => ({
			config: item,
			provenance: {
				path: `/hooks/${item.id}.json`,
				scope: "project" as const,
				digest: item.id.padEnd(64, "0"),
				trust: "trusted" as const,
			},
		}));
		const runtime = new HookRuntime(hooks, async (hook, value) => {
			if (hook.config.id === "approve")
				return { action: "approve", reason: "review required" };
			return { action: "modify", value: `${String(value)}-${hook.config.id}` };
		});
		const result = await runtime.evaluate("prompt", "input");
		expect(result).toMatchObject({
			action: "approve",
			value: "input-first-second",
			reason: "review required",
		});
		expect(result.trace.map((item) => item.hookId)).toEqual([
			"first",
			"second",
			"approve",
		]);
		expect(result.trace[0]).not.toHaveProperty("value");
		expect(result.trace[0]?.inputDigest).toMatch(/^[a-f0-9]{64}$/);
	});

	it("fails closed on timeout, cancellation, malformed and oversized output", async () => {
		const base = {
			config: { ...config("failure", 1), timeoutMs: 10, maxOutputBytes: 40 },
			provenance: {
				path: "/hooks/failure.json",
				scope: "project" as const,
				digest: "f".repeat(64),
				trust: "trusted" as const,
			},
		};
		const timeout = new HookRuntime([base], () => new Promise(() => undefined));
		expect(await timeout.evaluate("prompt", "input")).toMatchObject({
			action: "block",
			reason: expect.stringContaining("timed out"),
		});

		const malformed = new HookRuntime([base], async () => ({
			action: "unknown",
		}));
		expect(await malformed.evaluate("prompt", "input")).toMatchObject({
			action: "block",
		});

		const oversized = new HookRuntime([base], async () => ({
			action: "block",
			reason: "x".repeat(100),
		}));
		expect(await oversized.evaluate("prompt", "input")).toMatchObject({
			action: "block",
			reason: expect.stringContaining("byte limit"),
		});

		const controller = new AbortController();
		controller.abort(new Error("cancelled by caller"));
		const cancelled = await timeout.evaluate(
			"prompt",
			"input",
			controller.signal,
		);
		expect(cancelled).toMatchObject({
			action: "block",
			reason: expect.stringContaining("cancelled by caller"),
		});
	});

	it("redacts secrets from failure traces", async () => {
		const hook = {
			config: config("failure", 1),
			provenance: {
				path: "/hooks/failure.json",
				scope: "project" as const,
				digest: "f".repeat(64),
				trust: "trusted" as const,
			},
		};
		const runtime = new HookRuntime([hook], async () => {
			throw new Error("token: top-secret-value");
		});
		const result = await runtime.evaluate("prompt", {});
		expect(result.reason).not.toContain("top-secret-value");
		expect(result.trace[0]?.error).toContain("[REDACTED]");
	});

	it("never executes enabled but untrusted hooks", async () => {
		let executed = false;
		const hook = {
			config: { ...config("untrusted", 1), trust: "untrusted" as const },
			provenance: {
				path: "/hooks/untrusted.json",
				scope: "project" as const,
				digest: "0".repeat(64),
				trust: "untrusted" as const,
			},
		};
		const runtime = new HookRuntime([hook], async () => {
			executed = true;
			return { action: "allow" };
		});
		expect(await runtime.evaluate("prompt", {})).toMatchObject({
			action: "block",
			reason: expect.stringContaining("not trusted"),
		});
		expect(executed).toBe(false);
	});
});
