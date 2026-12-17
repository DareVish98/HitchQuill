import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as pricing from "@hitchquill/core/pricing";
import type { FastifyInstance } from "fastify";
import { afterAll, describe, expect, it } from "vitest";
import { DeterministicFakeProvider } from "../../agent-daemon/src/provider.js";
import {
	loadedBudgetPrices,
	resetBudgetPrices,
} from "../../agent-daemon/src/run-budget.js";
import { AgentServer } from "../../agent-daemon/src/server.js";
import { SessionStore } from "../../agent-daemon/src/session-store.js";
import { UsageReconciler } from "../../agent-daemon/src/usage-reconciler.js";
import { eventsOfRun } from "../../agent-daemon/src/usage-reporter.js";
import { createApp } from "./app.js";

// A dummy chat with several calls, run through the real daemon, reported to a
// real control plane on PostgreSQL, and read back in every place a person or an
// admin looks: the chat panel, the Library's month and chat rows, the usage
// page's range totals, the person's page on the website, and the admin pages.
// All of them must show the dollars worked out by hand below.

const databaseUrl = process.env.HITCHQUILL_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

const issuer = "https://identity.example.test";
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = keys.publicKey.export({ format: "jwk" });
const encoded = (value: unknown) =>
	Buffer.from(JSON.stringify(value)).toString("base64url");
const tenant = `tenant-all-${randomUUID().slice(0, 8)}`;

function token(claims: Record<string, unknown>): string {
	const header = encoded({ alg: "RS256", kid: "test-key" });
	const payload = encoded({
		iss: issuer,
		aud: "hitchquill-control-plane",
		exp: Math.floor(Date.now() / 1_000) + 3_600,
		tid: tenant,
		...claims,
	});
	const signature = sign(
		"RSA-SHA256",
		Buffer.from(`${header}.${payload}`),
		keys.privateKey,
	).toString("base64url");
	return `${header}.${payload}.${signature}`;
}

// ---- The rate card (what the app prices from) ------------------------------
// US dollars per million tokens: [input, cache read, cache write, output].
const CARD = {
	"opus short": [5, 0.5, 6.25, 25],
	"opus long": [10, 1, 12.5, 37.5],
	"opus priority": [10, 1, 12.5, 50],
	luna: [0.2, 0.02, 0.25, 1.2],
} as const;
const row = (
	modelPattern: string,
	serviceTier: string,
	contextLength: string,
	[input, read, write, output]: readonly number[],
) => ({
	modelPattern,
	serviceTier,
	contextLength,
	inputPerMillion: input as number,
	cachedInputPerMillion: read as number,
	cacheWritePerMillion: write as number,
	outputPerMillion: output as number,
	priority: 1,
	source: "main.billing.cost_history",
});
const TABLE = [
	row("claude-opus-5", "standard", "short", CARD["opus short"]),
	row("claude-opus-5", "standard", "long", CARD["opus long"]),
	row("claude-opus-5", "priority", "short", CARD["opus priority"]),
	row("gpt-6-luna", "standard", "short", CARD.luna),
];

// ---- The chat: eight calls over two prompts ---------------------------------
type Call = {
	model: string;
	inputTokens: number;
	outputTokens: number;
	cachedInputTokens?: number;
	cacheWriteTokens?: number;
	cacheWrite1hTokens?: number;
	serviceTier?: string;
	callId: string;
	// Which rate card row prices it, for the by-hand figure.
	rate: readonly number[];
};
const OPUS = "claude-opus-5-5";
const LUNA = "gpt-6-luna";
const FIRST: Call[] = [
	{
		model: OPUS,
		inputTokens: 40_000,
		outputTokens: 1_200,
		cacheWriteTokens: 38_000,
		cacheWrite1hTokens: 8_000,
		callId: "c1",
		rate: CARD["opus short"],
	},
	{
		model: OPUS,
		inputTokens: 42_000,
		outputTokens: 800,
		cachedInputTokens: 38_000,
		cacheWriteTokens: 3_500,
		callId: "c2",
		rate: CARD["opus short"],
	},
	{
		model: OPUS,
		inputTokens: 300_000,
		outputTokens: 4_000,
		cachedInputTokens: 250_000,
		callId: "c3",
		rate: CARD["opus long"],
	},
	{
		model: OPUS,
		inputTokens: 12_000,
		outputTokens: 600,
		serviceTier: "priority",
		callId: "c4",
		rate: CARD["opus priority"],
	},
	{
		model: LUNA,
		inputTokens: 9_000,
		outputTokens: 400,
		cachedInputTokens: 6_000,
		callId: "c5",
		rate: CARD.luna,
	},
	{
		model: OPUS,
		inputTokens: 1,
		outputTokens: 0,
		callId: "c6",
		rate: CARD["opus short"],
	},
];
const SECOND: Call[] = [
	{
		model: OPUS,
		inputTokens: 50_000,
		outputTokens: 2_000,
		cachedInputTokens: 45_000,
		cacheWriteTokens: 4_000,
		callId: "c7",
		rate: CARD["opus short"],
	},
	{
		model: LUNA,
		inputTokens: 3_000,
		outputTokens: 100,
		callId: "c8",
		rate: CARD.luna,
	},
];

/** What one call costs, in millionths of a dollar, worked out by hand: cache
 * reads and writes at their own rates and not also as input, a 1-hour write at
 * 1.6x the 5-minute write rate, and the total rounded up to a whole micro. */
function byHand(call: Call): bigint {
	const [input, read, write, output] = call.rate.map((r) =>
		BigInt(Math.round(r * 1e6)),
	);
	const reads = BigInt(call.cachedInputTokens ?? 0);
	const writes = BigInt(call.cacheWriteTokens ?? 0);
	const long = BigInt(call.cacheWrite1hTokens ?? 0);
	const plain = BigInt(call.inputTokens) - reads - writes;
	const tenths =
		10n *
			(plain * input! +
				BigInt(call.outputTokens) * output! +
				reads * read! +
				writes * write!) +
		6n * long * write!;
	return (tenths + 9_999_999n) / 10_000_000n;
}
const total = (calls: Call[]) =>
	calls.reduce((sum, call) => sum + byHand(call), 0n);
const EXPECTED_FIRST = total(FIRST);
const EXPECTED = total([...FIRST, ...SECOND]);

const usageOf = (calls: Call[]) => ({
	inputTokens: calls.reduce((n, c) => n + c.inputTokens, 0),
	outputTokens: calls.reduce((n, c) => n + c.outputTokens, 0),
	cachedInputTokens: calls.reduce((n, c) => n + (c.cachedInputTokens ?? 0), 0),
	cacheWriteTokens: calls.reduce((n, c) => n + (c.cacheWriteTokens ?? 0), 0),
	modelCalls: calls.length,
	model: OPUS,
	calls: calls.map(({ rate: _rate, ...call }) => call),
});

// ---- The Library (the extension's usage.ts, loaded the way its tests do) ----
const here = createRequire(import.meta.url);
const { transformSync } = here("esbuild") as typeof import("esbuild");
function loadLibrary() {
	const source = transformSync(
		readFileSync(
			new URL("../../hitchquill-code/extension/src/usage.ts", import.meta.url),
			"utf8",
		),
		{ loader: "ts", format: "cjs", target: "node20" },
	).code;
	const module = { exports: {} as Record<string, any> };
	new Function("require", "module", "exports", source)(
		(name: string) =>
			name === "@hitchquill/core/pricing"
				? pricing
				: name === "vscode"
					? {
							EventEmitter: class {
								event = () => {};
								fire() {}
							},
							Uri: { file: (path: string) => ({ fsPath: path }) },
							workspace: {
								getConfiguration: () => ({ get: () => "0123456789abcdef" }),
							},
						}
					: name === "./databricksSignInError"
						? { DATABRICKS_SIGN_IN_ERROR: /x/ }
						: here(name),
		module,
		module.exports,
	);
	return module.exports;
}

let app: FastifyInstance | undefined;
const cleanup: string[] = [];
afterAll(async () => {
	await app?.close();
	for (const dir of cleanup) await rm(dir, { recursive: true, force: true });
});

suite("one dummy chat, priced the same everywhere", () => {
	it("shows the same dollars in the chat panel, the Library, the person's page and the admin pages", async () => {
		app = createApp({
			databaseUrl,
			authOptions: {
				issuer,
				audience: "hitchquill-control-plane",
				tenantId: tenant,
				clientId: "client-1",
				redirectUri: "https://hitchquill.example.test/auth/callback",
				cookieKey: Buffer.alloc(32, 7).toString("base64"),
				adminUsers: ["admin@example.test"],
				fetch: (async (input) =>
					String(input).endsWith("openid-configuration")
						? new Response(
								JSON.stringify({
									issuer,
									authorization_endpoint: `${issuer}/authorize`,
									token_endpoint: `${issuer}/token`,
									jwks_uri: `${issuer}/keys`,
								}),
							)
						: new Response(
								JSON.stringify({
									keys: [{ ...jwk, kid: "test-key", alg: "RS256" }],
								}),
							)) as typeof fetch,
			},
		});
		const server = app;
		await server.ready();
		const person = {
			authorization: `Bearer ${token({ oid: "pat-1", preferred_username: "pat@example.test" })}`,
		};
		const admin = {
			authorization: `Bearer ${token({ oid: "admin-1", preferred_username: "admin@example.test" })}`,
		};

		// The server's own copy of the rates has drifted: it knows only the
		// ordinary opus row, at the wrong price. The app's rate card must win.
		const imported = await server.inject({
			method: "PUT",
			url: "/v1/admin/prices",
			headers: admin,
			payload: {
				mode: "replace",
				prices: [
					{
						providerId: "provider",
						modelId: "claude-opus-5-5",
						inputPerMillion: 5.4,
						outputPerMillion: 25,
						cacheReadPerMillion: 0.5,
						cacheWritePerMillion: 6.25,
					},
				],
			},
		});
		expect([200, 201, 202]).toContain(imported.statusCode);

		// ---- The real daemon, reporting to the real control plane --------------
		resetBudgetPrices(TABLE);
		const root = await mkdtemp(join(tmpdir(), "hitchquill-everywhere-"));
		cleanup.push(root);
		const messages: Array<Record<string, any>> = [];
		const store = new SessionStore(join(root, "sessions.json"));
		let reports = 0;
		const viaApp = (async (input: unknown, init?: RequestInit) => {
			const url = new URL(String(input));
			const response = await server.inject({
				method: (init?.method ?? "GET") as "GET" | "POST",
				url: `${url.pathname}${url.search}`,
				headers: Object.fromEntries(new Headers(init?.headers).entries()),
				...(init?.body ? { payload: String(init.body) } : {}),
			});
			if (url.pathname === "/v1/usage/events") reports++;
			return new Response(response.body, {
				status: response.statusCode,
				headers: { "content-type": "application/json" },
			});
		}) as typeof fetch;
		let script: Call[] = FIRST;
		const provider = new DeterministicFakeProvider({
			get events() {
				return [
					{ type: "model_usage", usage: usageOf(script.slice(0, 3)) },
					{ type: "text", text: "working" },
					{ type: "done", usage: usageOf(script) },
				];
			},
		} as never);
		const daemon = new AgentServer(
			provider,
			(message) => messages.push(message as Record<string, any>),
			store,
			{
				workspaceRoot: root,
				fetch: viaApp,
				artifacts: {
					serverUrl: "https://hitchquill.example.test",
					token: person.authorization.slice("Bearer ".length),
					usageReporting: true,
				},
			},
		);
		const events = () =>
			messages
				.filter((message) => message.method === "session/update")
				.map((message) => message.params.event as Record<string, any>);
		const prompt = async (id: number, runId: string) => {
			await daemon.receive({
				jsonrpc: "2.0",
				id,
				method: "session/prompt",
				params: { sessionId: "chat-1", runId, prompt: "work", model: OPUS },
			});
			const until = Date.now() + 15_000;
			while (
				events().filter((e) => e.type === "done").length < id &&
				Date.now() < until
			)
				await new Promise((resolve) => setTimeout(resolve, 20));
		};
		await prompt(1, "run-1");
		script = SECOND;
		await prompt(2, "run-2");
		// Let the reports reach the server.
		const waitUntil = Date.now() + 15_000;
		while (reports < 8 && Date.now() < waitUntil)
			await new Promise((resolve) => setTimeout(resolve, 50));
		await new Promise((resolve) => setTimeout(resolve, 300));

		const session = await store.get("chat-1");
		expect(session?.runs).toHaveLength(2);
		const money = (micros: bigint | number) => Number(micros);

		// ---- 1. The chat panel ---------------------------------------------------
		await daemon.receive({
			jsonrpc: "2.0",
			id: 90,
			method: "context/limits/get",
			params: { sessionId: "chat-1" },
		});
		const limits = messages.find((message) => message.id === 90) as {
			result: { chatCost: { spentUsd: number; approximate: boolean } };
		};
		const panelMicros = Math.round(limits.result.chatCost.spentUsd * 1e6);
		expect(panelMicros).toBe(money(EXPECTED));
		expect(limits.result.chatCost.approximate).toBe(false);

		// ---- 2. The Library: month row, chat row, the usage page's range ---------
		const library = loadLibrary();
		const libraryRoot = await mkdtemp(join(tmpdir(), "hitchquill-library-"));
		cleanup.push(libraryRoot);
		const tree = new library.UsageTree(
			{
				listSessions: async () => (session ? [session] : []),
				getModelPrices: async () => ({
					prices: TABLE,
					source: "test",
					asOf: new Date().toISOString(),
				}),
			},
			libraryRoot,
		);
		await tree.refresh();
		const auditDir = join(libraryRoot, "usage-audit", "v1");
		const records = await Promise.all(
			(await readdir(auditDir)).map(async (file) =>
				JSON.parse(await readFile(join(auditDir, file), "utf8")),
			),
		);
		expect(records).toHaveLength(2);
		const libraryMicros = Math.round(library.costSummary(records).amount * 1e6);
		expect(libraryMicros).toBe(money(EXPECTED));
		// Each run, and each call inside it, at the figure worked out by hand.
		for (const [runId, calls] of [
			["run-1", FIRST],
			["run-2", SECOND],
		] as const) {
			const record = records.find((r: { runId: string }) => r.runId === runId);
			expect(Math.round(library.bestAvailableCost(record).amount * 1e6)).toBe(
				money(total([...calls])),
			);
			for (const call of calls) {
				const saved = record.callEstimates.find(
					(c: { callId: string }) => c.callId === call.callId,
				);
				expect(Math.round(saved.estimatedCostUsd * 1e6), call.callId).toBe(
					money(byHand(call)),
				);
			}
		}
		const facts = records.map((record: unknown) =>
			library.usageRunFact(record, TABLE),
		);
		const range = library.summarizeUsageRange(facts, "7d", new Date());
		expect(Math.round(range.totals.costUsd * 1e6)).toBe(money(EXPECTED));
		const chatRows = library.rankChats(facts, 10);
		expect(chatRows).toHaveLength(1);
		expect(Math.round(chatRows[0].costUsd * 1e6)).toBe(money(EXPECTED));
		// What the Library prints for the month and the chat is that same figure.
		const month = tree
			.getChildren()
			.find(
				(node: { id: string }) =>
					node.id === `month:${library.monthKey(new Date().toISOString())}`,
			);
		const shown = (text: string) =>
			Number(/\$([0-9.,]+)/.exec(text)?.[1]?.replace(/,/g, ""));
		expect(shown(month.description)).toBeCloseTo(Number(EXPECTED) / 1e6, 2);
		expect(month.description).not.toMatch(/unpriced|list rates/);

		// ---- 3. The person's page, and 4. the admin pages ------------------------
		const mine = await server.inject({
			method: "GET",
			url: "/v1/usage/dashboard",
			headers: person,
		});
		expect(mine.json().totals.cost_micros).toBe(EXPECTED.toString());
		expect(mine.json().totals.unpriced_requests).toBe("0");
		const overview = (
			await server.inject({
				method: "GET",
				url: "/v1/admin/usage/overview",
				headers: admin,
			})
		).json();
		expect(overview.totals.costMicros).toBe(EXPECTED.toString());
		expect(overview.totals.requests).toBe(8);
		expect(overview.totals.unpricedRequests).toBe(0);
		expect(
			overview.daily.reduce(
				(n: number, day: { costMicros: string }) => n + Number(day.costMicros),
				0,
			),
		).toBe(money(EXPECTED));
		const users = (
			await server.inject({
				method: "GET",
				url: "/v1/admin/usage/users",
				headers: admin,
			})
		).json().users;
		expect(users).toHaveLength(1);
		expect(users[0].costMicros).toBe(EXPECTED.toString());
		const models = (
			await server.inject({
				method: "GET",
				url: "/v1/admin/usage/models",
				headers: admin,
			})
		).json().models as Array<{ costMicros: string }>;
		expect(models.reduce((n, model) => n + BigInt(model.costMicros), 0n)).toBe(
			EXPECTED,
		);
		const detail = (
			await server.inject({
				method: "GET",
				url: "/v1/admin/usage/users/pat-1",
				headers: admin,
			})
		).json();
		expect(
			detail.daily.reduce(
				(n: bigint, day: { costMicros: string }) => n + BigInt(day.costMicros),
				0n,
			),
		).toBe(EXPECTED);
		const csv = (
			await server.inject({
				method: "GET",
				url: "/v1/admin/usage/users.csv",
				headers: admin,
			})
		).body.split("\n")[1] as string;
		expect(csv).toContain(`"${(Number(EXPECTED) / 1e6).toFixed(4)}"`);
		// Call by call: the person's activity feed and the admin's carry each call's own figure.
		for (const url of ["/v1/usage/activity", "/v1/admin/usage/activity"]) {
			const rows = (
				await server.inject({
					method: "GET",
					url,
					headers: url.includes("admin") ? admin : person,
				})
			).json().activity as Array<{
				inputTokens: number;
				outputTokens: number;
				costMicros: string;
			}>;
			expect(rows).toHaveLength(8);
			for (const call of [...FIRST, ...SECOND]) {
				const row = rows.find(
					(r) =>
						r.inputTokens === call.inputTokens &&
						r.outputTokens === call.outputTokens,
				);
				expect(row?.costMicros, `${url} ${call.callId}`).toBe(
					byHand(call).toString(),
				);
			}
		}

		// ---- The server's own (drifted) rate rows are shown as drift, not used ----
		expect(overview.totals.costCheck.comparedCalls).toBe(8);
		expect(overview.totals.costCheck.differingCalls).toBeGreaterThan(0);

		// ---- Reconciling again changes nothing -------------------------------------
		const reconciler = new UsageReconciler(
			{
				signedIn: () => true,
				post: async (path, body) =>
					(
						await server.inject({
							method: "POST",
							url: path,
							headers: person,
							payload: body as object,
						})
					).json(),
			},
			{ paceMs: 0 },
		);
		const replay = (session?.runs ?? []).flatMap((run) =>
			eventsOfRun(
				{
					runId: run.id,
					sessionId: "chat-1",
					providerId: "provider",
					model: OPUS,
					autoRouted: false,
					escalated: false,
					occurredAt: run.completedAt ?? run.startedAt,
					usage: run.usage as never,
				},
				loadedBudgetPrices,
			),
		);
		await reconciler.run(replay, { recent: true });
		const again = (
			await server.inject({
				method: "GET",
				url: "/v1/admin/usage/overview",
				headers: admin,
			})
		).json();
		expect(again.totals.costMicros).toBe(EXPECTED.toString());
		expect(again.totals.requests).toBe(8);
	}, 120_000);
});
