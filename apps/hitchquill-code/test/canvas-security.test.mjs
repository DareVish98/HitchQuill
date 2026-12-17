import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("canvas guest execution is isolated in a disposable bounded worker", async () => {
	const [runtime, worker, view, host] = await Promise.all([
		read("../../../scripts/canvas-runtime-entry.ts"),
		read("../../../scripts/canvas-worker-entry.ts"),
		read("../extension/media/canvas/view.js"),
		read("../extension/src/canvas.ts"),
	]);

	assert.match(runtime, /fetch\(options\.workerUri/);
	assert.match(runtime, /new Worker\(blobUrl/);
	assert.match(runtime, /worker\?\.terminate\(\)/);
	assert.match(runtime, /Canvas render timed out and was terminated/);
	assert.match(runtime, /MAX_SOURCE_BYTES = 256_000/);
	assert.match(runtime, /MAX_OUTPUT_BYTES = 1_000_000/);
	assert.match(runtime, /MAX_NODES = 2_000/);
	assert.match(runtime, /MAX_DEPTH = 40/);
	assert.doesNotMatch(runtime, /Babel\.transform|new Function/);

	assert.match(worker, /Babel\.transform/);
	assert.match(worker, /MAX_TRANSFORMED_BYTES = 512_000/);
	assert.match(worker, /MAX_API_CALLS = 10_000/);
	for (const denied of [
		"fetch",
		"XMLHttpRequest",
		"WebSocket",
		"Worker",
		"process",
		"Buffer",
		"require",
		"acquireVsCodeApi",
	]) {
		assert.match(worker, new RegExp(`\\"${denied}\\"`));
	}

	assert.match(view, /nonce validation is the trust boundary/);
	assert.match(view, /message\.nonce === expectedNonce/);
	assert.match(view, /message\.generation >= activeGeneration/);
	assert.match(view, /type: "renderReceived"/);
	assert.match(
		view,
		/vscode\.postMessage\(\{ type: "ready", nonce: expectedNonce \}\)/,
	);
	assert.match(view, /activeRuntime\?\.dispose\(\)/);
	assert.match(view, /frame\.setAttribute\("sandbox", "allow-scripts"\)/);
	assert.match(view, /connect-src 'none'/);
	assert.match(view, /new Blob\(\[securedHtml\(source\)\]/);
	assert.match(view, /URL\.revokeObjectURL\(activeFrameUrl\)/);
	assert.doesNotMatch(view, /allow-same-origin|allow-forms|allow-popups/);
	assert.match(host, /connect-src \$\{webview\.cspSource\}/);
	assert.match(
		host,
		/format: \/\\\.html\?\$\/i\.test\(localPath\) \? "html" : "tsx"/,
	);
	assert.match(host, /worker-src blob:/);
	assert.match(host, /frame-src blob:/);
	assert.match(host, /if \(!attached\.ready \|\| attached\.disposed\) return/);
	assert.match(host, /acknowledgedGeneration < message\.generation/);
	assert.match(host, /Loading canvas preview/);
	assert.match(host, /isAbsolute\(localPath\)/);
	assert.match(host, /readFile\(localPath, "utf8"\)/);
	assert.match(host, /nonce,/);
	assert.match(host, /generation,/);
});

test("HTML canvas renders even when the host reports a proxy message source", async () => {
	const view = await read("../extension/media/canvas/view.js");
	const listeners = new Map();
	const sent = [];
	const root = {
		classList: { add() {}, remove() {} },
		children: [],
		addEventListener() {},
		replaceChildren() {
			this.children = [];
		},
		append(child) {
			this.children.push(child);
		},
	};
	const status = { hidden: false, textContent: "Loading canvas preview…" };
	const htmlActions = { hidden: true };
	const openBrowser = { addEventListener() {} };
	const nodes = {
		root,
		status,
		"html-actions": htmlActions,
		"open-browser": openBrowser,
	};
	const window = {
		addEventListener(type, handler) {
			listeners.set(type, handler);
		},
	};
	const context = {
		window,
		document: {
			body: { dataset: { canvasNonce: "secret", canvasWorker: "worker.js" } },
			getElementById(id) {
				return nodes[id];
			},
			createElement() {
				return { setAttribute() {}, remove() {} };
			},
		},
		acquireVsCodeApi() {
			return {
				postMessage(message) {
					sent.push(message);
				},
				setState() {},
			};
		},
		URL: {
			createObjectURL() {
				return "blob:canvas";
			},
			revokeObjectURL() {},
		},
		Blob,
		CustomEvent: class {},
		setInterval() {
			return 1;
		},
		clearInterval() {},
		globalThis: {
			HitchQuillCanvasRuntime: {
				mount() {
					throw new Error("TSX path used");
				},
			},
		},
	};
	vm.runInNewContext(view, context);
	assert.equal(sent[0].type, "ready");
	listeners.get("message")({
		source: { vscodeProxy: true },
		data: {
			type: "render",
			nonce: "secret",
			generation: 1,
			format: "html",
			path: "/repo/artifacts/report.html",
			source: "<!doctype html><html><body><h1>Report</h1></body></html>",
		},
	});
	assert.equal(sent[1].type, "renderReceived");
	assert.equal(root.children.length, 1);
	assert.equal(root.children[0].src, "blob:canvas");
	assert.equal(status.hidden, true);
	assert.equal(htmlActions.hidden, false);
});

test("canvas host renders only a declarative component and property allowlist", async () => {
	const runtime = await read("../../../scripts/canvas-runtime-entry.ts");
	assert.match(runtime, /const ALLOWED_TAGS = new Set/);
	assert.match(runtime, /const ALLOWED_STYLE = new Set/);
	assert.match(runtime, /canvas component is not allowlisted/);
	assert.match(runtime, /canvas property is not allowlisted/);
	assert.match(runtime, /url\\s\*\\\(/);
	assert.doesNotMatch(runtime, /innerHTML|insertAdjacentHTML/);
});

test("the canvas panel may load its theme file: roots are folders, not files", async () => {
	const host = await read("../extension/src/canvas.ts");
	const roots =
		host.match(/private resourceRoots\(\)[\s\S]*?\n\t\}/)?.[0] ?? "";
	assert.ok(roots, "resourceRoots()");
	assert.doesNotMatch(roots, /\.css|\.js/);
	assert.match(roots, /"media"\)/);
});
