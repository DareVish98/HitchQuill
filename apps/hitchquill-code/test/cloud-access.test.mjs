import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { transformSync } from "esbuild";
import {
	accessFromTask,
	accessPayload,
	accessProblems,
	addImported,
	emptyAccess,
	MAX_SECRETS,
	parseDotenv,
	secretNameProblem,
	secretValueProblem,
	signinWords,
	suggestSigninName,
} from "../extension/media/cloud-access-ui.mjs";

const require = createRequire(import.meta.url);
async function load(file) {
	const module = { exports: {} };
	new Function(
		"require",
		"module",
		"exports",
		transformSync(
			await readFile(
				new URL(`../extension/src/${file}`, import.meta.url),
				"utf8",
			),
			{ loader: "ts", format: "cjs", target: "node20" },
		).code,
	)((name) => require(name), module, module.exports);
	return module.exports;
}
const { CloudAccessService } = await load("cloudAccess.ts");
const { applyAccess } = await load("scheduledCloud.ts");

test("secret names: env-safe, and the names the system uses are refused", () => {
	assert.equal(secretNameProblem("SLACK_TOKEN"), undefined);
	assert.equal(secretNameProblem("A1"), undefined);
	for (const bad of ["slack", "1ABC", "", "A-B", "A B", "A".repeat(65)])
		assert.ok(secretNameProblem(bad), bad);
	for (const reserved of [
		"PATH",
		"HOME",
		"LD_PRELOAD",
		"HITCHQUILL_TOKEN",
		"HITCHQUILL",
		"DATABRICKS_TOKEN",
		"NODE_OPTIONS",
		"GIT_ASKPASS",
	])
		assert.match(
			secretNameProblem(reserved),
			/HitchQuill or the system/,
			reserved,
		);
	assert.ok(secretValueProblem(""));
	assert.ok(secretValueProblem("a\u0000b"));
	assert.ok(secretValueProblem("x".repeat(8 * 1024 + 1)));
	assert.equal(secretValueProblem("x".repeat(8 * 1024)), undefined);
});

test(".env import shows names, skips what cannot be a secret, and handles quotes and comments", () => {
	const { entries, skipped } = parseDotenv(
		[
			"# a comment",
			"",
			"SLACK_TOKEN=xoxb-123",
			'export API_KEY="quoted value # not a comment"',
			"PLAIN=value # trailing comment",
			"lower=nope",
			"PATH=/bin",
			"not a pair",
			"EMPTY=",
		].join("\n"),
	);
	assert.deepEqual(entries, [
		{ name: "SLACK_TOKEN", value: "xoxb-123" },
		{ name: "API_KEY", value: "quoted value # not a comment" },
		{ name: "PLAIN", value: "value" },
	]);
	assert.deepEqual(
		skipped.map((item) => item.name ?? `line ${item.line}`),
		["lower", "PATH", "line 8", "EMPTY"],
	);
	// Skipped reasons never carry a value.
	assert.doesNotMatch(JSON.stringify(skipped), /xoxb|nope|\/bin\/|quoted/);
});

test("importing replaces a row with the same name and keeps the others", () => {
	const access = {
		...emptyAccess(),
		rows: [
			{ name: "A_ONE", value: "1" },
			{ name: "B_TWO", value: "2" },
		],
	};
	const next = addImported(access, [{ name: "B_TWO", value: "new" }]);
	assert.deepEqual(next.rows, [
		{ name: "A_ONE", value: "1" },
		{ name: "B_TWO", value: "new" },
	]);
});

test("the form checks rows before anything is sent", () => {
	const access = {
		...emptyAccess(),
		rows: [
			{ name: "GOOD_ONE", value: "v" },
			{ name: "GOOD_ONE", value: "w" },
			{ name: "path", value: "x" },
			{ name: "NO_VALUE", value: "" },
			{ name: "", value: "" },
		],
	};
	const problems = accessProblems(access);
	assert.equal(problems.rows[0], undefined);
	assert.match(problems.rows[1], /twice/);
	assert.ok(problems.rows[2]);
	assert.ok(problems.rows[3]);
	assert.equal(problems.rows[4], undefined);
	const many = {
		...emptyAccess(),
		kept: Array.from({ length: MAX_SECRETS }, (_, i) => `K_${i}`),
		rows: [{ name: "ONE_MORE", value: "v" }],
	};
	assert.match(accessProblems(many).set, /up to 30/);
	// Replacing a kept one does not count twice.
	many.rows = [{ name: "K_1", value: "v" }];
	assert.equal(accessProblems(many).set, "");
});

test("only what changed is sent: new values, removals, and sign-ins with consent", () => {
	assert.equal(accessPayload(emptyAccess()), undefined);
	const task = {
		access: {
			secrets: ["OLD_KEY", "GONE"],
			connections: [{ id: "c1", default: true }],
		},
	};
	const access = accessFromTask(task);
	assert.deepEqual(access.kept, ["OLD_KEY", "GONE"]);
	// Nothing touched: nothing to send, and the saved sign-in needs no new yes.
	assert.equal(accessPayload(access), undefined);
	assert.equal(accessProblems(access).signins, "");
	access.rows = [{ name: "OLD_KEY", value: "replacement" }];
	access.removed = ["GONE"];
	assert.deepEqual(accessPayload(access), {
		secrets: { OLD_KEY: "replacement" },
		removeSecrets: ["GONE"],
	});
	access.signins = ["c1", "c2"];
	access.consented = false;
	assert.match(accessProblems(access).signins, /Agree/);
	access.consented = true;
	assert.deepEqual(accessPayload(access).connections, [
		{ id: "c1", default: true },
		{ id: "c2" },
	]);
	assert.equal(accessPayload(access).connectionsConsent, true);
	access.signins = ["a", "b", "c", "d"];
	assert.match(accessProblems(access).signins, /up to 3/);
});

test("a sign-in is described in plain words, with no token in them", () => {
	const ok = signinWords(
		{ status: "active", lastRefreshedAt: "2026-11-24T09:50:00.000Z" },
		new Date("2026-11-24T10:00:00.000Z"),
	);
	assert.equal(ok.tone, "ok");
	assert.match(ok.detail, /10 min ago/);
	const bad = signinWords({ status: "needs_sign_in" });
	assert.equal(bad.tone, "bad");
	assert.match(bad.label, /sign in again/);
	assert.equal(
		suggestSigninName("https://acme-prod.cloud.databricks.com", []),
		"acme-prod",
	);
	assert.equal(
		suggestSigninName("https://prod.cloud.databricks.com", ["Prod"]),
		"prod2",
	);
	assert.equal(suggestSigninName("not a url", []), "prod");
});

function fakeAgent(state = {}) {
	const calls = [];
	return {
		calls,
		listCloudConnections: async () => {
			if (state.fail)
				throw Object.assign(new Error("x"), { status: state.fail });
			return { connections: state.connections ?? [], consent: "agree?" };
		},
		addCloudConnection: async (input) => {
			calls.push(["add", input]);
			return {};
		},
		signInCloudConnectionAgain: async (id, token) => {
			calls.push(["again", id, token]);
			return {};
		},
		removeCloudConnection: async (id) => {
			calls.push(["remove", id]);
		},
		setScheduledTaskConnections: async (...args) => {
			calls.push(["connections", ...args]);
			return [];
		},
		setScheduledTaskSecrets: async (...args) => {
			calls.push(["setSecrets", ...args]);
			return [];
		},
		deleteScheduledTaskSecret: async (...args) => {
			calls.push(["deleteSecret", ...args]);
		},
	};
}

const service = (agent, extra = {}) => {
	const told = [];
	const signIns = [];
	return {
		told,
		signIns,
		service: new CloudAccessService({
			agent: async () => agent,
			isBusiness: () => false,
			signIn: async (host) => {
				signIns.push(host);
				return {
					workspaceUrl: host,
					refreshToken: "dapi-refresh-secret",
					clientId: "databricks-cli",
				};
			},
			defaultHost: () => "https://w.cloud.databricks.com",
			notify: (message) => told.push(message),
			...extra,
		}),
	};
};

test("signing in once hands the refresh token to the server and keeps nothing", async () => {
	const agent = fakeAgent();
	const { service: s, signIns } = service(agent);
	await s.add("prod", "https://w.cloud.databricks.com");
	assert.deepEqual(signIns, ["https://w.cloud.databricks.com"]);
	assert.deepEqual(agent.calls[0], [
		"add",
		{
			name: "prod",
			host: "https://w.cloud.databricks.com",
			refreshToken: "dapi-refresh-secret",
			clientId: "databricks-cli",
		},
	]);
	// What the screen is drawn from never holds a token.
	assert.doesNotMatch(JSON.stringify(await s.snapshot()), /dapi-refresh/);
});

test("a failed sign-in shows as the tab's error and nothing is stored", async () => {
	const agent = fakeAgent();
	const { service: s } = service(agent, {
		signIn: async () => {
			throw new Error("The browser sign-in was cancelled.");
		},
	});
	await s.add("prod", "https://w.cloud.databricks.com");
	assert.equal(agent.calls.length, 0);
	assert.match((await s.snapshot()).error, /cancelled/);
});

test("signing in again uses the sign-in's own workspace", async () => {
	const agent = fakeAgent({
		connections: [
			{ id: "c1", name: "prod", host: "https://x.cloud.databricks.com" },
		],
	});
	const { service: s, signIns } = service(agent);
	await s.again("c1");
	assert.deepEqual(signIns, ["https://x.cloud.databricks.com"]);
	assert.deepEqual(agent.calls[0], ["again", "c1", "dapi-refresh-secret"]);
	await s.again("nope");
	assert.match((await s.snapshot()).error, /gone/);
});

test("says why it is unavailable, in words", async () => {
	for (const [fail, pattern] of [
		[503, /not set up/],
		[403, /developers/],
	]) {
		const { service: s } = service(fakeAgent({ fail }));
		const snapshot = await s.snapshot();
		assert.equal(snapshot.available, false);
		assert.match(snapshot.reason, pattern);
	}
	const business = service(fakeAgent(), { isBusiness: () => true }).service;
	assert.match((await business.snapshot()).reason, /developers/);
	const signedOut = service(fakeAgent(), {
		agent: async () => undefined,
	}).service;
	assert.match((await signedOut.snapshot()).reason, /Sign in to HitchQuill/);
});

test("a sign-in that needs doing again is announced once, and again after it was fixed and broke again", async () => {
	const agent = fakeAgent({
		connections: [
			{ id: "c1", name: "prod", host: "h", status: "needs_sign_in" },
			{ id: "c2", name: "dev", host: "h", status: "active" },
		],
	});
	const { service: s, told } = service(agent);
	await s.tellAboutBroken();
	await s.tellAboutBroken();
	assert.equal(told.length, 1);
	assert.match(told[0], /"prod"/);
	await s.again("c1");
	await s.tellAboutBroken();
	assert.equal(told.length, 2);
});

test("saving a task applies sign-ins first, then secrets, then removals", async () => {
	const agent = fakeAgent();
	await applyAccess(agent, "t1", {
		secrets: { SLACK_TOKEN: "xoxb-1" },
		removeSecrets: ["OLD"],
		connections: [{ id: "c1" }],
		connectionsConsent: true,
	});
	assert.deepEqual(
		agent.calls.map((call) => call[0]),
		["connections", "setSecrets", "deleteSecret"],
	);
	assert.deepEqual(agent.calls[0], ["connections", "t1", [{ id: "c1" }], true]);
	// No consent given means false, never assumed.
	const second = fakeAgent();
	await applyAccess(second, "t1", { connections: [{ id: "c1" }] });
	assert.equal(second.calls[0][3], false);
});

// ---- the screen's source ----------------------------------------------------

test("the editor's secret fields are masked, write-only, and sent only on Save", async () => {
	const ui = await readFile(
		new URL("../extension/media/library.js", import.meta.url),
		"utf8",
	);
	assert.match(ui, /Secrets \(optional\)/);
	assert.match(ui, /type: "password"[\s\S]{0,200}"aria-label": "Secret value"/);
	// A kept secret shows as "set" with Replace; the value is never put back.
	assert.match(ui, /text: removed \? "will be removed" : "set"/);
	assert.match(ui, /"Replace"/);
	// The .env import is read in the page, names only, behind a confirmation.
	assert.match(
		ui,
		/Their values are not shown and are sent only when you save/,
	);
	assert.match(ui, /"Add these"/);
	// Only a cloud task shows them.
	assert.match(ui, /form\.place === "cloud" \? accessGroup\(\)/);
	// The consent sentence is the server's.
	assert.match(ui, /data\.signins\?\.consent \|\| SIGNIN_CONSENT_FALLBACK/);
	// A task's page data never carries a value: the host sends names only.
	const service = await readFile(
		new URL("../extension/src/scheduledCloud.ts", import.meta.url),
		"utf8",
	);
	assert.match(service, /secrets: secrets\.map\(\(item\) => item\.name\)/);
});

test("the Sign-ins tab asks before removing and the host never receives a token from the page", async () => {
	const lib = await readFile(
		new URL("../extension/src/library.ts", import.meta.url),
		"utf8",
	);
	assert.match(lib, /case "signinRemove"[\s\S]{0,400}this\.confirm\.ask/);
	assert.match(lib, /Remove this sign-in\?/);
	// The browser sign-in happens in the editor host, not the page.
	const ui = await readFile(
		new URL("../extension/media/library.js", import.meta.url),
		"utf8",
	);
	assert.doesNotMatch(ui, /refreshToken/);
});

test("a task may post to Slack only when its sign-in is marked to post", () => {
	const access = accessFromTask({
		access: { secrets: [], connections: [{ id: "s1", post: true }] },
	});
	assert.equal(accessPayload(access), undefined);
	access.postSignins = [];
	assert.deepEqual(accessPayload(access).connections, [{ id: "s1" }]);
	access.consented = true;
	access.postSignins = ["s1"];
	access.signins = ["s1"];
	assert.deepEqual(accessPayload(access), undefined);
	// A grant for a sign-in the task does not use is never sent.
	access.signins = ["s2"];
	access.postSignins = ["s1"];
	assert.deepEqual(accessPayload(access).connections, [{ id: "s2" }]);
});

test("Slack is signed in to once for the cloud, separately, and only when the admin set it up", async () => {
	const agent = fakeAgent();
	const slackCalls = [];
	const { service: s } = service(agent, {
		signInSlack: async () => {
			slackCalls.push("browser");
			return { refreshToken: "xoxe-refresh-secret", clientId: "slack-client" };
		},
		slackAvailable: () => true,
	});
	assert.equal((await s.snapshot()).slackAvailable, true);
	await s.addSlack();
	assert.deepEqual(slackCalls, ["browser"]);
	assert.deepEqual(agent.calls[0], [
		"add",
		{
			kind: "slack",
			name: "slack",
			refreshToken: "xoxe-refresh-secret",
			clientId: "slack-client",
		},
	]);
	assert.doesNotMatch(JSON.stringify(await s.snapshot()), /xoxe-refresh/);

	const none = service(fakeAgent()).service;
	assert.equal((await none.snapshot()).slackAvailable, false);
	await none.addSlack();
	assert.match((await none.snapshot()).error, /admin has not set Slack up/);
});

test("signing in to Slack again uses Slack, not the workspace sign-in", async () => {
	const agent = fakeAgent({
		connections: [
			{ id: "s1", kind: "slack", name: "slack", host: "https://slack.com" },
		],
	});
	const { service: s, signIns } = service(agent, {
		signInSlack: async () => ({
			refreshToken: "xoxe-2",
			clientId: "slack-client",
		}),
		slackAvailable: () => true,
	});
	await s.again("s1");
	assert.deepEqual(signIns, []);
	assert.deepEqual(agent.calls[0], ["again", "s1", "xoxe-2"]);
});
