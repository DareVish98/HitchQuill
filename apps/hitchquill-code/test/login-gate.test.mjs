import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { transformSync } from "esbuild";

const require = createRequire(import.meta.url);
const compile = (name) => {
	const module = { exports: {} };
	new Function(
		"require",
		"module",
		"exports",
		transformSync(
			readFileSync(
				new URL(`../extension/src/${name}.ts`, import.meta.url),
				"utf8",
			),
			{ loader: "ts", format: "cjs", target: "node20" },
		).code,
	)(require, module, module.exports);
	return module.exports;
};
const { loginDecision, PROMPT_LOCK_MS, PROMPT_HEARTBEAT_MS } =
	compile("loginState");
const base = {
	state: undefined,
	hasToken: false,
	now: 1_000_000,
	disabled: false,
};

test("a first launch with no sign-in asks", () => {
	assert.equal(loginDecision(base), "prompt");
});

test("someone signed in is never asked", () => {
	assert.equal(loginDecision({ ...base, hasToken: true }), "skip");
	assert.equal(
		loginDecision({ ...base, state: { done: true }, hasToken: true }),
		"skip",
	);
});

test("signing out, or an expired sign-in, asks again, whatever happened before", () => {
	assert.equal(loginDecision({ ...base, state: { done: true } }), "prompt");
});

test("a second window waits while another shows the dialog, but only briefly once that window is gone", () => {
	const state = { promptingSince: base.now - 1000 };
	assert.equal(loginDecision({ ...base, state }), "wait");
	assert.equal(
		loginDecision({
			...base,
			state: { promptingSince: base.now - PROMPT_LOCK_MS - 1 },
		}),
		"prompt",
	);
	// A window still showing the dialog renews the lock before it runs out, so
	// a reload or a closed window frees it within two minutes.
	assert.ok(PROMPT_LOCK_MS <= 2 * 60_000);
	assert.ok(PROMPT_HEARTBEAT_MS < PROMPT_LOCK_MS);
});

test("test and CI runs can switch the gate off", () => {
	assert.equal(loginDecision({ ...base, disabled: true }), "skip");
});

test("the gate offers Azure AD, then a required-login dialog, then closes the app", () => {
	const gate = readFileSync(
		new URL("../extension/src/loginGate.ts", import.meta.url),
		"utf8",
	);
	assert.match(gate, /Sign in with Azure AD/);
	assert.match(gate, /Login is required to use HitchQuill/);
	assert.match(gate, /HitchQuill will close if you cancel/);
	assert.match(gate, /workbench\.action\.quit/);
	// Prompts go through the dialog layer, never the box at the top of the window.
	assert.doesNotMatch(gate, /showInputBox|showQuickPick/);
});

test("other first-run dialogs wait for the Azure AD sign-in and nothing blocks without it", async () => {
	const { setLoginGatePending, waitForLoginGate, loginGateDisabled } =
		compile("loginState");
	// Nothing is pending until a window marks the gate: tests and disabled gates never block.
	await waitForLoginGate();
	setLoginGatePending(true);
	let released = false;
	const waiting = waitForLoginGate().then(() => {
		released = true;
	});
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(released, false);
	setLoginGatePending(false);
	await waiting;
	assert.equal(released, true);
	assert.equal(loginGateDisabled({ HITCHQUILL_SKIP_LOGIN: "1" }, true), true);
	assert.equal(loginGateDisabled({}, true), false);
	// A build that does not require a sign-in never asks for one.
	assert.equal(loginGateDisabled({}, false), true);
	assert.equal(loginGateDisabled({}), true);
	const prompt = readFileSync(
		new URL("../extension/src/databricksSignInPrompt.ts", import.meta.url),
		"utf8",
	);
	assert.match(prompt, /await waitForLoginGate\(\)/);
});

const { waitForSignedIn } = compile("signInWait");

function fakeSource(onPoll) {
	const listeners = new Set();
	return {
		fire: (token) => {
			for (const listener of listeners) listener({ serverUrl: "x", token });
		},
		onArtifactAuthChanged: (listener) => {
			listeners.add(listener);
			return { dispose: () => listeners.delete(listener) };
		},
		storedArtifactToken: async () => onPoll(),
		listeners,
	};
}

test("a sign-in announced by the daemon ends the wait", async () => {
	const source = fakeSource(() => undefined);
	const waiting = waitForSignedIn(source, { pollMs: 1000, timeoutMs: 5000 });
	source.fire(null);
	source.fire("token");
	assert.equal(await waiting, true);
	assert.equal(source.listeners.size, 0);
});

test("a sign-in whose announcement was missed is found in the stored token", async () => {
	let token;
	const source = fakeSource(() => token);
	setTimeout(() => {
		token = "stored";
	}, 20);
	assert.equal(
		await waitForSignedIn(source, { pollMs: 5, timeoutMs: 2000 }),
		true,
	);
});

test("giving up, or running out of time, ends the wait with no sign-in", async () => {
	assert.equal(
		await waitForSignedIn(
			fakeSource(() => undefined),
			{ pollMs: 5, timeoutMs: 30 },
		),
		false,
	);
	let cancelled = false;
	setTimeout(() => {
		cancelled = true;
	}, 15);
	assert.equal(
		await waitForSignedIn(
			fakeSource(() => undefined),
			{ pollMs: 5, timeoutMs: 2000, cancelled: () => cancelled },
		),
		false,
	);
});

test("sign-in works with no repository open, and tells the person when it lands", () => {
	const source = readFileSync(
		new URL("../extension/src/extension.ts", import.meta.url),
		"utf8",
	);
	// The old refusal is gone: a new user's first window has no repository.
	assert.doesNotMatch(source, /Open a repository first, then sign in/);
	assert.match(
		source,
		/if \(root && repoWorkspaces\) client = repoWorkspaces\.pool\.get\(root\);/,
	);
	// A notification that goes by itself once the sign-in arrives.
	assert.match(source, /ProgressLocation\.Notification/);
	assert.match(source, /await edition\.syncSignIn\(\);/);
	// Asking again as soon as the sign-in ends.
	assert.match(
		source,
		/daemon\.onArtifactAuthChanged\(\(update\) => \{\s*if \(update\.token \|\| loginGateDisabled\(\)\) return;\s*void runLoginGate\(/,
	);
});

test("the gate no longer shrugs at a signed-out app with a quiet reminder", () => {
	const gate = readFileSync(
		new URL("../extension/src/loginGate.ts", import.meta.url),
		"utf8",
	);
	assert.doesNotMatch(gate, /remindIfSignedOut/);
	assert.doesNotMatch(gate, /Your HitchQuill sign-in has ended/);
	assert.match(gate, /You are signed out\. Sign in to keep using HitchQuill\./);
	// One ask at a time in a window; other windows look again rather than give up.
	assert.match(gate, /if \(inFlight\) return inFlight;/);
	assert.match(gate, /PROMPT_RECHECK_MS/);
	assert.match(gate, /PROMPT_HEARTBEAT_MS/);
});

test("a new user is not asked to set up a provider the shipped defaults already set up", () => {
	const source = readFileSync(
		new URL("../extension/src/extension.ts", import.meta.url),
		"utf8",
	);
	// The organization's defaults are written in the background...
	assert.match(
		source,
		/const defaultsApplied = [\s\S]{0,900}?applyDefaultConfig\(/,
	);
	// ...and the chooser looks for a provider only after they are in and the
	// sign-in is dealt with, not at start-up before either has happened.
	assert.match(
		source,
		/Promise\.all\(\[waitForLoginGate\(\), defaultsApplied\]\)\.then\(\(\) => \{\s*if \(\s*extensionContext\.globalState\.get\("hitchquill\.providerSetup\.v1"\) \|\|\s*configuredProviderAlreadyPresent\(\)\s*\)\s*return;\s*return vscode\.commands\.executeCommand\("hitchquill\.setupProvider"\);/,
	);
	const rpc = readFileSync(
		new URL("../extension/src/rpc.ts", import.meta.url),
		"utf8",
	);
	assert.match(
		rpc,
		/HitchQuill could not use the selected model: \$\{reason\.message\}/,
	);
});
