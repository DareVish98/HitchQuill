// HitchQuill with no server and no sign-in: a person on their own computer. An
// empty `hitchquill.artifacts.serverUrl` (the default) means no server; what needs
// one is hidden and nothing is sent to one.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const extension = path.join(root, "apps/hitchquill-code/extension");
const read = (relative) => readFileSync(path.join(extension, relative), "utf8");
const require = createRequire(import.meta.url);

let serverUrl = "";
const vscodeStub = {
	workspace: {
		getConfiguration: (section) => ({
			get: (key, fallback) =>
				section === "hitchquill.artifacts" && key === "serverUrl"
					? serverUrl
					: fallback,
		}),
		onDidChangeConfiguration: () => ({ dispose() {} }),
	},
	EventEmitter: class {
		event = () => ({ dispose() {} });
		fire() {}
	},
	TreeItem: class {
		constructor(label) {
			this.label = label;
		}
	},
	ThemeIcon: class {
		constructor(id) {
			this.id = id;
		}
	},
};

async function load(entry) {
	const output = await build({
		entryPoints: [path.join(extension, entry)],
		bundle: true,
		platform: "node",
		format: "cjs",
		write: false,
		external: ["vscode"],
		logLevel: "silent",
	});
	const module = { exports: {} };
	new Function("require", "module", "exports", output.outputFiles[0].text)(
		(name) => (name === "vscode" ? vscodeStub : require(name)),
		module,
		module.exports,
	);
	return module.exports;
}

const artifacts = await load("src/artifacts.ts");
const updates = await load("src/updateService.ts");
const sections = await load("src/librarySections.ts");

test("an empty server address is no server", () => {
	serverUrl = "";
	assert.equal(artifacts.serverConfigured(), false);
	serverUrl = "  ";
	assert.equal(artifacts.serverConfigured(), false);
	serverUrl = "https://hitchquill.example.com";
	assert.equal(artifacts.serverConfigured(), true);
});

test("the shipped default has no server", () => {
	const pkg = JSON.parse(read("package.json"));
	const setting =
		pkg.contributes.configuration.flatMap?.((group) =>
			Object.entries(group.properties ?? {}),
		) ?? Object.entries(pkg.contributes.configuration.properties);
	const serverSetting =
		Object.fromEntries(setting)["hitchquill.artifacts.serverUrl"];
	assert.equal(serverSetting.default, "");
	const config = JSON.parse(read("config.json"));
	assert.ok(!config["hitchquill.artifacts.serverUrl"]);
});

test("with no server and no update address, the app never checks for updates", () => {
	assert.equal(updates.updateEndpoint("", false), "");
	assert.equal(
		updates.updateEndpoint("", true).startsWith("http"),
		true,
		"with a server, updates come from it",
	);
	assert.equal(
		updates.updateEndpoint("https://updates.example.com/", false),
		"https://updates.example.com",
	);
});

test("github:owner/repo reads the signed files from GitHub releases", () => {
	const endpoint = updates.updateEndpoint("github:someone/hitchquill", false);
	assert.equal(endpoint, "github:someone/hitchquill");
	const base =
		"https://github.com/someone/hitchquill/releases/download/channels";
	assert.equal(updates.updateUrl(endpoint, "stable"), `${base}/stable.json`);
	assert.equal(
		updates.updateUrl(endpoint, "beta", { versions: true }),
		`${base}/index-beta.json`,
	);
	assert.equal(
		updates.updateUrl(endpoint, "stable", { version: "1.2.0" }),
		`${base}/archive-1.2.0.json`,
	);
	assert.equal(
		updates.updateUrl("https://t.example.com", "stable", { version: "1.2.0" }),
		"https://t.example.com/v1/updates/stable/versions/1.2.0",
	);
});

test("with no server the Library leaves out Sign-ins and Feedback", () => {
	const labels = () =>
		new sections.LibrarySectionsTree().getChildren().map((item) => item.tab);
	serverUrl = "";
	assert.ok(!labels().includes("signins"));
	assert.ok(!labels().includes("feedback"));
	assert.ok(labels().includes("memory"));
	assert.ok(labels().includes("scheduled"));
	serverUrl = "https://hitchquill.example.com";
	assert.ok(labels().includes("signins"));
	assert.ok(labels().includes("feedback"));
});

test("with no server the views hide what needs one", () => {
	const library = read("media/library.js");
	assert.match(
		library,
		/SERVER_ONLY_TABS = new Set\(\["signins", "feedback"\]\)/,
	);
	// No team server: nothing from the team, and the business view says why.
	assert.match(
		library,
		/if \(!SERVER\)\s+orgBody = business\s+\? empty\([\s\S]*?isn't connected to a team server[\s\S]*?: null;/,
	);
	assert.match(
		library,
		/if \(SERVER\)\s+parts\.push\(\s+section\(\s+"Published"/,
	);
	assert.match(read("media/review.js"), /current\.server \|\| id !== "cloud"/);
	assert.match(
		read("src/artifacts.ts"),
		/methods\(daemon, "publishArtifact"\)\) && serverConfigured\(\)/,
	);
	assert.match(
		read("src/rpc.ts"),
		/HITCHQUILL_LOCAL_ONLY: serverConfigured\(\) \? "" : "1"/,
	);
	assert.match(
		read("src/usage.ts"),
		/\.get<string>\("serverUrl", ""\)\s*\.trim\(\) \|\|/,
	);
	const pkg = JSON.parse(read("package.json"));
	for (const command of [
		"hitchquill.signInArtifacts",
		"hitchquill.sendFeedback",
		"hitchquill.openDashboard",
		"hitchquill.reconcileUsage",
	])
		assert.ok(
			pkg.contributes.menus.commandPalette.some(
				(entry) =>
					entry.command === command &&
					entry.when === "hitchquill.serverConfigured",
			),
			`${command} is hidden without a server`,
		);
});

test("sign-in is not required", () => {
	const config = JSON.parse(read("config.json"));
	assert.equal(config["hitchquill.login.required"], false);
});
