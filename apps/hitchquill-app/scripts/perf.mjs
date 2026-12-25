// Measures how long each top tab and opening a chat take, in the preview
// (made-up data, scripts/preview/), and prints a table:
//   node scripts/perf.mjs [--latency 40] [--runs 3] [--json out.json]
// "shown" is the time until the screen has drawn with nothing still loading;
// "settled" is the time until no request it started is still waiting.
// Each tab is opened once (first visit) and again after the others (repeat).
import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argument = (name, fallback) => {
	const index = process.argv.indexOf(`--${name}`);
	return index > 0 ? process.argv[index + 1] : fallback;
};
const latency = Number(argument("latency", "40"));
const runs = Number(argument("runs", "3"));
const jsonOut = argument("json", "");

const freePort = () =>
	new Promise((done, fail) => {
		const server = createServer();
		server.once("error", fail);
		server.listen(0, "127.0.0.1", () => {
			const { port } = /** @type {any} */ (server.address());
			server.close(() => done(port));
		});
	});
const delay = (ms) => new Promise((done) => setTimeout(done, ms));

const previewPort = await freePort();
const debugPort = await freePort();
const children = [];
const stop = () => {
	for (const child of children) child.kill();
};
process.on("exit", stop);

const preview = spawn(
	process.execPath,
	[resolve(root, "scripts/preview.mjs"), "--port", String(previewPort)],
	{ stdio: ["ignore", "pipe", "inherit"] },
);
children.push(preview);
await new Promise((done) =>
	preview.stdout.on("data", (chunk) => {
		if (String(chunk).includes("http://")) done(undefined);
	}),
);

const electron = /** @type {string} */ (
	createRequire(import.meta.url)("electron")
);
const window = spawn(
	electron,
	[
		resolve(root, "scripts/preview-window.cjs"),
		`http://127.0.0.1:${previewPort}/?latency=${latency}`,
		`--remote-debugging-port=${debugPort}`,
	],
	{ stdio: "ignore", env: { ...process.env, HQ_HIDDEN: "1" } },
);
children.push(window);

/** @type {any} */
let page;
for (let tries = 0; tries < 100 && !page; tries++) {
	await delay(200);
	try {
		const targets = await (
			await fetch(`http://127.0.0.1:${debugPort}/json/list`)
		).json();
		page = targets.find((target) => target.type === "page");
	} catch {}
}
if (!page) throw new Error("The preview window did not open");
const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((done, fail) => {
	socket.addEventListener("open", done, { once: true });
	socket.addEventListener("error", fail, { once: true });
});
let next = 1;
const pending = new Map();
socket.addEventListener("message", ({ data }) => {
	const message = JSON.parse(String(data));
	const waiter = pending.get(message.id);
	if (!waiter) return;
	pending.delete(message.id);
	if (message.error) waiter.fail(new Error(message.error.message));
	else waiter.done(message.result);
});
const send = (method, params = {}) =>
	new Promise((done, fail) => {
		const id = next++;
		pending.set(id, { done, fail });
		socket.send(JSON.stringify({ id, method, params }));
	});
const evaluate = async (expression) => {
	const { result, exceptionDetails } = await send("Runtime.evaluate", {
		expression,
		returnByValue: true,
		awaitPromise: true,
	});
	if (exceptionDetails)
		throw new Error(
			exceptionDetails.exception?.description ?? exceptionDetails.text,
		);
	return result.value;
};

// The page side: go somewhere, then time "shown" and "settled".
const PAGE = `
window.__measure = async (route, arg) => {
	const perf = window.hqPerf;
	const from = performance.now();
	// Screens draw in shadow roots too (Scheduled, the chat): look inside.
	const deep = (node, out) => {
		if (node.nodeType === 1) {
			const element = node;
			if (element.hidden || element.checkVisibility?.() === false) return out;
			if (element.getAttribute("aria-busy") === "true") out.busy = true;
			const children = element.shadowRoot
				? [...element.shadowRoot.childNodes, ...element.childNodes]
				: element.childNodes;
			for (const child of children) deep(child, out);
		} else if (node.nodeType === 3) out.text += node.textContent;
		else if (node.nodeType === 11)
			for (const child of node.childNodes) deep(child, out);
		return out;
	};
	const loading = () => {
		const screen = document.getElementById("screen");
		if (!screen) return true;
		// Admin is the admin website in a frame (it does not load in the
		// preview): the frame being there is the screen shown.
		const frame = screen.querySelector(".hq-admin-frame");
		if (frame?.checkVisibility?.()) return false;
		const seen = deep(screen, { text: "", busy: false });
		if (seen.busy) return true;
		if (!seen.text.trim()) return true;
		return /Loading/.test(seen.text);
	};
	// "shown" is the last time the screen went from loading to drawn, so a
	// frame drawn before its answers came does not count.
	let shown;
	let finished = false;
	const watch = new Promise((done) => {
		let was = true;
		const tick = () => {
			const now = loading();
			if (was && !now) shown = performance.now() - from;
			if (now) shown = undefined;
			was = now;
			if (finished || performance.now() - from > 15000) done();
			else requestAnimationFrame(tick);
		};
		requestAnimationFrame(tick);
	});
	await perf.go(route, arg);
	finished = true;
	await watch;
	const total = performance.now() - from;
	const made = perf.requestsSince(from);
	return {
		shown: Math.round(shown ?? total),
		settled: Math.round(total),
		requests: made.filter((entry) => !entry.cached).length,
		cached: made.filter((entry) => entry.cached).length,
		kinds: made.filter((entry) => !entry.cached).map((entry) => entry.kind + ":" + entry.ms),
	};
};
true`;

const ROUTES = [
	"headquarters",
	"workspace",
	"orchestrations",
	"scheduled",
	"library",
	"admin",
];
const CHATS = ["chat-history", "chat-release"];

async function oneRun() {
	await evaluate("location.reload(), true");
	for (let tries = 0; tries < 100; tries++) {
		await delay(100);
		const ready = await evaluate(
			"Boolean(window.hqPerf && window.hqPerf.go)",
		).catch(() => false);
		if (ready) break;
	}
	await evaluate(
		"localStorage.clear(), sessionStorage.clear(), location.reload(), true",
	);
	for (let tries = 0; tries < 100; tries++) {
		await delay(100);
		const ready = await evaluate(
			"Boolean(window.hqPerf && window.hqPerf.go)",
		).catch(() => false);
		if (ready) break;
	}
	await evaluate(PAGE);
	await evaluate("window.hqPerf.settled()");
	// Start somewhere neutral, so Headquarters' first visit is a real switch.
	await evaluate('window.__measure("library")');
	const rows = {};
	for (const visit of ["first", "repeat"])
		for (const route of ROUTES)
			rows[`${route} (${visit})`] = await evaluate(
				`window.__measure(${JSON.stringify(route)})`,
			);
	// Opening a chat: each once, then the first again.
	for (const [label, id] of [
		["open chat (first)", CHATS[0]],
		["open other chat (first)", CHATS[1]],
		["open chat (repeat)", CHATS[0]],
	])
		rows[label] = await evaluate(
			`window.__measure("workspace", { sessionId: ${JSON.stringify(id)} })`,
		);
	return rows;
}

const all = [];
for (let run = 0; run < runs; run++) all.push(await oneRun());
const median = (values) => {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
};
const table = Object.keys(all[0]).map((label) => ({
	step: label,
	shown: median(all.map((run) => run[label].shown)),
	settled: median(all.map((run) => run[label].settled)),
	requests: median(all.map((run) => run[label].requests)),
	cached: median(all.map((run) => run[label].cached)),
}));
console.log(`latency ${latency} ms per request, median of ${runs} runs`);
console.table(table);
if (jsonOut)
	await writeFile(
		jsonOut,
		`${JSON.stringify({ latency, runs, table, raw: all }, null, 1)}\n`,
	);
socket.close();
stop();
process.exit(0);
