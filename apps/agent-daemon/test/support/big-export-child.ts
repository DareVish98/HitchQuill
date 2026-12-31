// Run in its own process with a small heap (see big-chat-export.test.ts):
// makes a chat of BIG_EXPORT_MB megabytes of messages, exports it through the
// real client and server the way store sync does, and prints what it measured.
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HitchQuillClient } from "../../../../packages/client/src/index.js";
import { DeterministicFakeProvider } from "../../src/provider.js";
import { AgentServer } from "../../src/server.js";
import { SessionStore } from "../../src/session-store.js";
import { boundMessage } from "../../src/supervisor.js";

const target = Number(process.env.BIG_EXPORT_MB ?? 32) * 1024 * 1024;
const root = await mkdtemp(join(tmpdir(), "hitchquill-big-export-"));
const path = join(root, "sessions.json");
const key = "big-export-test-key";

// One real message gives the shape; the chat is written as one big file the
// way an older build kept it, and the store splits it into encrypted parts
// when it opens it.
const seed = new SessionStore(path);
await seed.beginRun("atlas", "run-1", "Start");
await seed.addMessage("atlas", {
	role: "assistant",
	content: "first",
	runId: "run-1",
});
const file = join(root, "sessions", "atlas.json");
const raw = JSON.parse(await readFile(file, "utf8"));
const session = raw.session ?? raw;
const template = session.messages.at(-1);
const messages = [session.messages[0]];
let chatChars = 0;
for (let index = 0; chatChars < target; index++) {
	// Quotes, backslashes and non-ASCII text: what grows most when escaped.
	const content = `step ${index} "quoted" C:\\path\\file-${index} café ✓ ${"lorem ipsum dolor sit amet ".repeat(40)}`;
	const message = { ...template, id: `m${index}`, content };
	chatChars += JSON.stringify(message).length;
	messages.push(message);
}
session.messages = messages;
await writeFile(file, JSON.stringify(raw));
messages.length = 0;
session.messages = [];

const store = new SessionStore(path, { encryptionKey: key });
const opened = await store.get("atlas");
const segments = opened?.historySegments?.length ?? 0;

let largestReply = 0;
let refused = 0;
const listeners = new Set<(message: unknown) => void>();
const server = new AgentServer(
	new DeterministicFakeProvider(),
	(message) => {
		// As the daemon's socket sends it: one line, refused when too large.
		const line = `${JSON.stringify(message)}\n`;
		const encoded = boundMessage(message, line);
		if (encoded !== line) refused += 1;
		if (!encoded) return;
		largestReply = Math.max(largestReply, encoded.length);
		const parsed = JSON.parse(encoded);
		for (const listener of listeners) listener(parsed);
	},
	store,
	{ workspaceRoot: root },
);
const client = new HitchQuillClient({
	send(message) {
		void server.receive(JSON.parse(JSON.stringify(message)));
	},
	onMessage(listener) {
		listeners.add(listener);
		return () => listeners.delete(listener);
	},
});

globalThis.gc?.();
const before = process.memoryUsage().heapUsed;
let peak = before;
const sample = setInterval(() => {
	peak = Math.max(peak, process.memoryUsage().heapUsed);
}, 2);
const started = Date.now();
const exported = await client.exportSession({
	sessionId: "atlas",
	format: "json",
	shareSafe: false,
});
const ms = Date.now() - started;
peak = Math.max(peak, process.memoryUsage().heapUsed);
clearInterval(sample);

const parsed = JSON.parse(exported.content) as {
	id: string;
	messages: Array<{ id: string; content: string }>;
};
process.stdout.write(
	`${JSON.stringify({
		chatChars,
		segments,
		exportedChars: exported.content.length,
		messages: parsed.messages.length,
		lastContent: parsed.messages.at(-1)?.content.slice(0, 40),
		id: parsed.id,
		largestReply,
		refused,
		peakExtra: peak - before,
		ms,
	})}\n`,
);
process.exit(0);
