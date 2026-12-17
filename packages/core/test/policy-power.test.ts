import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	CommandPolicyEngine,
	type CommandSandboxBackend,
	createPlatformSandboxBackend,
	type PowerAssertionAdapter,
	ProcessManager,
	UnattendedPowerManager,
} from "../src/index.js";

class FakePowerAdapter implements PowerAssertionAdapter {
	readonly platform = "fake";
	readonly available = true;
	acquires = 0;
	releases = 0;

	async acquire() {
		this.acquires++;
		let released = false;
		return {
			release: () => {
				if (!released) this.releases++;
				released = true;
			},
		};
	}
}

describe("unattended power lifecycle", () => {
	it("is off by default and reference-counts one assertion", async () => {
		const adapter = new FakePowerAdapter();
		const manager = new UnattendedPowerManager(adapter);
		expect(
			await manager.begin({
				runId: "off",
				kind: "agent",
				approved: true,
				eligible: true,
			}),
		).toBe(false);
		await manager.updateSettings({
			enabled: true,
			acPowerOnly: false,
			maxDurationMs: 1_000,
		});
		await manager.begin({
			runId: "one",
			kind: "agent",
			approved: true,
			eligible: true,
		});
		await manager.begin({
			runId: "two",
			kind: "background",
			approved: true,
			eligible: true,
		});
		expect(adapter.acquires).toBe(1);
		await manager.end("one");
		expect(adapter.releases).toBe(0);
		await manager.end("two");
		expect(adapter.releases).toBe(1);
	});

	it("releases on timeout, AC-policy change, and shutdown cleanup", async () => {
		const adapter = new FakePowerAdapter();
		const manager = new UnattendedPowerManager(adapter, {
			enabled: true,
			acPowerOnly: false,
			maxDurationMs: 10,
		});
		await manager.begin({
			runId: "timeout",
			kind: "automation",
			approved: true,
			eligible: true,
		});
		await new Promise((resolve) => setTimeout(resolve, 25));
		expect(manager.status().assertionActive).toBe(false);
		await manager.begin({
			runId: "shutdown",
			kind: "agent",
			approved: true,
			eligible: true,
		});
		await manager.stopAll();
		expect(manager.status().eligibleRunCount).toBe(0);
		expect(adapter.releases).toBe(2);
	});

	it("never treats screen lock as sleep or authentication bypass", async () => {
		const manager = new UnattendedPowerManager(new FakePowerAdapter(), {
			enabled: true,
			acPowerOnly: false,
			maxDurationMs: 1_000,
		});
		const status = await manager.updateTelemetry({
			screenLocked: true,
			onAcPower: false,
			thermalState: "hot",
			networkAvailable: false,
			vpnConnected: false,
		});
		expect(status.warnings.join(" ")).toMatch(
			/authentication remains required/i,
		);
		expect(status.warnings.join(" ")).toMatch(/battery|thermal|network|VPN/i);
	});
});

describe("canonical command policy", () => {
	const sources = [
		"agent",
		"steering",
		"mcp",
		"subagent",
		"hook",
		"automation",
	] as const;

	it("defaults every source to always-ask", () => {
		const policy = new CommandPolicyEngine({ workspaceRoot: "/workspace" });
		for (const source of sources) {
			expect(
				policy.decide({
					command: "npm",
					args: ["test"],
					effects: ["execute"],
					source,
				}).action,
			).toBe("ask");
		}
	});

	it("requires matching workspace/effect/source grants and honors expiry", () => {
		let now = new Date("2026-01-01T00:00:00Z");
		const policy = new CommandPolicyEngine({
			workspaceRoot: "/workspace",
			mode: "always-run",
			now: () => now,
		});
		policy.addGrant({
			id: "test",
			workspaceRoot: "/workspace",
			commandPattern: "npm test*",
			effects: ["execute"],
			source: "automation",
			createdAt: now.toISOString(),
			expiresAt: "2026-01-02T00:00:00Z",
		});
		const request = {
			command: "npm",
			args: ["test"],
			effects: ["execute"] as const,
			source: "automation" as const,
		};
		expect(policy.decide(request).action).toBe("run");
		expect(policy.decide({ ...request, source: "hook" }).action).toBe("ask");
		now = new Date("2026-01-03T00:00:00Z");
		expect(policy.decide(request).action).toBe("ask");
	});

	it("honors an explicit grant even under the default always-ask mode", () => {
		// "Always" on an approval prompt is direct, specific user intent for
		// one exact command — it must not require the user to have *also*
		// separately switched the whole workspace to "always-run" mode, or
		// clicking "Always" silently does nothing (the grant is saved, but
		// decide() never looks at it under the default mode) and the same
		// command keeps asking again every time.
		const policy = new CommandPolicyEngine({ workspaceRoot: "/workspace" });
		const request = {
			command: "npm",
			args: ["test"],
			effects: ["execute"] as const,
			source: "agent" as const,
		};
		expect(policy.decide(request).action).toBe("ask");
		policy.addGrant({
			id: "test",
			workspaceRoot: "/workspace",
			commandPattern: "npm test*",
			effects: ["execute"],
			createdAt: new Date().toISOString(),
		});
		expect(policy.decide(request).action).toBe("run");
	});

	it("never lets grants override Git, network, secret, or path protections", () => {
		const policy = new CommandPolicyEngine({
			workspaceRoot: "/workspace",
			mode: "always-run",
			allowedHosts: ["allowed.example"],
			allowedEnvironment: ["CI"],
		});
		for (const request of [
			{
				command: "git",
				args: ["push", "--force"],
				effects: ["execute", "git"] as const,
			},
			{
				command: "curl",
				args: ["https://blocked.example"],
				effects: ["execute", "network"] as const,
				host: "blocked.example",
			},
			{
				command: "tool",
				args: [],
				effects: ["execute"] as const,
				env: { API_TOKEN: "secret" },
			},
			{
				command: "tool",
				args: [],
				effects: ["execute"] as const,
				paths: ["../outside"],
			},
		]) {
			expect(policy.decide({ ...request, source: "agent" }).action).toBe(
				"deny",
			);
		}
	});
});

describe("sandbox execution", () => {
	it("fails closed rather than relabeling an ordinary subprocess", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-sandbox-"));
		const unavailable: CommandSandboxBackend = {
			id: "unavailable",
			available: false,
			limitation: "not installed",
			async prepare() {
				throw new Error("must not run");
			},
		};
		const manager = new ProcessManager({
			workspaceRoot: root,
			allowedCommands: [process.execPath],
			sandboxBackend: unavailable,
		});
		await expect(
			manager.run({
				command: process.execPath,
				args: ["-e", "process.stdout.write('unsafe')"],
				sandbox: { profile: "read-only" },
			}),
		).rejects.toThrow(/not installed|sandbox/i);
	});

	it("builds strict read-only and controlled verifier filesystem profiles", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-sandbox-profile-"));
		await mkdir(join(root, "build"));
		const backend = createPlatformSandboxBackend({
			platform: "linux",
			commandAvailable: (command) => command === "bwrap",
		});
		const strict = await backend.prepare({
			command: "node",
			args: [],
			cwd: root,
			workspaceRoot: root,
			env: {},
			networkHosts: [],
			profile: "read-only",
			writablePaths: [],
		});
		const workspaceIndex = strict.args.indexOf("/workspace");
		expect(strict.args[workspaceIndex - 2]).toBe("--ro-bind");

		const verifier = await backend.prepare({
			command: "node",
			args: [],
			cwd: root,
			workspaceRoot: root,
			env: {},
			networkHosts: [],
			profile: "verifier",
			writablePaths: ["build"],
		});
		expect(verifier.args.some((argument) => argument.endsWith("/build"))).toBe(
			true,
		);
		expect(verifier.args).toContain("/workspace/build");
		await expect(
			backend.prepare({
				command: "node",
				args: [],
				cwd: root,
				workspaceRoot: root,
				env: {},
				networkHosts: ["example.com"],
				profile: "read-only",
				writablePaths: [],
			}),
		).rejects.toThrow("network remains denied");
		await expect(
			backend.prepare({
				command: "node",
				args: [],
				cwd: root,
				workspaceRoot: root,
				env: {},
				networkHosts: [],
				profile: "verifier",
				writablePaths: [".git"],
			}),
		).rejects.toThrow("protected");
	});

	it.runIf(process.platform === "darwin")(
		"denies a direct shell write bypass in the OS sandbox",
		async () => {
			const root = await mkdtemp(
				join(tmpdir(), "hitchquill-sandbox-deny-write-"),
			);
			const manager = new ProcessManager({
				workspaceRoot: root,
				allowedCommands: ["/bin/sh"],
				sandboxBackend: createPlatformSandboxBackend({
					platform: "darwin",
					commandAvailable: (command) => command === "sandbox-exec",
					allowDeprecatedMacosSandbox: true,
				}),
			});
			const result = await manager.run({
				command: "/bin/sh",
				args: [
					"-c",
					`printf bypass > ${JSON.stringify(join(root, "bypass.txt"))}`,
				],
				sandbox: { profile: "read-only" },
			});
			expect(result.exitCode).not.toBe(0);
			await expect(
				readFile(join(root, "bypass.txt"), "utf8"),
			).rejects.toThrow();
		},
	);

	it("requires explicit macOS legacy opt-in and a configured Windows helper", () => {
		expect(
			createPlatformSandboxBackend({
				platform: "darwin",
				commandAvailable: () => true,
			}),
		).toMatchObject({ id: "unavailable", available: false });
		expect(
			createPlatformSandboxBackend({
				platform: "darwin",
				commandAvailable: () => true,
				allowDeprecatedMacosSandbox: true,
			}),
		).toMatchObject({ id: "macos-sandbox-exec", available: true });
		expect(
			createPlatformSandboxBackend({
				platform: "win32",
				commandAvailable: () => true,
			}),
		).toMatchObject({ id: "unavailable", available: false });
		expect(
			createPlatformSandboxBackend({
				platform: "win32",
				commandAvailable: () => true,
				windowsHelper: "/opt/hitchquill/appcontainer-helper.exe",
			}),
		).toMatchObject({ id: "windows-appcontainer-helper", available: true });
	});
});
