import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { AgentServer } from "../../agent-daemon/src/server.js";
import { SessionStore } from "../../agent-daemon/src/session-store.js";
import { BundleWorkspaceProvider } from "./bundle-workspace.js";
import { createDaemonDriver } from "./daemon.js";

const captured = vi.hoisted(() => ({ prompt: undefined as any }));
vi.mock("@hitchquill/client", () => ({
	StdioDaemonTransport: class {},
	HitchQuillClient: class {
		async prompt(params: any) {
			captured.prompt = params;
			return {
				sessionId: params.sessionId,
				runId: "run",
				events: [],
				cancel() {},
			};
		}
		async close() {}
	},
}));

it("the cloud driver keeps writes in the provisioned workspace that exports outputs", async () => {
	const root = await realpath(
		await mkdtemp(join(tmpdir(), "hitchquill-cloud-location-")),
	);
	let uploaded: Buffer | undefined;
	const workspace = await new BundleWorkspaceProvider({
		root,
		control: {
			async uploadOutputs(_runId, data) {
				uploaded = data;
			},
		},
	}).prepare({ runId: "cloud", empty: true });
	const driver = createDaemonDriver({
		daemonEntry: "unused",
		workspace: workspace.path,
		env: {},
	});
	await driver.start({
		sessionId: "cloud",
		prompt: "write outputs/result.txt",
		permissionMode: "unrestricted",
	} as any);
	expect(captured.prompt.workLocationMode).toBe("shared");
	const sessions = new SessionStore(join(root, "sessions.json"));
	const messages: any[] = [];
	const server = new AgentServer(
		{
			async *complete() {
				yield {
					type: "tool_request" as const,
					request: {
						id: "write",
						tool: "writeFile" as const,
						path: "outputs/result.txt",
						content: "TASK_RESULT",
					},
					reason: "task output",
				};
				yield { type: "done" as const };
			},
		},
		(message) => messages.push(message),
		sessions,
		{
			workspaceRoot: workspace.path,
			harnesses: { defaultHarnessId: "native" },
		},
	);
	try {
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: captured.prompt,
		});
		expect(messages.find((message) => message.id === 1)?.error).toBeUndefined();
		for (
			let n = 0;
			n < 200 &&
			(await sessions.get("cloud"))?.runs.at(-1)?.status !== "completed";
			n++
		)
			await new Promise((resolve) => setTimeout(resolve, 10));
		expect((await sessions.get("cloud"))?.runs.at(-1)?.status).toBe(
			"completed",
		);
		expect(
			await readFile(join(workspace.path, "outputs/result.txt"), "utf8"),
		).toBe("TASK_RESULT");
		expect((await workspace.saveOutputs()).uploaded).toBe(true);
		expect(uploaded?.length).toBeGreaterThan(0);
	} finally {
		await server.shutdown();
		await rm(root, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 100,
		});
	}
});
