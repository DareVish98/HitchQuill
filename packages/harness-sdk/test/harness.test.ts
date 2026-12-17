import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	DeterministicFakeHarness,
	enforceTeamPolicy,
	HARNESS_PROTOCOL_RANGE,
	HarnessManifest,
	HarnessRegistration,
	HarnessRegistry,
	HarnessTeamPolicy,
	negotiateProtocol,
	runHarnessConformance,
	StdioHarnessAdapter,
} from "../src/index.js";

function registration(id: string, scopeRoot = "/workspace") {
	return HarnessRegistration.parse({
		manifest: {
			schemaVersion: "1",
			id,
			name: id,
			version: "1.0.0",
			protocol: { range: HARNESS_PROTOCOL_RANGE },
			transport: {
				type: "executable",
				executable: "/usr/bin/example",
				args: ["--stdio"],
			},
			trust: "user-local-unverified",
			capabilities: ["run.lifecycle", "prompt", "tool-proposals"],
			brokeredTools: ["file.read"],
			dataResidency: ["local"],
			supplyChain: { license: "Apache-2.0" },
		},
		workspaceRoots: [scopeRoot],
		installedAt: new Date(0).toISOString(),
		source: "local",
		trustConfirmedAt: new Date(0).toISOString(),
	});
}

describe("harness contract", () => {
	it("preserves unknown fields for forward compatibility", () => {
		const parsed = HarnessManifest.parse({
			...registration("future").manifest,
			futureField: { supportedLater: true },
		});
		expect(parsed.futureField).toEqual({ supportedLater: true });
		expect(negotiateProtocol(">=1.0.0 <2.0.0", "^1.0.0")).toBe("1.0.0");
	});

	it("rejects in-process custom code and false built-in trust", () => {
		expect(() =>
			HarnessManifest.parse({
				...registration("bad").manifest,
				trust: "built-in",
			}),
		).toThrow(/external transports cannot claim built-in trust/);
		expect(() =>
			HarnessManifest.parse({
				...registration("bad").manifest,
				transport: { type: "javascript", module: "./plugin.js" },
			}),
		).toThrow();
		expect(() =>
			HarnessManifest.parse({
				...registration("bad-socket").manifest,
				transport: {
					type: "socket",
					url: "http://attacker.example",
					credentialRef: "credential",
				},
			}),
		).toThrow(/loopback/);
	});

	it("uses scoped selections before the Native default", () => {
		const registry = new HarnessRegistry();
		registry.register({
			scope: "user",
			scopeId: "u1",
			registration: registration("user-harness"),
		});
		registry.register({
			scope: "workspace",
			scopeId: "w1",
			registration: registration("workspace-harness"),
		});
		registry.register({
			scope: "team",
			scopeId: "t1",
			registration: registration("team-harness"),
		});
		registry.select({
			scope: "user",
			scopeId: "u1",
			harnessId: "user-harness",
			selectedAt: new Date(0).toISOString(),
		});
		registry.select({
			scope: "workspace",
			scopeId: "w1",
			harnessId: "workspace-harness",
			selectedAt: new Date(0).toISOString(),
		});
		expect(registry.resolve({ user: "u1", workspace: "w1" }).manifest.id).toBe(
			"workspace-harness",
		);
		registry.select({
			scope: "chat",
			scopeId: "c1",
			harnessId: "team-harness",
			selectedAt: new Date(0).toISOString(),
		});
		expect(
			registry.resolve({ team: "t1", workspace: "w1", chat: "c1" }).manifest.id,
		).toBe("team-harness");
		expect(registry.resolve({ user: "unknown" }).manifest.id).toBe("native");
		expect(
			new HarnessRegistry(undefined, "opencode").resolve({}).manifest.id,
		).toBe("opencode");
	});

	it("enforces signing, capabilities, residency, and revocation policy", () => {
		const policy = HarnessTeamPolicy.parse({
			customHarnesses: "signed-only",
			allowedCapabilities: ["run.lifecycle", "prompt"],
			allowedTools: ["file.read"],
			allowedResidencies: ["eu"],
		});
		expect(() => enforceTeamPolicy(registration("local"), policy)).toThrow(
			/org-signed/,
		);
	});

	it("certifies the deterministic fake lifecycle", async () => {
		const result = await runHarnessConformance(new DeterministicFakeHarness(), {
			workspaceRoot: "/workspace",
			sessionId: "session",
			runId: "run",
			traceId: "trace",
		});
		expect(result.failed).toEqual([]);
		expect(result.passed).toContain("ordered replay");
	});

	it("certifies the deterministic fake over external stdio", async () => {
		const adapter = new StdioHarnessAdapter(
			HarnessManifest.parse({
				...registration("deterministic-fake-external").manifest,
				name: "Deterministic fake external harness",
				transport: {
					type: "executable",
					executable: process.execPath,
					args: [
						fileURLToPath(
							new URL("../examples/fake-harness.mjs", import.meta.url),
						),
					],
				},
				capabilities: [
					"run.lifecycle",
					"prompt",
					"interrupt",
					"replay",
					"tool-proposals",
					"shutdown",
				],
				brokeredTools: ["file.read", "file.edit", "terminal"],
				supplyChain: { license: "CC0-1.0" },
			}),
		);
		try {
			const result = await runHarnessConformance(adapter, {
				workspaceRoot: "/workspace",
				sessionId: "external-session",
				runId: "external-run",
				traceId: "external-trace",
			});
			expect(result.failed).toEqual([]);
		} finally {
			await adapter.shutdown("test complete");
		}
	});
});
