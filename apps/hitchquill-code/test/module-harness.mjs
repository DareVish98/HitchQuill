// Loads one extension module (extension/src/<name>.ts) in plain Node, so a test
// can run what it does rather than read what it says. The editor API ("vscode")
// is the object a test puts on globalThis.__hitchquillModuleTestVscode first.
//
// The source-text tests in this folder check that a line exists; this runs the
// code. It is how a bug like "the orchestration tab goes blank when its cost
// arrives" (a caller handing the tab an empty list) is found by a test.
import { build } from "../../../node_modules/esbuild/lib/main.js";

export async function loadExtensionModule(name) {
	const result = await build({
		entryPoints: [
			new URL(`../extension/src/${name}.ts`, import.meta.url).pathname,
		],
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node22",
		write: false,
		plugins: [
			{
				name: "test-vscode",
				setup(builder) {
					builder.onResolve({ filter: /^vscode$/ }, () => ({
						path: "vscode",
						namespace: "stub",
					}));
					builder.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
						contents:
							"module.exports = globalThis.__hitchquillModuleTestVscode;",
						loader: "js",
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
	);
}

/** A webview panel that records what the extension posts and lets a test
 * speak as the page. */
export function fakePanel(title) {
	const sent = [];
	const listeners = { message: [], dispose: [], viewState: [] };
	const panel = {
		title,
		active: false,
		viewColumn: 1,
		sent,
		webview: {
			html: "",
			cspSource: "test",
			asWebviewUri: (uri) => uri,
			postMessage: async (message) => {
				sent.push(JSON.parse(JSON.stringify(message)));
				return true;
			},
			onDidReceiveMessage: (callback) => {
				listeners.message.push(callback);
				return { dispose() {} };
			},
		},
		reveal() {},
		onDidDispose: (callback) => {
			listeners.dispose.push(callback);
			return { dispose() {} };
		},
		onDidChangeViewState: (callback) => {
			listeners.viewState.push(callback);
			return { dispose() {} };
		},
		dispose() {
			for (const callback of listeners.dispose) callback();
		},
		/** The page says something to the extension. */
		fromPage(message) {
			for (const callback of listeners.message) callback(message);
		},
	};
	return panel;
}
