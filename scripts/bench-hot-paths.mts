/**
 * Times the daemon's hot paths on made-up data, so a change can be compared
 * with the code it replaces:
 *
 *   node --import tsx scripts/bench-hot-paths.mts [--root <checkout>] [--only <name>] [--json]
 *
 * `--root` picks the checkout whose sources are measured (default: this one),
 * so one script measures both sides. Nothing outside a temporary folder is
 * written. Each figure is the median of several rounds.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import "./check-node.mjs";

const args = process.argv.slice(2);
const option = (name: string) => {
	const at = args.indexOf(name);
	return at < 0 ? undefined : args[at + 1];
};
const root = resolve(
	option("--root") ?? join(dirname(fileURLToPath(import.meta.url)), ".."),
);
const only = option("--only");
const load = (path: string) => import(pathToFileURL(join(root, path)).href);

const scratch = mkdtempSync(join(tmpdir(), "hitchquill-bench-"));
const results: Array<{ name: string; ms: number; note: string }> = [];

const median = (values: number[]) =>
	[...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;

/** Median time of one call, in milliseconds, after one call to warm up. */
async function time(
	name: string,
	note: string,
	rounds: number,
	operation: () => unknown,
	perRound = 1,
): Promise<void> {
	await operation();
	const samples: number[] = [];
	for (let round = 0; round < rounds; round++) {
		const start = performance.now();
		await operation();
		samples.push((performance.now() - start) / perRound);
	}
	results.push({ name, ms: median(samples), note });
}

const words =
	"the agent reads a file then edits one function and runs its tests again ";
const text = (bytes: number) =>
	words.repeat(Math.ceil(bytes / words.length)).slice(0, bytes);

/** One of the app's modules, bundled as its own build does (its shared
 * `@media` and `@shell` paths mean nothing to Node). */
async function loadApp(path: string) {
	const { build } = await import("esbuild");
	const outfile = join(scratch, `${path.replace(/\W/g, "-")}.mjs`);
	await build({
		entryPoints: [join(root, path)],
		outfile,
		bundle: true,
		platform: "node",
		format: "esm",
		logLevel: "error",
		tsconfig: join(root, "apps/hitchquill-app/tsconfig.json"),
		alias: {
			"@media": join(root, "apps/hitchquill-code/extension/media"),
			"@shell": join(root, "apps/hitchquill-code/extension/src"),
		},
		banner: {
			js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
		},
	});
	return import(pathToFileURL(outfile).href);
}

/** An answer as models write them: paragraphs, a list, some code. */
const answer = (characters: number) => {
	const block = `## What changed\n\n${text(400)}\n\n- **First** \`one\`\n- Second\n\n\`\`\`ts\nconst value = read("file");\nreturn value;\n\`\`\`\n\n`;
	return block
		.repeat(Math.ceil(characters / block.length))
		.slice(0, characters);
};

const suites: Record<string, () => Promise<void>> = {
	async "run-store"() {
		const { RunStore } = await load("packages/core/src/run-store.ts");
		const store = new RunStore(join(scratch, "runs.sqlite"));
		const identity = (runId: string) => ({
			projectId: "project",
			threadId: "thread",
			runId,
			kind: "primary",
		});
		let id = 0;
		const emit = (runId: string, event: unknown, kind = "run.output") => {
			store.append(`command-${id++}`, [
				{ kind, identity: identity(runId), payload: { agentEvent: event } },
			]);
			// The daemon reads the projection back for the event's number.
			return store.get(runId);
		};
		emit("stream", { type: "text", text: "start" }, "run.started");
		await time(
			"stream one text chunk to the run store",
			"append + read back, per chunk",
			9,
			() => {
				for (let n = 0; n < 300; n++)
					emit("stream", { type: "text", text: "a few words" });
			},
			300,
		);
		emit("long", { type: "text", text: "start" }, "run.started");
		for (let n = 0; n < 8_000; n++)
			emit("long", { type: "text", text: "a few words" });
		await time(
			"poll a long run for new events",
			"8,001 events, none new",
			9,
			() => store.readAgentEvents("long", 8_001),
		);
		await time(
			"replay a long run page by page",
			"8,001 events, 200 a page",
			5,
			() => {
				let cursor = 0;
				for (;;) {
					const page = store.readAgentEvents("long", cursor, 200);
					if (!page.events.length) break;
					cursor = page.nextCursor;
				}
				if (cursor !== 8_001) throw new Error(`replayed ${cursor}`);
			},
		);
		store.close();
	},

	async "session-store"() {
		const { SessionStore } = await load(
			"apps/agent-daemon/src/session-store.ts",
		);
		const fill = async (
			store: InstanceType<typeof SessionStore>,
			megabytes: number,
		): Promise<string> => {
			const now = new Date().toISOString();
			const count = Math.round((megabytes * 1024) / 4);
			const imported = await store.importSession({
				messages: Array.from({ length: count }, (_, n) => ({
					id: `message-${n}`,
					role: n % 2 ? "assistant" : "user",
					content: text(4_000),
					createdAt: now,
				})),
			});
			return imported.id;
		};
		const open = (name: string) =>
			new SessionStore(join(scratch, name, "sessions.json"));
		const store = open("large");
		const large = await fill(store, 5);
		const size = (await store.get(large))?.messages.length;
		await time("check a large chat's queue", `${size} messages, 5 MB`, 9, () =>
			store.hasQueuedSteering(large),
		);
		await time("read a large chat", `${size} messages, 5 MB`, 9, () =>
			store.get(large),
		);
		let n = 0;
		await time(
			"save a message to a large chat",
			`${size} messages, 5 MB`,
			9,
			() =>
				store.addMessage(large, { role: "user", content: `message ${n++}` }),
		);
		const many = open("many");
		for (let chat = 0; chat < 40; chat++) await fill(many, 0.25);
		await time("list 40 chats", "256 KB each", 7, () =>
			many.list({ limit: 100 }),
		);
	},

	async workspace() {
		const { ContextService } = await load("packages/core/src/context.ts");
		const { HashingEmbedder, LocalSemanticIndex } = await load(
			"packages/core/src/semantic-index.ts",
		);
		const repository = join(scratch, "repository");
		const source = Array.from(
			{ length: 120 },
			(_, n) =>
				`export function handler${n}(input: string) {\n\treturn input;\n}`,
		).join("\n");
		for (let folder = 0; folder < 100; folder++) {
			const path = join(repository, "src", `area-${folder}`, "parts");
			mkdirSync(path, { recursive: true });
			for (let file = 0; file < 40; file++)
				writeFileSync(join(path, `file-${file}.ts`), source);
		}
		writeFileSync(
			join(repository, ".gitignore"),
			Array.from({ length: 60 }, (_, n) =>
				n % 2 ? `*.generated-${n}` : `output-${n}/`,
			).join("\n"),
		);
		const context = new ContextService(repository);
		await time("walk a repository", "4,000 files, 60 ignore lines", 5, () =>
			context.listFiles(),
		);
		await time("search a repository", "4,000 files, rare word", 3, () =>
			context.search({
				query: "nothingmatches",
				exclusions: [],
				diagnostics: [],
				recentEdits: [],
				limit: 20,
			}),
		);
		const index = new LocalSemanticIndex(new HashingEmbedder());
		for (let file = 0; file < 250; file++)
			await index.indexFile(`src/file-${file}.ts`, source);
		await time("semantic search", `${index.size} chunks`, 7, () =>
			index.search("handler input string", 10),
		);
		const saved = index.serialize();
		results.push({
			name: "semantic index on disk (MB, not ms)",
			ms: saved.length / 1024 / 1024,
			note: `${index.size} chunks`,
		});
		await time("load the semantic index", `${index.size} chunks`, 3, () =>
			LocalSemanticIndex.deserialize(new HashingEmbedder(), saved),
		);
	},

	async usage() {
		process.env.HITCHQUILL_STATE_HOME = join(scratch, "state");
		const folder = join(scratch, "state", "usage-audit", "v1");
		mkdirSync(folder, { recursive: true });
		const model = "claude-sonnet-4-6";
		// The shape of a real store after two months: 2,300 runs, 29 calls each.
		for (let run = 0; run < 2_300; run++) {
			const calls = Array.from({ length: 29 }, () => ({
				inputTokens: 40_000,
				outputTokens: 600,
				cachedInputTokens: 38_000,
				model,
			}));
			const startedAt = new Date(Date.now() - run * 1_800_000).toISOString();
			writeFileSync(
				join(folder, `${run.toString(16).padStart(64, "0")}.json`),
				JSON.stringify(
					{
						version: 1,
						sessionId: `chat-${run % 640}`,
						runId: `run-${run}`,
						title: `Chat ${run % 640}`,
						repository: `/work/project-${run % 9}`,
						prompt: text(300),
						model,
						startedAt,
						completedAt: startedAt,
						status: "completed",
						usage: {
							inputTokens: 29 * 40_000,
							outputTokens: 29 * 600,
							cachedInputTokens: 29 * 38_000,
							modelCalls: 29,
							model,
							calls,
						},
						callEstimates: calls.map((call, index) => ({
							...call,
							requestId: `request-${index}`,
							estimatedCostUsd: 0.03,
							priceSource: "list",
						})),
						estimatedCostUsd: 0.87,
					},
					null,
					2,
				),
			);
		}
		const { usageData } = await loadApp(
			"apps/hitchquill-app/src/host/library-usage.ts",
		);
		const context = {
			folders: async () => [],
			client: async () => {
				throw new Error("no daemon here");
			},
			send: () => undefined,
		};
		let snapshot: unknown;
		await time("open Usage again", "2,300 runs, 66,700 calls", 5, async () => {
			snapshot = await usageData(context, new Date(), true);
		});
		results.push({
			name: "Usage sent to the page (MB, not ms)",
			ms: JSON.stringify(snapshot).length / 1024 / 1024,
			note: "each time it opens",
		});
	},

	async streaming() {
		const reply = answer(30_000);
		const node = () => ({
			dataset: {},
			append() {},
			replaceChildren() {},
			insertAdjacentHTML() {},
			innerHTML: "",
		});
		Object.assign(globalThis, { document: { createElement: node } });
		const { Transcript } = await loadApp(
			"apps/hitchquill-app/page/src/screens/workspace/chat/transcript.js",
		);
		await time(
			"draw a streamed answer in the app",
			"30,000 characters, 1,000 frames, Markdown only",
			3,
			() => {
				const view = {
					stream: { content: node(), element: node(), text: "" },
					scrollToLatest() {},
				};
				for (let at = 0; at < reply.length; at += 30) {
					view.stream.text += reply.slice(at, at + 30);
					Transcript.prototype.flushRender.call(view);
				}
			},
		);
		const { entryRows, StreamedAnswer } = await load(
			"apps/hitchquill-cli/src/tui/view.ts",
		);
		const { palette } = await load("apps/hitchquill-cli/src/tui/text.ts");
		const options = { width: 100, paint: palette(true), expanded: false };
		await time(
			"draw a streamed answer in the CLI",
			"30,000 characters, 7,500 pieces",
			3,
			() => {
				let entry = "assistant: ";
				const streamed = StreamedAnswer && new StreamedAnswer(options);
				for (let at = 0; at < reply.length; at += 4) {
					entry += reply.slice(at, at + 4);
					if (!streamed) entryRows(entry, options, false);
					else if (streamed.continues(entry, options)) streamed.next(entry);
				}
			},
		);
	},
};

try {
	for (const [name, run] of Object.entries(suites))
		if (!only || only === name) await run();
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
if (args.includes("--json")) console.log(JSON.stringify(results));
else
	for (const { name, ms, note } of results)
		console.log(`${ms.toFixed(3).padStart(10)} ms  ${name} (${note})`);
