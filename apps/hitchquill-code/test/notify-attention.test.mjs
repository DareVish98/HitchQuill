import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../..",
);

// notifyAttention against a stand-in for the editor, so the whole path from a
// chat event to "HitchQuill Code's own notification was asked to show" is run.
const mock = {
	name: "mock-vscode",
	setup(b) {
		b.onResolve({ filter: /^vscode$/ }, () => ({
			path: "vscode",
			namespace: "mock",
		}));
		b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({
			loader: "js",
			contents: `
				export const calls = (globalThis.__calls = { desktop: [], status: [], popup: [] });
				export const env = globalThis.__env = { focused: true, config: {}, desktopResult: { supported: true, clicked: false } };
				export const window = {
					get state() { return { focused: env.focused }; },
					setStatusBarMessage: (m) => calls.status.push(m),
					showInformationMessage: (m) => { calls.popup.push(m); return Promise.resolve(undefined); },
					showWarningMessage: (m) => { calls.popup.push(m); return Promise.resolve(undefined); },
				};
				export const workspace = {
					getConfiguration: () => ({ get: (k, d) => (k in env.config ? env.config[k] : d) }),
				};
				export const commands = {
					executeCommand: async (name, arg) => { calls.desktop.push([name, arg]); return env.desktopResult; },
				};
			`,
		}));
	},
};
const output = await build({
	entryPoints: [
		path.join(root, "apps/hitchquill-code/extension/src/notifications.ts"),
	],
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
	plugins: [mock],
});
const code = output.outputFiles[0].text;
const mod = await import(
	`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
);
// The mock is bundled into the same module, so reach its state through exports.
const { notifyAttention } = mod;
const { __calls: calls, __env: env } = globalThis;

const reset = () => {
	calls.desktop.length = calls.status.length = calls.popup.length = 0;
	env.focused = false;
	env.config = {};
	env.desktopResult = { supported: true, clicked: false };
};
const tick = () => new Promise((r) => setTimeout(r, 0));
let n = 0;
const notice = (kind, extra = {}) => ({
	key: `s:${kind}:${++n}`,
	message: `${kind} happened`,
	kind,
	...extra,
});

test("a finished chat in the background asks the app for a desktop notification", async () => {
	reset();
	notifyAttention(notice("finished"));
	await tick();
	assert.equal(calls.desktop.length, 1);
	assert.equal(calls.desktop[0][0], "hitchquill.desktopNotify");
	assert.match(calls.desktop[0][1].body, /finished happened/);
});

test("a click on the notification opens the chat", async () => {
	reset();
	env.desktopResult = { supported: true, clicked: true };
	let opened = false;
	notifyAttention(notice("needs", { open: () => (opened = true) }));
	await tick();
	assert.equal(opened, true);
});

test("window in front: status bar only, no desktop notification", async () => {
	reset();
	env.focused = true;
	notifyAttention(notice("finished"));
	await tick();
	assert.equal(calls.status.length, 1);
	assert.equal(calls.desktop.length, 0);
});

test("a kind switched off, or style off, shows nothing", async () => {
	reset();
	env.config = { onFinished: false };
	notifyAttention(notice("finished"));
	notifyAttention(notice("failed"));
	await tick();
	assert.equal(calls.desktop.length, 1);
	reset();
	env.config = { style: "off" };
	notifyAttention(notice("failed"));
	await tick();
	assert.equal(calls.desktop.length + calls.popup.length, 0);
});

test("on a Mac, when the system will not show it, a popup replaces it", async () => {
	reset();
	// Elsewhere (Linux CI) the fallback is notify-send, so pin the platform.
	const real = Object.getOwnPropertyDescriptor(process, "platform");
	Object.defineProperty(process, "platform", { value: "darwin" });
	try {
		env.desktopResult = { supported: false, clicked: false, error: "denied" };
		notifyAttention(notice("failed", { warning: true }));
		await tick();
		assert.equal(calls.popup.length, 1);
	} finally {
		Object.defineProperty(process, "platform", real);
	}
});

test("the same event twice shows once", async () => {
	reset();
	const one = notice("finished");
	notifyAttention(one);
	notifyAttention(one);
	await tick();
	assert.equal(calls.desktop.length, 1);
});
