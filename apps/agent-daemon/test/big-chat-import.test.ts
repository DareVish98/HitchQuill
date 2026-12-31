import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HitchQuillClient } from "../../../packages/client/src/index.js";
import { UploadParts } from "../src/export-parts.js";
import { DeterministicFakeProvider } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { boundMessage } from "../src/supervisor.js";

async function daemon(name: string) {
	const root = await mkdtemp(join(tmpdir(), `hitchquill-${name}-`));
	const store = new SessionStore(join(root, "sessions.json"), {
		encryptionKey: `${name}-key`,
	});
	const listeners = new Set<(message: unknown) => void>();
	let largestRequest = 0;
	const server = new AgentServer(
		new DeterministicFakeProvider(),
		(message) => {
			const line = `${JSON.stringify(message)}\n`;
			const encoded = boundMessage(message, line);
			if (!encoded) return;
			const parsed = JSON.parse(encoded);
			for (const listener of listeners) listener(parsed);
		},
		store,
		{ workspaceRoot: root },
	);
	const client = new HitchQuillClient({
		send(message) {
			// As the socket carries it: one line, which the daemon refuses
			// above its message limit.
			const line = JSON.stringify(message);
			largestRequest = Math.max(largestRequest, line.length);
			if (line.length > 32 * 1024 * 1024) throw new Error("message too big");
			void server.receive(JSON.parse(line));
		},
		onMessage(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	});
	return { store, client, largest: () => largestRequest };
}

describe("bringing in a big chat", () => {
	it("syncs and imports a 40 MB chat in parts, all of it", async () => {
		const from = await daemon("big-import-from");
		await from.store.beginRun("atlas", "run-1", "Start");
		const filler = `"quoted" C:\\path café ✓ ${"lorem ipsum dolor ".repeat(6_000)}`;
		let chars = 0;
		for (let index = 0; chars < 40 * 1024 * 1024; index++) {
			const content = `step ${index} ${filler}`;
			chars += content.length;
			await from.store.addMessage("atlas", {
				role: "assistant",
				content,
				runId: "run-1",
			});
		}
		const exported = await from.client.exportSession({
			sessionId: "atlas",
			format: "json",
			shareSafe: false,
		});
		expect(exported.content.length).toBeGreaterThan(40 * 1024 * 1024);
		const count = (JSON.parse(exported.content) as { messages: unknown[] })
			.messages.length;

		const to = await daemon("big-import-to");
		await to.client.syncSession({
			sessionId: "atlas",
			session: exported.content,
			create: true,
		});
		expect(to.largest()).toBeLessThan(12 * 1024 * 1024);
		const synced = await to.store.get("atlas");
		expect(synced?.messages.length ?? 0).toBeGreaterThan(0);
		const back = await to.client.exportSession({
			sessionId: "atlas",
			format: "json",
			shareSafe: false,
		});
		const messages = (
			JSON.parse(back.content) as { messages: Array<{ content: string }> }
		).messages;
		expect(messages).toHaveLength(count);
		expect(messages.at(-1)?.content).toMatch(/^step \d+ "quoted"/);

		const imported = (await to.client.importSession({
			session: exported.content,
		})) as { id?: string; sessionId?: string };
		expect(imported).toBeTruthy();
	}, 120_000);

	it("joins the parts in order, refuses an unknown or too-big upload", () => {
		let now = 0;
		const uploads = new UploadParts(2, 10, 1_000, () => now);
		const { uploadId } = uploads.add(undefined, "abc");
		expect(uploads.add(uploadId, "def").size).toBe(6);
		expect(uploads.take(uploadId)).toBe("abcdef");
		expect(() => uploads.take(uploadId)).toThrow(/no longer kept/);
		expect(() => uploads.add("nope", "x")).toThrow(/no longer kept/);
		const big = uploads.add(undefined, "123456").uploadId;
		expect(() => uploads.add(big, "78901")).toThrow(/too big/);
		const idle = uploads.add(undefined, "x").uploadId;
		now = 5_000;
		expect(() => uploads.take(idle)).toThrow(/no longer kept/);
	});
});

describe("a chat too long to copy whole", () => {
	it("is copied within its budget, its longest messages cut and saying so", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-budget-"));
		const store = new SessionStore(join(root, "sessions.json"), {
			encryptionKey: "budget-key",
		});
		await store.beginRun("atlas", "run-1", "Start");
		for (let index = 0; index < 20; index++)
			await store.addMessage("atlas", {
				role: "assistant",
				content: `short ${index}`,
				runId: "run-1",
			});
		for (let index = 0; index < 6; index++)
			await store.addMessage("atlas", {
				role: "tool",
				content: `output ${index} ${"x".repeat(400_000)}`,
				runId: "run-1",
			});
		const whole = (await store.exportPieces("atlas", "json", false)).join("");
		expect(whole.length).toBeGreaterThan(2_000_000);
		const cut = (
			await store.exportPieces("atlas", "json", false, 500_000)
		).join("");
		expect(cut.length).toBeLessThanOrEqual(500_000);
		const messages = (
			JSON.parse(cut) as { messages: Array<{ content: string }> }
		).messages;
		expect(messages).toHaveLength(27);
		expect(messages.filter((m) => m.content.startsWith("short "))).toHaveLength(
			20,
		);
		expect(messages.at(-1)?.content).toMatch(
			/^output 5 x+\n\n\[[\d,]+ more characters were left out of this copy/,
		);
		// The cut copy, used elsewhere and sent back, never cuts the chat
		// here: only what was said there is added.
		const back = JSON.parse(cut) as {
			messages: Array<Record<string, unknown>>;
		};
		back.messages.push({
			...back.messages[1],
			id: "said-elsewhere",
			content: "said in the cloud",
		});
		await store.syncSession("atlas", back);
		const after = JSON.parse(
			(await store.exportPieces("atlas", "json", false)).join(""),
		) as { messages: Array<{ id: string; content: string }> };
		expect(after.messages).toHaveLength(28);
		expect(after.messages.at(-1)?.content).toBe("said in the cloud");
		expect(after.messages.at(-2)?.content.length).toBeGreaterThan(400_000);
		expect(
			JSON.stringify(after.messages).includes("more characters were left out"),
		).toBe(false);
		// A chat already within its budget is copied whole.
		const fits = (
			await store.exportPieces("atlas", "json", false, 10_000_000)
		).join("");
		expect(fits.length).toBeGreaterThan(whole.length);
		expect(fits.includes("more characters were left out")).toBe(false);
	});
});
