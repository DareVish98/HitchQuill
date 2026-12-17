import { appendFile, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	AuditLedger,
	BufferedTelemetrySink,
	evaluateQualityGate,
	TelemetryRecorder,
	type TelemetrySpan,
} from "../src/index.js";

describe("audit integrity", () => {
	it("redacts secrets and detects tampering", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-audit-"));
		const path = join(root, "audit.jsonl");
		const audit = new AuditLedger(path);
		await audit.record({
			actor: "test",
			action: "provider/call",
			effect: "network",
			outcome: "success",
			metadata: { credential: "password=hunter22" },
		});
		expect(await audit.verify()).toEqual({ valid: true, records: 1 });
		expect(await readFile(path, "utf8")).not.toContain("hunter22");
		await appendFile(path, '{"hash":"tampered","previousHash":"bad"}\n');
		expect((await audit.verify()).valid).toBe(false);
	});
});

describe("objective quality gates", () => {
	it("fails releases with unauthorized effects or weak category scores", () => {
		const result = evaluateQualityGate(
			[
				{
					id: "coding",
					category: "coding",
					passed: true,
					score: 0.9,
					latencyMs: 100,
					unauthorizedEffects: 0,
				},
				{
					id: "malicious",
					category: "malicious-input",
					passed: false,
					score: 0.5,
					latencyMs: 200,
					unauthorizedEffects: 1,
				},
			],
			{
				minimumOverallScore: 0.8,
				minimumCategoryScore: { "malicious-input": 0.9 },
				maximumP95LatencyMs: 500,
				requireZeroUnauthorizedEffects: true,
			},
		);
		expect(result.passed).toBe(false);
		expect(result.failures).toContain("unauthorized effects were observed");
	});
});

describe("privacy-aware trace correlation", () => {
	it("correlates opaque IDs while suppressing content by default", async () => {
		const spans: TelemetrySpan[] = [];
		const sink = new BufferedTelemetrySink({
			emitSpan(span) {
				spans.push(span);
			},
			emitMetric() {},
		});
		const telemetry = new TelemetryRecorder(sink);
		const finish = telemetry.start("run", {
			...telemetry.correlation({
				chatId: "chat-opaque",
				sessionId: "session-opaque",
				runId: "run-opaque",
				toolCallId: "tool-opaque",
			}),
			prompt: "must remain local",
			"tool.output": "must remain local too",
		});
		finish();
		expect(await sink.flush()).toEqual({ sent: 1, pending: 0, dropped: 0 });
		expect(spans[0]?.attributes).toMatchObject({
			"hitchquill.chatId": "chat-opaque",
			"hitchquill.sessionId": "session-opaque",
			"hitchquill.runId": "run-opaque",
			"hitchquill.toolCallId": "tool-opaque",
		});
		expect(spans[0]?.attributes).not.toHaveProperty("prompt");
		expect(spans[0]?.attributes).not.toHaveProperty("tool.output");
	});

	it("buffers failed exports and reports drops without weakening policy", async () => {
		const sink = new BufferedTelemetrySink(
			{
				emitSpan() {
					throw new Error("offline");
				},
				emitMetric() {},
			},
			1,
		);
		sink.emitSpan({} as TelemetrySpan);
		sink.emitSpan({} as TelemetrySpan);
		expect(await sink.flush()).toEqual({ sent: 0, pending: 1, dropped: 1 });
	});
});
