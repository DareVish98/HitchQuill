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

describe("a chat that can't be copied whole even cut", () => {
	it("is copied as its newest messages, after a note of what was left out", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-window-"));
		const store = new SessionStore(join(root, "sessions.json"), {
			encryptionKey: "window-key",
			historyChunkBytes: 20_000,
			activeSessionTargetBytes: 40_000,
		});
		await store.beginRun("atlas", "run-1", "Start");
		for (let index = 0; index < 400; index++)
			await store.addMessage("atlas", {
				role: "assistant",
				content: `step ${index} ${"y".repeat(900)}`,
				runId: "run-1",
			});
		const copy = (
			await store.exportPieces("atlas", "json", false, 60_000)
		).join("");
		expect(copy.length).toBeLessThanOrEqual(60_000);
		const messages = (
			JSON.parse(copy) as { messages: Array<{ id: string; content: string }> }
		).messages;
		expect(messages[0]?.content).toMatch(
			/^\[[\d,]+ earlier messages were left out of this copy/,
		);
		expect(messages.at(-1)?.content).toMatch(/^step 399 /);
		// Sent back with one new message: the chat here keeps all of its own.
		const back = JSON.parse(copy) as {
			messages: Array<Record<string, unknown>>;
		};
		back.messages.push({ ...back.messages[1], id: "new-one", content: "new" });
		await store.syncSession("atlas", back);
		const after = JSON.parse(
			(await store.exportPieces("atlas", "json", false)).join(""),
		) as { messages: Array<{ id: string; content: string }> };
		expect(after.messages).toHaveLength(402);
		expect(after.messages.some((m) => m.id.startsWith("left-out-"))).toBe(
			false,
		);
		expect(after.messages.at(-1)?.content).toBe("new");
	});

	it("copies what is left of a chat whose stored history is gone", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-gone-"));
		const store = new SessionStore(join(root, "sessions.json"), {
			encryptionKey: "gone-key",
			historyChunkBytes: 2_000,
			activeSessionTargetBytes: 4_000,
		});
		await store.beginRun("atlas", "run-1", "Start");
		for (let index = 0; index < 40; index++)
			await store.addMessage("atlas", {
				role: "assistant",
				content: `step ${index} ${"z".repeat(300)}`,
				runId: "run-1",
			});
		const { rm, readdir } = await import("node:fs/promises");
		const sessions = join(root, "sessions");
		const history = (await readdir(sessions)).find((name) =>
			name.endsWith(".history"),
		);
		expect(history).toBeDefined();
		await rm(join(sessions, history as string), { recursive: true });
		const copy = JSON.parse(
			(
				await new SessionStore(join(root, "sessions.json"), {
					encryptionKey: "gone-key",
				}).exportPieces("atlas", "json", false)
			).join(""),
		) as { messages: Array<{ content: string }> };
		expect(copy.messages.length).toBeGreaterThan(0);
		expect(copy.messages.at(-1)?.content).toMatch(/^step 39 /);
	});
});
