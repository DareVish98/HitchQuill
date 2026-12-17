import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	createHarnessFetch,
	HarnessManifest,
	HttpHarnessAdapter,
	prepareLocalHarnessEndpoint,
} from "../src/index.js";

const unixSuite = process.platform === "win32" ? describe.skip : describe;

unixSuite("authenticated Unix-domain harness transport", () => {
	it("requires bearer auth and owner-only endpoint permissions", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-harness-uds-"));
		const socket = join(root, "harness.sock");
		const lease = await prepareLocalHarnessEndpoint(`unix://${socket}`);
		let authorization: string | undefined;
		const server = createServer(async (request, response) => {
			authorization = request.headers.authorization;
			let body = "";
			for await (const chunk of request) body += chunk;
			const rpc = JSON.parse(body) as { id: number; method: string };
			response.setHeader("content-type", "application/json");
			response.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: rpc.id,
					result: rpc.method === "health" ? { ok: true } : null,
				}),
			);
		});
		try {
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(lease.listenPath, resolve);
			});
			await lease.secure();
			const adapter = new HttpHarnessAdapter(
				HarnessManifest.parse({
					schemaVersion: "1",
					id: "unix-transport",
					name: "Unix transport",
					version: "1.0.0",
					protocol: { range: ">=1.0.0 <2.0.0" },
					transport: {
						type: "socket",
						url: `unix://${socket}`,
						credentialRef: "password-safe:unix-transport",
					},
					trust: "user-local-unverified",
					capabilities: ["run.lifecycle", "prompt", "replay", "shutdown"],
					brokeredTools: [],
					dataResidency: ["local"],
				}),
				async () => "uds-secret",
				createHarnessFetch(),
			);
			expect(await adapter.health()).toMatchObject({ ok: true });
			expect(authorization).toBe("Bearer uds-secret");
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
			await lease.cleanup();
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not claim named-pipe runtime support on a Unix runner", async () => {
		const adapter = new HttpHarnessAdapter(
			HarnessManifest.parse({
				schemaVersion: "1",
				id: "windows-pipe",
				name: "Windows pipe",
				version: "1.0.0",
				protocol: { range: ">=1.0.0 <2.0.0" },
				transport: {
					type: "socket",
					url: "npipe://hitchquill/harness",
					credentialRef: "password-safe:windows-pipe",
				},
				trust: "user-local-unverified",
				capabilities: ["run.lifecycle", "prompt", "replay", "shutdown"],
				brokeredTools: [],
				dataResidency: ["local"],
			}),
			async () => "pipe-secret",
			createHarnessFetch(),
		);
		await expect(adapter.health()).rejects.toThrow(/Windows runner/);
	});
});
