import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	assertBudgetScopeAccess,
	budgetWorkflowConfigFromEnvironment,
	createApp,
	hqaiCommandScript,
	macAppInstallScript,
	matchAutoApprovalRule,
} from "./app.js";
import type { AuthContext } from "./auth.js";
import { InMemoryOperationalRepository } from "./operational-store.js";

let app: FastifyInstance;
beforeEach(async () => {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-control-plane-"));
	app = createApp({
		eventStorePath: join(root, "events.json"),
		authOptions: { allowDevelopmentBypass: true },
	});
});
afterEach(async () => app.close());

describe("control plane", () => {
	it("starts without a budget notification webhook", async () => {
		const response = await app.inject({ method: "GET", url: "/health" });
		expect(response.statusCode).toBe(200);
	});

	it("strictly validates deterministic auto-approval configuration", () => {
		expect(
			budgetWorkflowConfigFromEnvironment({
				HITCHQUILL_BUDGET_APPROVAL_STAGES: "2",
				HITCHQUILL_BUDGET_AUTO_APPROVAL_RULES: JSON.stringify([
					{
						id: "small-user-bump",
						version: 3,
						scopeTypes: ["user"],
						maxAmountMicros: "5000000",
						maxDurationSeconds: 3600,
						rationale: "Low-risk short user bump",
					},
				]),
			}),
		).toMatchObject({
			requiredStages: 2,
			autoApprovalRules: [{ id: "small-user-bump", version: 3 }],
		});
		expect(() =>
			budgetWorkflowConfigFromEnvironment({
				HITCHQUILL_BUDGET_AUTO_APPROVAL_RULES: '[{"id":"incomplete"}]',
			}),
		).toThrow();
	});

	it("matches auto-approval only within scope, amount, and duration", () => {
		const config = budgetWorkflowConfigFromEnvironment({
			HITCHQUILL_BUDGET_AUTO_APPROVAL_RULES: JSON.stringify([
				{
					id: "short-user",
					version: 1,
					scopeTypes: ["user"],
					maxAmountMicros: "100",
					maxDurationSeconds: 60,
					rationale: "Short low-cost user exception",
				},
			]),
		});
		const base = {
			idempotencyKey: "request",
			scopeType: "user" as const,
			scopeId: "user-1",
			amountMicros: "100",
			currency: "USD",
			periodType: "monthly" as const,
			reason: "Short capacity need",
			permanent: false,
			expiresAt: "2026-07-30T12:01:00.000Z",
		};
		expect(
			matchAutoApprovalRule(base, config, new Date("2026-07-30T12:00:00Z")),
		).toMatchObject({ ruleId: "short-user", ruleVersion: 1 });
		expect(
			matchAutoApprovalRule(
				{ ...base, amountMicros: "101" },
				config,
				new Date("2026-07-30T12:00:00Z"),
			),
		).toBeUndefined();
	});

	it("enforces self, mapped team, and admin-only broader bump scopes", () => {
		const user: AuthContext = {
			tenantId: "tenant",
			userId: "user-1",
			roles: ["user"],
			teams: ["team-1"],
			edition: "developer",
			via: "bearer",
		};
		expect(() => assertBudgetScopeAccess(user, "user", "user-1")).not.toThrow();
		expect(() => assertBudgetScopeAccess(user, "team", "team-1")).not.toThrow();
		expect(() => assertBudgetScopeAccess(user, "user", "user-2")).toThrow(
			/admin role required/,
		);
		expect(() => assertBudgetScopeAccess(user, "project", "project-1")).toThrow(
			/admin role required/,
		);
		expect(() =>
			assertBudgetScopeAccess(
				{ ...user, roles: ["admin"] },
				"project",
				"project-1",
			),
		).not.toThrow();
	});

	it("reports deployment capabilities", async () => {
		const response = await app.inject({ method: "GET", url: "/health" });
		expect(response.statusCode).toBe(200);
		expect(response.json()).toMatchObject({
			status: "ok",
			service: "hitchquill-control-plane",
		});
	});

	it("registers isolated workers", async () => {
		const registered = await app.inject({
			method: "POST",
			url: "/v1/workers/register",
			payload: {
				id: "worker-1",
				labels: { os: "linux", runtime: "container" },
				capacity: 2,
				publicKey: "test-public-key",
			},
		});
		expect(registered.statusCode).toBe(201);
		const workers = await app.inject({ method: "GET", url: "/v1/workers" });
		expect(workers.json().workers).toHaveLength(1);
	});

	it("enforces managed policy on runs and exports an integrity-checked audit chain", async () => {
		const policy = await app.inject({
			method: "PUT",
			url: "/v1/policies/*",
			payload: {
				allowedProviders: ["openai"],
				allowedModels: ["managed-model"],
				allowedTools: ["git"],
				allowedPlugins: ["review"],
				allowedMcpServers: ["issues"],
				allowedHooks: ["pre-commit"],
				allowedPermissionModes: ["approval-required"],
				maxTaskTokens: 5_000,
				retentionDays: 7,
				allowedResidencies: ["eu-west"],
				allowedNetworkHosts: ["api.openai.com"],
				allowedUpdateChannels: ["stable"],
			},
		});
		expect(policy.statusCode).toBe(200);

		const denied = await app.inject({
			method: "POST",
			url: "/v1/agent-runs",
			payload: {
				idempotencyKey: "managed-denied",
				repository: "https://example.invalid/repository.git",
				objective: "verify policy",
				owner: "local-user",
				providerId: "unapproved-provider",
				modelId: "managed-model",
			},
		});
		expect(denied.statusCode).toBe(403);
		expect(denied.json()).toMatchObject({ capability: "provider" });

		const allowed = await app.inject({
			method: "POST",
			url: "/v1/agent-runs",
			payload: {
				idempotencyKey: "managed-allowed",
				repository: "https://example.invalid/repository.git",
				objective: "verify policy",
				owner: "local-user",
				providerId: "openai",
				modelId: "managed-model",
				tools: ["git"],
				plugins: ["review"],
				mcpServers: ["issues"],
				hooks: ["pre-commit"],
				dataResidency: "eu-west",
				updateChannel: "stable",
				networkPolicy: ["api.openai.com"],
			},
		});
		expect(allowed.statusCode).toBe(202);
		expect(new Date(allowed.json().run.retainUntil).getTime()).toBeGreaterThan(
			Date.now(),
		);

		const audit = await app.inject({
			method: "GET",
			url: "/v1/audit/export?format=webhook",
		});
		expect(audit.statusCode).toBe(200);
		expect(audit.json()).toMatchObject({
			schemaVersion: 1,
			integrity: { valid: true },
		});
	});

	it("deletes expired regional run state while preserving a tombstone result", async () => {
		const clock = new Date("2026-09-23T10:00:00.000Z");
		const repository = new InMemoryOperationalRepository(() => clock);
		await repository.createRun(
			"tenant-a",
			{ idempotencyKey: "expired" },
			{
				id: "run-expired",
				status: "queued",
				retainUntil: "2026-09-22T10:00:00.000Z",
			},
			{},
			"alice",
		);
		expect(await repository.enforceRetention(clock)).toBe(1);
		await expect(repository.getRun("tenant-a", "run-expired")).rejects.toThrow(
			/run not found/,
		);
	});

	it("places residency-bound runs only on workers in the required region", async () => {
		const repository = new InMemoryOperationalRepository();
		await repository.createRun(
			"tenant-a",
			{ idempotencyKey: "regional" },
			{ id: "run-regional", status: "queued", dataResidency: "eu-west" },
			{},
			"alice",
		);
		await repository.registerWorker("tenant-a", {
			id: "worker-us",
			labels: { region: "us-east" },
			capacity: 1,
			publicKey: "test",
		});
		await expect(
			repository.claimRun(
				"tenant-a",
				"run-regional",
				"claim-us",
				"worker-us",
				60,
				"alice",
			),
		).rejects.toThrow(/required residency eu-west/);
		await repository.registerWorker("tenant-a", {
			id: "worker-eu",
			labels: { region: "eu-west" },
			capacity: 1,
			publicKey: "test",
		});
		await expect(
			repository.claimRun(
				"tenant-a",
				"run-regional",
				"claim-eu",
				"worker-eu",
				60,
				"alice",
			),
		).resolves.toMatchObject({ run: { status: "running" } });
	});

	it("creates idempotent durable runs with cursor replay and handoff lineage", async () => {
		const payload = {
			idempotencyKey: "request-1",
			repository: "https://example.invalid/repository.git",
			objective: "verify the change",
			owner: "user-1",
		};
		const created = await app.inject({
			method: "POST",
			url: "/v1/agent-runs",
			payload,
		});
		expect(created.statusCode).toBe(202);
		const run = created.json().run;
		const duplicate = await app.inject({
			method: "POST",
			url: "/v1/agent-runs",
			payload,
		});
		expect(duplicate.statusCode).toBe(200);
		expect(duplicate.json().run.id).toBe(run.id);

		await app.inject({
			method: "POST",
			url: `/v1/agent-runs/${run.id}/events`,
			payload: {
				commandId: "checkpoint-command",
				type: "checkpoint",
				payload: { checkpointId: "checkpoint-1" },
			},
		});
		const handoff = await app.inject({
			method: "POST",
			url: `/v1/agent-runs/${run.id}/handoffs`,
			payload: {
				commandId: "handoff-command",
				direction: "cloud-to-local",
				checkpointId: "checkpoint-1",
				repositoryDigest: "a".repeat(64),
			},
		});
		expect(handoff.statusCode).toBe(201);
		const state = await app.inject({
			method: "GET",
			url: `/v1/agent-runs/${run.id}`,
		});
		expect(state.json()).toMatchObject({
			status: "running",
			checkpointLineage: ["checkpoint-1"],
			lastHandoff: { direction: "cloud-to-local" },
		});
		const page = await app.inject({
			method: "GET",
			url: `/v1/agent-runs/${run.id}/events?cursor=1`,
		});
		expect(page.json().gap).toBeNull();
	});

	it("persists only operational metadata and recovers expired worker leases", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-control-recovery-"));
		const eventStorePath = join(root, "events.json");
		let clock = new Date("2026-07-28T10:00:00.000Z");
		const operationalRepository = new InMemoryOperationalRepository(
			() => clock,
		);
		await app.close();
		app = createApp({
			eventStorePath,
			now: () => clock,
			authOptions: { allowDevelopmentBypass: true },
			operationalRepository,
		});
		const created = await app.inject({
			method: "POST",
			url: "/v1/agent-runs",
			payload: {
				idempotencyKey: "privacy-request",
				repository: "https://example.invalid/repository.git",
				objective: "secret local prompt body",
				owner: "user-1",
				chatId: "chat-opaque",
				sessionId: "session-opaque",
				traceId: "trace-opaque",
			},
		});
		const run = created.json().run;
		expect(run).not.toHaveProperty("objective");
		expect(run.objectiveHash).toHaveLength(64);
		const rejected = await app.inject({
			method: "POST",
			url: `/v1/agent-runs/${run.id}/events`,
			payload: {
				commandId: "leaky-event",
				type: "progress",
				payload: { toolOutput: "must stay local" },
			},
		});
		expect(rejected.statusCode).toBe(400);
		const claimed = await app.inject({
			method: "POST",
			url: `/v1/agent-runs/${run.id}/claim`,
			payload: {
				commandId: "claim-1",
				workerId: "worker-1",
				leaseSeconds: 10,
			},
		});
		expect(claimed.json().run.status).toBe("running");
		clock = new Date("2026-07-28T10:00:11.000Z");
		const recovered = await app.inject({
			method: "POST",
			url: `/v1/agent-runs/${run.id}/recover`,
			payload: { commandId: "recover-1" },
		});
		expect(recovered.json().run.status).toBe("interrupted");

		await app.close();
		app = createApp({
			eventStorePath,
			now: () => clock,
			authOptions: { allowDevelopmentBypass: true },
			operationalRepository,
		});
		const afterRestart = await app.inject({
			method: "GET",
			url: `/v1/agent-runs/${run.id}`,
		});
		expect(afterRestart.json()).toMatchObject({
			status: "interrupted",
			chatId: "chat-opaque",
			traceId: "trace-opaque",
		});
		expect(JSON.stringify(afterRestart.json())).not.toContain(
			"secret local prompt body",
		);
		expect(JSON.stringify(afterRestart.json())).not.toContain(
			"must stay local",
		);
	});

	it("reads channel files and release assets from GitHub Releases", async () => {
		await app.close();
		const calls: string[] = [];
		const manifest = {
			version: "1.2.3",
			artifacts: [
				{
					name: "hitchquill-code-linux-x64.tar.gz",
					url: "https://github.com/acme/hitchquill/releases/download/v1.2.3/hitchquill-code-linux-x64.tar.gz",
				},
			],
		};
		app = createApp({
			authOptions: { allowDevelopmentBypass: true },
			updateConfig: {
				gitlabApiUrl: "",
				projectId: "",
				githubRepo: "acme/hitchquill",
				publicBaseUrl: "https://updates.example.test",
			},
			updateFetch: (async (input) => {
				calls.push(String(input));
				return String(input).endsWith("/stable.json")
					? new Response(JSON.stringify(manifest))
					: new Response("immutable-binary");
			}) as typeof fetch,
		});
		const feed = await app.inject({ method: "GET", url: "/v1/updates/stable" });
		expect(feed.statusCode).toBe(200);
		// Published as-is: its asset URLs are the release's own.
		expect(feed.json().artifacts[0].url).toBe(manifest.artifacts[0]?.url);
		const asset = await app.inject({
			method: "GET",
			url: "/v1/updates/assets/1.2.3/hitchquill-code-linux-x64.tar.gz",
		});
		expect(asset.statusCode).toBe(200);
		expect(calls).toEqual([
			"https://github.com/acme/hitchquill/releases/download/channels/stable.json",
			"https://github.com/acme/hitchquill/releases/download/v1.2.3/hitchquill-code-linux-x64.tar.gz",
		]);
	});

	it("proxies private immutable updates without exposing GitLab credentials", async () => {
		await app.close();
		const calls: Array<{ url: string; token?: string }> = [];
		const manifest = {
			version: "1.2.3",
			artifacts: [
				{
					name: "hitchquill-code-linux-x64.tar.gz",
					url: "https://updates.example.test/v1/updates/assets/1.2.3/hitchquill-code-linux-x64.tar.gz",
				},
			],
			signature: "signed-over-the-proxy-url",
		};
		app = createApp({
			authOptions: { allowDevelopmentBypass: true },
			updateConfig: {
				gitlabApiUrl: "https://gitlab.example.test/api/v4",
				projectId: "42",
				serviceToken: "server-only-token",
				publicBaseUrl: "https://updates.example.test",
			},
			updateFetch: (async (input, init) => {
				calls.push({
					url: String(input),
					token: new Headers(init?.headers).get("private-token") ?? undefined,
				});
				return String(input).endsWith("/stable.json")
					? new Response(JSON.stringify(manifest))
					: new Response("immutable-binary");
			}) as typeof fetch,
		});
		const feed = await app.inject({
			method: "GET",
			url: "/v1/updates/stable",
		});
		expect(feed.statusCode).toBe(200);
		expect(feed.headers["cache-control"]).toContain("must-revalidate");
		expect(feed.body).not.toContain("server-only-token");
		const asset = await app.inject({
			method: "GET",
			url: "/v1/updates/assets/1.2.3/hitchquill-code-linux-x64.tar.gz",
		});
		expect(asset.statusCode).toBe(200);
		expect(asset.headers["cache-control"]).toContain("immutable");
		expect(calls).toEqual([
			{
				url: "https://gitlab.example.test/api/v4/projects/42/packages/generic/hitchquill/channels/stable.json",
				token: "server-only-token",
			},
			{
				url: "https://gitlab.example.test/api/v4/projects/42/packages/generic/hitchquill/1.2.3/hitchquill-code-linux-x64.tar.gz",
				token: "server-only-token",
			},
		]);
	});

	it("serves the list of kept releases and one release's manifest from the same registry", async () => {
		await app.close();
		const urls: string[] = [];
		const archived = {
			version: "1.1.0",
			artifacts: [
				{
					name: "hitchquill-code-macos-arm64.zip",
					url: "https://updates.example.test/v1/updates/assets/1.1.0/hitchquill-code-macos-arm64.zip",
				},
			],
			signature: "signed",
		};
		const list = {
			kind: "version-index",
			versions: [{ version: "1.1.0" }],
			signature: "signed",
		};
		app = createApp({
			authOptions: { allowDevelopmentBypass: true },
			updateConfig: {
				gitlabApiUrl: "https://gitlab.example.test/api/v4",
				projectId: "42",
				serviceToken: "server-only-token",
				publicBaseUrl: "https://updates.example.test",
			},
			updateFetch: (async (input) => {
				const url = String(input);
				urls.push(url);
				if (url.endsWith("/index-stable.json"))
					return new Response(JSON.stringify(list));
				if (url.endsWith("/archive-1.1.0.json"))
					return new Response(JSON.stringify(archived));
				if (url.endsWith("/archive-1.0.0.json"))
					return new Response(
						JSON.stringify({
							...archived,
							version: "1.0.0",
							// A kept manifest that points outside the proxy is refused.
							artifacts: [
								{ name: "x.zip", url: "https://elsewhere.example.test/x.zip" },
							],
						}),
					);
				return new Response("not found", { status: 404 });
			}) as typeof fetch,
		});
		const index = await app.inject({
			method: "GET",
			url: "/v1/updates/stable/versions",
		});
		expect(index.statusCode).toBe(200);
		expect(index.json()).toEqual(list);
		expect(index.headers["cache-control"]).toContain("must-revalidate");
		const kept = await app.inject({
			method: "GET",
			url: "/v1/updates/stable/versions/1.1.0",
		});
		expect(kept.statusCode).toBe(200);
		expect(kept.json()).toEqual(archived);
		// A second ask is answered from the cache; the etag lets a client skip the body.
		const again = await app.inject({
			method: "GET",
			url: "/v1/updates/stable/versions/1.1.0",
			headers: { "if-none-match": String(kept.headers.etag) },
		});
		expect(again.statusCode).toBe(304);
		expect(
			(
				await app.inject({
					method: "GET",
					url: "/v1/updates/stable/versions/9.9.9",
				})
			).statusCode,
		).toBe(404);
		expect(
			(
				await app.inject({
					method: "GET",
					url: "/v1/updates/stable/versions/1.0.0",
				})
			).statusCode,
		).toBeGreaterThanOrEqual(500);
		// Only versions and channels in their own shape reach the registry.
		expect(
			(
				await app.inject({
					method: "GET",
					url: "/v1/updates/stable/versions/..%2F..%2Fsecret",
				})
			).statusCode,
		).toBeGreaterThanOrEqual(400);
		expect(
			(await app.inject({ method: "GET", url: "/v1/updates/preview/versions" }))
				.statusCode,
		).toBeGreaterThanOrEqual(400);
		expect(urls).toEqual([
			"https://gitlab.example.test/api/v4/projects/42/packages/generic/hitchquill/channels/index-stable.json",
			"https://gitlab.example.test/api/v4/projects/42/packages/generic/hitchquill/channels/archive-1.1.0.json",
			"https://gitlab.example.test/api/v4/projects/42/packages/generic/hitchquill/channels/archive-9.9.9.json",
			"https://gitlab.example.test/api/v4/projects/42/packages/generic/hitchquill/channels/archive-1.0.0.json",
		]);
	});

	it("does not encode an already-encoded GitLab project path twice", async () => {
		await app.close();
		const urls: string[] = [];
		app = createApp({
			authOptions: { allowDevelopmentBypass: true },
			updateConfig: {
				gitlabApiUrl: "https://gitlab.example.test/api/v4",
				projectId: "group%2Fteam%2FHitchQuill",
				serviceToken: "server-only-token",
				publicBaseUrl: "https://updates.example.test",
			},
			updateFetch: (async (input) => {
				urls.push(String(input));
				return new Response(
					JSON.stringify({ version: "1.0.0", artifacts: [] }),
				);
			}) as typeof fetch,
		});
		await app.inject({ method: "GET", url: "/v1/updates/stable" });
		expect(urls[0]).toBe(
			"https://gitlab.example.test/api/v4/projects/group%2Fteam%2FHitchQuill/packages/generic/hitchquill/channels/stable.json",
		);
	});

	it("lets a dropped build download resume from where it stopped", async () => {
		await app.close();
		const seen: Array<string | null> = [];
		app = createApp({
			authOptions: { allowDevelopmentBypass: true },
			updateConfig: {
				gitlabApiUrl: "https://gitlab.example.test/api/v4",
				projectId: "42",
				serviceToken: "server-only-token",
				publicBaseUrl: "https://updates.example.test",
			},
			updateFetch: (async (_input, init) => {
				const range = new Headers(init?.headers).get("range");
				seen.push(range);
				return range
					? new Response("tail", {
							status: 206,
							headers: {
								"content-range": "bytes 6-9/10",
								"content-length": "4",
							},
						})
					: new Response("whole-file");
			}) as typeof fetch,
		});
		const resumed = await app.inject({
			method: "GET",
			url: "/v1/updates/assets/1.0.0/hitchquill-code-macos-arm64.zip",
			headers: { range: "bytes=6-" },
		});
		expect(resumed.statusCode).toBe(206);
		expect(resumed.headers["content-range"]).toBe("bytes 6-9/10");
		expect(resumed.headers["accept-ranges"]).toBe("bytes");
		expect(resumed.body).toBe("tail");
		const junk = await app.inject({
			method: "GET",
			url: "/v1/updates/assets/1.0.0/hitchquill-code-macos-arm64.zip",
			headers: { range: "bytes=0-5,7-9" },
		});
		expect(junk.statusCode).toBe(200);
		expect(seen).toEqual(["bytes=6-", null]);
	});

	it("serves the HitchQuill app's own channel, download and installer", async () => {
		await app.close();
		const calls: string[] = [];
		const appManifest = {
			version: "2.0.0",
			artifacts: [
				{
					name: "hitchquill-app-macos-arm64.zip",
					component: "hitchquill-app",
					platform: "darwin",
					architecture: "arm64",
					url: "https://github.com/acme/hitchquill/releases/download/app-v2.0.0/hitchquill-app-macos-arm64.zip",
				},
			],
		};
		app = createApp({
			authOptions: { allowDevelopmentBypass: true },
			updateConfig: {
				gitlabApiUrl: "",
				projectId: "",
				githubRepo: "acme/hitchquill",
				publicBaseUrl: "https://updates.example.test",
			},
			updateFetch: (async (input) => {
				calls.push(String(input));
				return String(input).endsWith("/app-stable.json")
					? new Response(JSON.stringify(appManifest))
					: new Response("not found", { status: 404 });
			}) as typeof fetch,
		});
		const feed = await app.inject({
			method: "GET",
			url: "/v1/updates/app/stable",
		});
		expect(feed.statusCode).toBe(200);
		expect(feed.json().version).toBe("2.0.0");
		const download = await app.inject({
			method: "GET",
			url: "/download/macos-app?arch=arm64",
		});
		expect(download.statusCode).toBe(302);
		expect(download.headers.location).toBe(appManifest.artifacts[0]?.url);
		// HitchQuill Code's channel is a file of its own: never the app's.
		expect(
			(await app.inject({ method: "GET", url: "/v1/updates/stable" }))
				.statusCode,
		).toBe(404);
		expect(calls).toContain(
			"https://github.com/acme/hitchquill/releases/download/channels/app-stable.json",
		);
		const script = (await app.inject({ method: "GET", url: "/install-app" }))
			.body;
		expect(spawnSync("bash", ["-n"], { input: script }).status).toBe(0);
		expect(script).toContain('APP_NAME="HitchQuill.app"');
		expect(script).toContain("/download/macos-app?arch=$ARCH");
		expect(script).toContain("CHUNK=8388608");
		expect(script).not.toContain("HitchQuill Code");
	});

	it("serves an installer that is valid shell and resumes a dropped download", async () => {
		const script = (await app.inject({ method: "GET", url: "/install" })).body;
		expect(spawnSync("bash", ["-n"], { input: script }).status).toBe(0);
		// Pieces of 8 MB that halve on a failed try, so a slow connection still
		// fits each piece inside the 16 seconds the proxy allows; a whole-file
		// request is the fallback for a server that ignores ranges.
		expect(script).toContain("CHUNK=8388608");
		expect(script).toContain("CHUNK=$((CHUNK / 2))");
		expect(script).toContain('curl -sSL -r "$OFFSET-$END"');
		expect(script).toContain("curl -sSL -C -");
		expect(script).toContain("resuming");
		// It waits for the running app to quit before swapping it, and says so
		// when it will not, instead of leaving the old version running.
		expect(script).toContain("HitchQuill Code is still running");
		expect(script.indexOf("HitchQuill Code is still running")).toBeLessThan(
			script.indexOf('mv "$WORK/app/$APP_NAME" "$DEST/"'),
		);
	});

	it("removes an old npm install of the CLI before it links the bundled one", async () => {
		const script = (await app.inject({ method: "GET", url: "/install" })).body;
		expect(script).toContain("remove_old_npm_cli");
		expect(script).toContain("uninstall -g @hitchquill/cli");
		// Only a command that resolves into the @hitchquill/cli package is touched.
		expect(script).toContain("*/node_modules/@hitchquill/cli/*");
		expect(script.indexOf("remove_old_npm_cli ||")).toBeLessThan(
			script.indexOf('"$CLI" install-command'),
		);
	});

	// Both installers have the app's own CLI write the shared command, and
	// link the launcher the old way only for a build that cannot.
	for (const [name, launcher] of [
		[
			"HitchQuill Code",
			"Contents/Resources/app/extensions/hitchquill/cli/hqai",
		],
		["the HitchQuill app", "Contents/Resources/app/dist/cli/hqai"],
	] as const)
		it(`the ${name} installer has the bundled CLI write the hqai command`, () => {
			const fragment = hqaiCommandScript(launcher);
			const root = mkdtempSync(join(tmpdir(), "hitchquill-hqai-command-"));
			try {
				const dest = join(root, "Applications");
				const home = join(root, "home");
				mkdirSync(home, { recursive: true });
				const cli = join(dest, "Some.app", launcher);
				mkdirSync(join(cli, ".."), { recursive: true });
				const run = (body: string) => {
					writeFileSync(cli, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
					return spawnSync(
						"bash",
						[
							"-c",
							`set -euo pipefail\nAPP_NAME=Some.app\nDEST=${dest}\n${fragment}`,
						],
						{ env: { PATH: "/usr/bin:/bin", HOME: home }, encoding: "utf8" },
					);
				};
				const bin = join(home, ".local/bin");
				// A current build writes the command itself.
				const current = run(
					`[ "$1" = install-command ] && echo wrote > "$HOME/wrote" && exit 0; exit 9`,
				);
				expect(current.status).toBe(0);
				expect(readFileSync(join(home, "wrote"), "utf8")).toBe("wrote\n");
				expect(existsSync(join(bin, "hqai"))).toBe(false);
				expect(readFileSync(join(home, ".zshrc"), "utf8")).toContain(
					'export PATH="$HOME/.local/bin:$PATH"'.replace("$HOME", home),
				);
				// An older build says "unknown command": the launcher is linked.
				const older = run('echo "hqai: unknown command: $1" >&2; exit 2');
				expect(older.status).toBe(0);
				expect(older.stdout).toContain("Installed the hqai command");
				expect(readlinkSync(join(bin, "hqai"))).toBe(cli);
				expect(readlinkSync(join(bin, "hquill"))).toBe(cli);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});

	it("the npm cleanup in the installer removes an nvm install and leaves other commands alone", async () => {
		const script = (await app.inject({ method: "GET", url: "/install" })).body;
		const fn = script.slice(
			script.indexOf("remove_old_npm_cli() {"),
			script.indexOf("remove_old_npm_cli || true"),
		);
		const home = mkdtempSync(join(tmpdir(), "hitchquill-install-"));
		try {
			const prefix = join(home, ".nvm/versions/node/v20.1.0");
			const pkg = join(prefix, "lib/node_modules/@hitchquill/cli");
			mkdirSync(join(pkg, "dist"), { recursive: true });
			writeFileSync(
				join(pkg, "package.json"),
				'{\n  "name": "@hitchquill/cli"\n}',
			);
			writeFileSync(join(pkg, "dist/index.js"), "");
			mkdirSync(join(prefix, "bin"), { recursive: true });
			symlinkSync(
				"../lib/node_modules/@hitchquill/cli/dist/index.js",
				join(prefix, "bin/hqai"),
			);
			const foreign = join(home, ".local/bin/hqai");
			mkdirSync(join(home, ".local/bin"), { recursive: true });
			writeFileSync(foreign, "#!/bin/sh\n");
			const run = spawnSync("bash", ["-c", `${fn}\nremove_old_npm_cli`], {
				env: { PATH: "/usr/bin:/bin", HOME: home },
				encoding: "utf8",
			});
			expect(run.status).toBe(0);
			expect(run.stdout).toContain("Removed the old npm install of hqai");
			expect(existsSync(pkg)).toBe(false);
			expect(existsSync(join(prefix, "bin/hqai"))).toBe(false);
			expect(existsSync(foreign)).toBe(true);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	// The app's agents outlive its window, so the installer has to stop them
	// itself, and it must find HitchQuill by the program a process runs: a
	// shell whose command line only mentions the app's path is not HitchQuill.
	it.skipIf(process.platform !== "darwin")(
		"the app installer quits the window, stops the folders' agents and leaves other processes alone",
		async () => {
			const script = macAppInstallScript("https://hitchquill.example.test");
			const stop = script.slice(
				script.indexOf("hitchquill_pids() {"),
				script.indexOf("\nstop_hitchquill\n") + "\nstop_hitchquill\n".length,
			);
			const root = mkdtempSync(join(tmpdir(), "hitchquill-install-app-"));
			const started: ChildProcess[] = [];
			try {
				const dest = join(root, "Applications");
				const home = join(root, "home");
				const program = join(dest, "HitchQuill.app/Contents/MacOS/HitchQuill");
				mkdirSync(join(program, ".."), { recursive: true });
				symlinkSync("/bin/bash", program);
				const daemonDir = join(home, ".hitchquill/daemon");
				mkdirSync(daemonDir, { recursive: true });
				const registry = join(daemonDir, "abc.json");
				writeFileSync(
					registry,
					JSON.stringify({ workspace: join(home, "project"), pid: 1 }),
				);
				const loop = 'trap "exit 0" TERM; while :; do sleep 0.1; done';
				const start = (command: string, args: string[]) => {
					const child = spawn(command, args, { stdio: "ignore" });
					started.push(child);
					return child;
				};
				const window = start(program, ["-c", loop]);
				const agent = start(program, [
					"-c",
					loop,
					"hitchquill-agent.js",
					"--registry",
					registry,
				]);
				const bystander = start("/bin/bash", [
					"-c",
					`${loop}; echo ${program} --registry ${registry}`,
				]);
				// osascript's quit, for the window only.
				const bin = join(root, "bin");
				mkdirSync(bin);
				writeFileSync(
					join(bin, "osascript"),
					`#!/bin/bash\nkill ${window.pid}\n`,
					{ mode: 0o755 },
				);
				await new Promise((done) => setTimeout(done, 300));
				const exited = (child: ChildProcess) =>
					new Promise<void>((done) =>
						child.exitCode !== null || child.signalCode !== null
							? done()
							: child.once("exit", () => done()),
					);
				const run = spawnSync(
					"bash",
					[
						"-c",
						`set -euo pipefail\nAPP_NAME=HitchQuill.app\nDEST=${dest}\n${stop}`,
					],
					{
						env: { PATH: `${bin}:/usr/bin:/bin:/usr/sbin`, HOME: home },
						encoding: "utf8",
						timeout: 60_000,
					},
				);
				expect(run.stderr).toBe("");
				expect(run.status).toBe(0);
				expect(run.stdout).toContain("Quitting HitchQuill to update it...");
				expect(run.stdout).toContain("Stopped 1 background agent.");
				expect(run.stdout).toContain("pick up again when HitchQuill reopens");
				expect(run.stdout).toContain("  ~/project");
				await Promise.all([exited(window), exited(agent)]);
				expect(agent.signalCode ?? agent.exitCode).toBe(0);
				expect(bystander.exitCode).toBeNull();
				expect(bystander.signalCode).toBeNull();
				// The app resumes that folder's chats when it opens.
				const marker = readFileSync(
					join(daemonDir, "resume-after-update"),
					"utf8",
				);
				expect(marker).toMatch(/^stopped \d+\n/);
				expect(marker.split("\n")[1]).toBe(join(home, "project"));
			} finally {
				for (const child of started) child.kill("SIGKILL");
				rmSync(root, { recursive: true, force: true });
			}
		},
		70_000,
	);

	it("serves the Mac installer and latest build without a sign-in", async () => {
		await app.close();
		const manifest = {
			version: "0.2.0",
			artifacts: [
				{
					name: "hitchquill-code-macos-arm64.zip",
					component: "hitchquill-code",
					platform: "darwin",
					architecture: "arm64",
					url: "https://hitchquill.example.test/v1/updates/assets/0.2.0/hitchquill-code-macos-arm64.zip",
				},
			],
			signature: "signed-over-the-proxy-url",
		};
		// No development bypass: everything else here needs a sign-in.
		app = createApp({
			updateConfig: {
				gitlabApiUrl: "https://gitlab.example.test/api/v4",
				projectId: "42",
				serviceToken: "server-only-token",
				publicBaseUrl: "https://hitchquill.example.test",
			},
			updateFetch: (async () =>
				new Response(JSON.stringify(manifest))) as typeof fetch,
		});
		const install = await app.inject({ method: "GET", url: "/install" });
		expect(install.statusCode).toBe(200);
		expect(install.body).toContain(
			'"https://hitchquill.example.test/download/macos?arch=$ARCH"',
		);
		// A missing release reads as a sentence, not a curl error, and an
		// existing app is kept until the new one is in place.
		expect(install.body).toContain("No HitchQuill Code build is published");
		expect(install.body).toContain("previous.app");
		expect(install.body).not.toContain("server-only-token");
		const download = await app.inject({
			method: "GET",
			url: "/download/macos?arch=arm64",
		});
		expect(download.statusCode).toBe(302);
		expect(download.headers.location).toBe(manifest.artifacts[0].url);
		const intel = await app.inject({
			method: "GET",
			url: "/download/macos?arch=x64",
		});
		expect(intel.statusCode).toBe(404);
		const feed = await app.inject({ method: "GET", url: "/v1/updates/stable" });
		expect(feed.statusCode).toBe(200);
		const other = await app.inject({ method: "GET", url: "/v1/harnesses" });
		// Still refused (no sign-in configured in this test: 503).
		expect(other.statusCode).toBeGreaterThanOrEqual(400);
	});

	it("validates OIDC signatures instead of trusting identity headers", async () => {
		const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
		const jwk = keys.publicKey.export({ format: "jwk" });
		const rotatedKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
		const rotatedJwk = rotatedKeys.publicKey.export({ format: "jwk" });
		let jwksCalls = 0;
		await app.close();
		app = createApp({
			authOptions: {
				issuer: "https://identity.example.test",
				audience: "hitchquill-control-plane",
				tenantId: "tenant-1",
				clientId: "client-1",
				redirectUri: "https://hitchquill.example.test/auth/callback",
				cookieKey: Buffer.alloc(32, 7).toString("base64"),
				fetch: (async (input) => {
					return String(input).endsWith("openid-configuration")
						? new Response(
								JSON.stringify({
									issuer: "https://identity.example.test",
									authorization_endpoint:
										"https://identity.example.test/authorize",
									token_endpoint: "https://identity.example.test/token",
									jwks_uri: "https://identity.example.test/keys",
								}),
							)
						: new Response(
								JSON.stringify({
									keys:
										jwksCalls++ === 0
											? [{ ...jwk, kid: "test-key", alg: "RS256" }]
											: [
													{
														...rotatedJwk,
														kid: "rotated-key",
														alg: "RS256",
													},
												],
								}),
							);
				}) as typeof fetch,
			},
		});
		const spoofed = await app.inject({
			method: "GET",
			url: "/v1/workers",
			headers: { "x-hitchquill-sub": "spoofed" },
		});
		expect(spoofed.statusCode).toBe(401);
		const encoded = (value: unknown) =>
			Buffer.from(JSON.stringify(value)).toString("base64url");
		const header = encoded({ alg: "RS256", kid: "test-key" });
		const payload = encoded({
			iss: "https://identity.example.test",
			aud: "hitchquill-control-plane",
			exp: Math.floor(Date.now() / 1_000) + 300,
			sub: "operator-1",
			tid: "tenant-1",
			roles: ["HitchQuill.Operator"],
		});
		const signature = sign(
			"RSA-SHA256",
			Buffer.from(`${header}.${payload}`),
			keys.privateKey,
		).toString("base64url");
		const authorized = await app.inject({
			method: "GET",
			url: "/v1/workers",
			headers: {
				authorization: `Bearer ${header}.${payload}.${signature}`,
			},
		});
		expect(authorized.statusCode, authorized.body).toBe(200);
		const queueDenied = await app.inject({
			method: "GET",
			url: "/v1/budget-bumps",
			headers: {
				authorization: `Bearer ${header}.${payload}.${signature}`,
			},
		});
		expect(queueDenied.statusCode).toBe(403);
		expect(queueDenied.json()).toEqual({ error: "admin role required" });
		const scimDenied = await app.inject({
			method: "GET",
			url: "/scim/v2/Users",
			headers: {
				authorization: `Bearer ${header}.${payload}.${signature}`,
			},
		});
		expect(scimDenied.statusCode).toBe(403);
		expect(scimDenied.json()).toMatchObject({
			status: "403",
			detail: "admin role required",
		});
		const rotatedHeader = encoded({ alg: "RS256", kid: "rotated-key" });
		const rotatedSignature = sign(
			"RSA-SHA256",
			Buffer.from(`${rotatedHeader}.${payload}`),
			rotatedKeys.privateKey,
		).toString("base64url");
		const afterRotation = await app.inject({
			method: "GET",
			url: "/v1/workers",
			headers: {
				authorization: `Bearer ${rotatedHeader}.${payload}.${rotatedSignature}`,
			},
		});
		expect(afterRotation.statusCode).toBe(200);
		expect(jwksCalls).toBe(2);
		for (const invalidClaims of [
			{ aud: "wrong-audience", tid: "tenant-1" },
			{ aud: "hitchquill-control-plane", tid: "wrong-tenant" },
		]) {
			const invalidPayload = encoded({
				iss: "https://identity.example.test",
				exp: Math.floor(Date.now() / 1_000) + 300,
				sub: "operator-1",
				roles: ["HitchQuill.Operator"],
				...invalidClaims,
			});
			const invalidSignature = sign(
				"RSA-SHA256",
				Buffer.from(`${rotatedHeader}.${invalidPayload}`),
				rotatedKeys.privateKey,
			).toString("base64url");
			const invalid = await app.inject({
				method: "GET",
				url: "/v1/workers",
				headers: {
					authorization: `Bearer ${rotatedHeader}.${invalidPayload}.${invalidSignature}`,
				},
			});
			expect(invalid.statusCode).toBe(401);
		}
	});
});
