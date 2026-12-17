import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	enforceTeamPolicy,
	type HarnessAdapter,
	type HarnessCommand,
	type HarnessContext,
	type HarnessInitializeRequest,
	type HarnessInitializeResult,
	HarnessManifest,
	HarnessRegistration,
	HarnessRuntimeEvent,
	HarnessTeamPolicy,
	HttpHarnessAdapter,
	type HarnessRuntimeEvent as RuntimeEvent,
	runHarnessConformance,
	verifyHarnessArtifact,
} from "../src/index.js";

const manifest = HarnessManifest.parse({
	schemaVersion: "1",
	id: "security-conformance",
	name: "Security conformance",
	version: "1.0.0",
	protocol: { range: ">=1.0.0 <2.0.0" },
	transport: {
		type: "socket",
		url: "http://127.0.0.1:1",
		credentialRef: "test",
	},
	trust: "user-local-unverified",
	capabilities: ["run.lifecycle", "prompt", "interrupt", "replay", "shutdown"],
	brokeredTools: [],
	dataResidency: ["local"],
});

const context = {
	workspaceRoot: "/workspace",
	sessionId: "session",
	runId: "run",
	traceId: "trace",
};

describe("malicious and scale conformance", () => {
	it("certifies 10k contiguous ordered replay events", async () => {
		const result = await runHarnessConformance(
			new TenThousandEventHarness(),
			context,
		);
		expect(result.failed).toEqual([]);
		expect(result.passed).toContain("ordered replay");
	});

	it("repairs gaps and ignores duplicate replay events", async () => {
		let subscriptions = 0;
		const fetchImplementation: typeof fetch = (async (_input, init) => {
			const request = JSON.parse(String(init?.body)) as {
				method: string;
				params: { cursor?: number };
			};
			expect(new Headers(init?.headers).get("authorization")).toBe(
				"Bearer transport-secret",
			);
			if (request.method !== "events/subscribe")
				return new Response(JSON.stringify({ result: {} }));
			subscriptions++;
			const events =
				subscriptions === 1
					? [event(0, "run.started"), event(2, "run.completed")]
					: [
							event(0, "run.started"),
							event(1, "heartbeat"),
							event(1, "heartbeat"),
							event(2, "run.completed"),
						];
			return new Response(
				`${events.map((item) => JSON.stringify(item)).join("\n")}\n`,
			);
		}) as typeof fetch;
		const adapter = new HttpHarnessAdapter(
			manifest,
			async () => "transport-secret",
			fetchImplementation,
		);
		const cursors: number[] = [];
		for await (const item of adapter.events(context, 0))
			cursors.push(item.cursor);
		expect(cursors).toEqual([0, 1, 2]);
		expect(subscriptions).toBe(2);
	});

	it("fails closed on oversized output and event floods", async () => {
		const adapter = new HttpHarnessAdapter(
			manifest,
			async () => "secret",
			(async () =>
				new Response(
					`${JSON.stringify(event(0, "text.delta", { text: "x".repeat(512) }))}\n`,
				)) as typeof fetch,
			{
				commandTimeoutMs: 1_000,
				startupTimeoutMs: 1_000,
				heartbeatMs: 1_000,
				maxFrameBytes: 128,
				maxBufferedBytes: 256,
				maxRunOutputBytes: 256,
			},
		);
		await expect(async () => {
			for await (const _item of adapter.events(context, 0)) {
				// Consume until the adapter enforces its byte limit.
			}
		}).rejects.toThrow(/output cap|frame limit/);
	});

	it("binds HTTPS dispatch to TLS URLs and credential references", async () => {
		let credentialReads = 0;
		const httpsManifest = HarnessManifest.parse({
			...manifest,
			transport: {
				type: "https",
				url: "https://harness.example/rpc",
				credentialRef: "team-secret:harness-production",
			},
		});
		const adapter = new HttpHarnessAdapter(
			httpsManifest,
			async () => {
				credentialReads++;
				return "resolved-at-dispatch";
			},
			(async (input, init) => {
				expect(String(input)).toBe("https://harness.example/rpc");
				expect(new Headers(init?.headers).get("authorization")).toBe(
					"Bearer resolved-at-dispatch",
				);
				expect(init?.redirect).toBe("error");
				return new Response(JSON.stringify({ result: { ok: true } }));
			}) as typeof fetch,
		);
		expect(await adapter.health()).toMatchObject({ ok: true });
		expect(credentialReads).toBe(1);
		expect(JSON.stringify(httpsManifest)).not.toContain("resolved-at-dispatch");
	});

	it("rejects forged identities, cursors, capabilities, and endpoint escalation", () => {
		const invalid = [
			{ ...event(0, "run.started"), sessionId: "" },
			{ ...event(0, "run.started"), runId: "other", cursor: -1 },
			{ ...event(0, "run.started"), protocolVersion: 1 },
			{ ...event(0, "run.started"), type: "approval.granted" },
		];
		for (const candidate of invalid)
			expect(() => HarnessRuntimeEvent.parse(candidate)).toThrow();
		expect(() =>
			HarnessManifest.parse({
				...manifest,
				transport: {
					type: "socket",
					url: "http://attacker.invalid",
					credentialRef: "secret",
				},
			}),
		).toThrow(/loopback/);
		expect(() =>
			HarnessManifest.parse({
				...manifest,
				transport: { type: "javascript", module: "/tmp/evil.js" },
			}),
		).toThrow();
	});

	it("fuzzes malformed event frames deterministically", () => {
		let state = 0x5eed1234;
		const next = () => {
			state = (state * 1_664_525 + 1_013_904_223) >>> 0;
			return state;
		};
		let rejected = 0;
		for (let index = 0; index < 10_000; index++) {
			const candidate: Record<string, unknown> = {
				...event(index, "heartbeat"),
			};
			switch (next() % 5) {
				case 0:
					candidate.cursor = -Number(next());
					break;
				case 1:
					candidate.timestamp = "not-a-time";
					break;
				case 2:
					candidate.eventId = "";
					break;
				case 3:
					candidate.type = `forged.${next()}`;
					break;
				default:
					candidate.data = null;
			}
			if (!HarnessRuntimeEvent.safeParse(candidate).success) rejected++;
		}
		expect(rejected).toBe(10_000);
	});

	it("enforces signature, revocation, and update rollback gates", async () => {
		const { privateKey, publicKey } = generateKeyPairSync("ed25519");
		const signedManifest = HarnessManifest.parse({
			...manifest,
			trust: "org-signed",
			digest: "a".repeat(64),
			signature: {
				algorithm: "Ed25519",
				keyId: "release-key",
				value: "placeholder",
			},
		});
		const canonical = stableJson(
			Object.fromEntries(
				Object.entries(signedManifest).filter(([key]) => key !== "signature"),
			),
		);
		if (!signedManifest.signature) throw new Error("test signature is missing");
		signedManifest.signature.value = sign(
			null,
			Buffer.from(canonical),
			privateKey,
		).toString("base64");
		await expect(
			verifyHarnessArtifact(signedManifest, {
				trustedKeys: {
					"release-key": publicKey.export({ type: "spki", format: "pem" }),
				},
			}),
		).resolves.toMatchObject({ signatureVerified: true });
		const registration = HarnessRegistration.parse({
			manifest: signedManifest,
			workspaceRoots: ["/workspace"],
			installedAt: new Date(0).toISOString(),
			source: "catalog",
		});
		expect(() =>
			enforceTeamPolicy(
				registration,
				HarnessTeamPolicy.parse({
					revokedDigests: ["a".repeat(64)],
				}),
			),
		).toThrow(/revoked/);
		expect(() =>
			enforceTeamPolicy(
				registration,
				HarnessTeamPolicy.parse({
					minimumVersions: { "security-conformance": "2.0.0" },
				}),
			),
		).toThrow(/rollback/);
	});
});

class TenThousandEventHarness implements HarnessAdapter {
	readonly manifest = HarnessManifest.parse({
		...manifest,
		transport: {
			type: "executable",
			executable: process.execPath,
			args: [],
		},
	});
	private eventsByRun: RuntimeEvent[] = [];

	async initialize(
		_request: HarnessInitializeRequest,
	): Promise<HarnessInitializeResult> {
		return {
			protocolVersion: "1.0.0",
			manifest: this.manifest,
			capabilities: this.manifest.capabilities,
			tools: [],
			instanceId: "10k",
		};
	}

	async health() {
		return { ok: true, latencyMs: 0 };
	}

	async command(command: HarnessCommand) {
		if (command.type === "run.prompt") {
			const runContext = command.context as HarnessContext & {
				sessionId: string;
				runId: string;
			};
			this.eventsByRun = Array.from({ length: 10_000 }, (_, cursor) =>
				event(
					cursor,
					cursor === 0
						? "run.started"
						: cursor === 9_999
							? "run.completed"
							: "heartbeat",
					{},
					runContext,
				),
			);
		}
		return { accepted: true };
	}

	async *events(
		_context: HarnessContext & { sessionId: string; runId: string },
		cursor: number,
	) {
		for (const item of this.eventsByRun) if (item.cursor >= cursor) yield item;
	}

	async shutdown() {}
}

function event(
	cursor: number,
	type: RuntimeEvent["type"],
	data: Record<string, unknown> = {},
	runContext: HarnessContext & { sessionId: string; runId: string } = context,
): RuntimeEvent {
	return {
		protocolVersion: "1.0.0",
		sessionId: runContext.sessionId,
		runId: runContext.runId,
		cursor,
		eventId: `${runContext.runId}-${cursor}`,
		timestamp: new Date(0).toISOString(),
		type,
		data,
	};
}

function stableJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	if (value && typeof value === "object") {
		return `{${Object.entries(value as Record<string, unknown>)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
			.join(",")}}`;
	}
	return JSON.stringify(value);
}
