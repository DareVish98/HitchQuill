import assert from "node:assert/strict";
import test from "node:test";
import { loadExtensionModule } from "./module-harness.mjs";

const opened = [];
const settings = { databricksHost: "https://dbc.example.test" };
globalThis.__hitchquillModuleTestVscode = {
	workspace: {
		workspaceFolders: [],
		getConfiguration: () => ({
			get: (key) => settings[key] ?? "",
		}),
	},
	env: {
		openExternal: async (uri) => {
			opened.push(String(uri));
			return true;
		},
	},
	Uri: { parse: (value) => value },
	window: {},
	EventEmitter: class {
		event = () => ({ dispose() {} });
		fire() {}
		dispose() {}
	},
};

const host = await loadExtensionModule("scheduledCloudHost");

const waiting = {
	task: { id: "t1" },
	run: { id: "r1" },
	launch: {
		idempotencyKey: "scheduled:t1:manual",
		bundleId: "b1",
		objective: "Review MRs",
		profile: "default",
		permissionMode: "read-only",
		scheduledTaskId: "t1",
	},
};

function client(connections, refuseWithout = false) {
	const started = [];
	return {
		started,
		listCloudConnections: async () => ({ connections, consent: "" }),
		startCloudTask: async (input) => {
			if (refuseWithout && !input.modelCredential)
				throw new Error("HitchQuill API request failed (400)");
			started.push(input);
			return { run: { id: "remote-1" } };
		},
	};
}

const startWith = (agent) =>
	host
		.createCloudScheduleClient({
			token: async () => "t",
			state: { get: () => ({}), update: async () => {} },
		})
		.deps.startWithOwnSignIns(agent, waiting, undefined);

test("a stored Databricks sign-in starts a waiting run with no browser and no sign-in of its own", async () => {
	opened.length = 0;
	const agent = client([
		{ id: "c1", kind: "databricks", status: "active", name: "prod" },
	]);
	assert.deepEqual(await startWith(agent), {
		ok: true,
		remoteRunId: "remote-1",
	});
	assert.equal(agent.started.length, 1);
	assert.equal(agent.started[0].modelCredential, undefined);
	assert.deepEqual(opened, []);
});

test("one that needs signing in again, or only a Slack sign-in, does not count", async () => {
	// With no workspace set, the browser sign-in it falls back to stops before
	// it opens anything: enough to see the stored one was not used.
	settings.databricksHost = "";
	try {
		for (const connections of [
			[{ id: "c1", kind: "databricks", status: "needs_sign_in", name: "prod" }],
			[{ id: "s1", kind: "slack", status: "active", name: "slack" }],
		]) {
			const agent = client(connections);
			const result = await startWith(agent);
			assert.equal(result.ok, false);
			assert.match(result.message, /Library → Sign-ins/);
			assert.equal(agent.started.length, 0);
		}
	} finally {
		settings.databricksHost = "https://dbc.example.test";
	}
});

test("an older server that wants the task's own sign-in gets one", async () => {
	settings.databricksHost = "";
	try {
		const agent = client(
			[{ id: "c1", kind: "databricks", status: "active", name: "prod" }],
			true,
		);
		const result = await startWith(agent);
		// It fell back to the task's own sign-in (which needs a workspace here).
		assert.equal(result.ok, false);
		assert.match(result.message, /no Databricks workspace is set/);
	} finally {
		settings.databricksHost = "https://dbc.example.test";
	}
});
