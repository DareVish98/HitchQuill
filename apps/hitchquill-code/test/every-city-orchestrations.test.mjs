import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { transformSync } from "esbuild";

const require = createRequire(import.meta.url);

/** Loads an extension source file with its neighbours faked. */
function loadSync(file, fakes) {
	const module = { exports: {} };
	new Function(
		"require",
		"module",
		"exports",
		transformSync(
			readFileSync(
				new URL(`../extension/src/${file}`, import.meta.url),
				"utf8",
			),
			{ loader: "ts", format: "cjs", target: "node20" },
		).code,
	)(
		(name) =>
			name in fakes
				? fakes[name]
				: // A sibling module (`./adminCalls`) is loaded the same way.
					name.startsWith("./")
					? loadSync(`${name.slice(2)}.ts`, fakes)
					: require(name),
		module,
		module.exports,
	);
	return module.exports;
}

async function load(file, fakes = {}) {
	return loadSync(file, fakes);
}

const source = (items) => {
	const listeners = [];
	const calls = [];
	return {
		items,
		calls,
		fire: () => {
			for (const listener of listeners) listener();
		},
		orchestrationList: () => items,
		openOrchestration: async (id) => calls.push(["open", id]),
		stopOrchestrationFromPage: async (id) => calls.push(["stop", id]),
		retryOrchestrationStep: async (id, child) =>
			calls.push(["retry", id, child]),
		orchestrationPageMessage: (id) => calls.push(["message", id]),
		onDidChangeOrchestrations: (listener) => {
			listeners.push(listener);
			return { dispose: () => undefined };
		},
	};
};

test("the app layout lists every project's orchestrations, and each acts in its own project", async () => {
	const { EveryCityOrchestrations } = await load("everyCityOrchestrations.ts");
	const local = source([
		{ id: "mine", title: "Mine", startedAt: "2026-12-01" },
	]);
	const harbour = source([
		{ id: "t1", title: "Harbour one", startedAt: "2026-12-05" },
	]);
	const worktree = source([
		{ id: "t2", title: "In a worktree", startedAt: "2026-12-03" },
	]);
	const open = source([{ id: "o1", title: "Open here" }]);
	const asked = [];
	let changed = 0;
	const every = new EveryCityOrchestrations({
		local,
		open: () => ["/work/open"],
		cities: async () => [
			{
				name: "Harbour",
				primary: "/work/harbour",
				roots: ["/work/harbour", "/work/harbour-wt", "/work/harbour-old"],
				live: ["/work/harbour-wt"],
			},
			// Open in this window already: its list is this window's own.
			{ name: "Open", primary: "/work/open", roots: ["/work/open"], live: [] },
		],
		source: async (root) => {
			asked.push(root);
			return {
				"/work/harbour": harbour,
				"/work/harbour-wt": worktree,
				"/work/open": open,
			}[root];
		},
		changed: () => changed++,
	});
	// First call: this window's own, while the others are read.
	assert.deepEqual(
		every.list().map((item) => item.id),
		["mine"],
	);
	await every.refresh();
	// A worktree whose agent isn't running, and an open project, aren't asked.
	assert.deepEqual(asked.sort(), ["/work/harbour", "/work/harbour-wt"]);
	assert.ok(changed >= 1);
	const listed = every.list();
	assert.deepEqual(
		listed.map((item) => item.id),
		["t1", "t2", "mine"],
	);
	assert.equal(listed[0].city, "Harbour");
	await every.open("t2");
	await every.stop("t1");
	await every.retry("mine", "step");
	assert.deepEqual(worktree.calls, [["open", "t2"]]);
	assert.deepEqual(harbour.calls, [["stop", "t1"]]);
	assert.deepEqual(local.calls, [["retry", "mine", "step"]]);
	// A project's list moving on shows without another read.
	harbour.items.push({ id: "t3", title: "New", startedAt: "2026-12-09" });
	harbour.fire();
	assert.equal(every.list()[0].id, "t3");
	every.dispose();
});

test("Admin asks only for the server's own API", async () => {
	const { adminPathAllowed } = await load("adminScreen.ts", {
		vscode: {},
		"./artifacts": { artifactServerUrl: () => "https://server.example" },
		"./uiViews": { trackPanel: () => undefined },
		"./windows": { showInWindow: async () => ({}) },
	});
	for (const path of [
		"/auth/me",
		"/v1/admin/users",
		"/v1/usage/activity?limit=50",
	])
		assert.equal(adminPathAllowed(path), true, path);
	for (const path of [
		"https://other.example/v1/x",
		"//other.example/v1/x",
		"/v1/../oauth2/logout",
		"/oauth2/logout",
		"/v1\\admin",
		42,
	])
		assert.equal(adminPathAllowed(path), false, String(path));
});

test("Admin makes the page's calls with the person's sign-in, and refuses others", async () => {
	const { AdminScreen } = await load("adminScreen.ts", {
		vscode: {},
		"./artifacts": { artifactServerUrl: () => "https://server.example" },
		"./uiViews": { trackPanel: () => undefined },
		"./windows": { showInWindow: async () => ({}) },
	});
	const seen = [];
	const screen = new AdminScreen({
		extensionUri: {},
		token: async () => "secret-token",
		signIn: async () => undefined,
		fetch: async (url, init) => {
			seen.push([url, init.method, init.headers.authorization, init.body]);
			return new Response('{"ok":true}', {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		},
	});
	const answer = await screen.call({
		path: "/v1/admin/limits",
		method: "put",
		contentType: "application/json",
		body: '{"a":1}',
	});
	assert.equal(answer.status, 200);
	assert.equal(answer.body, '{"ok":true}');
	assert.deepEqual(seen, [
		[
			"https://server.example/v1/admin/limits",
			"PUT",
			"Bearer secret-token",
			'{"a":1}',
		],
	]);
	assert.equal((await screen.call({ path: "/oauth2/logout" })).status, 400);
	assert.equal(
		(await screen.call({ path: "/v1/x", method: "TRACE" })).status,
		400,
	);
	const signedOut = new AdminScreen({
		extensionUri: {},
		token: async () => undefined,
		signIn: async () => undefined,
		fetch: async () => {
			throw new Error("not called");
		},
	});
	assert.equal((await signedOut.call({ path: "/auth/me" })).status, 401);
});
