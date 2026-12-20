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
const edition = compile("edition");

test("the edition is developer until the control plane says business", () => {
	assert.equal(edition.currentEdition(), "developer");
	const seen = [];
	const stop = edition.onEditionChanged((value) => seen.push(value));
	edition.setEdition("business");
	edition.setEdition("business");
	assert.equal(edition.isBusiness(), true);
	edition.setEdition("developer");
	stop();
	assert.deepEqual(seen, ["business", "developer"]);
	assert.equal(edition.parseEdition("sales"), "developer");
});

test("the catalog drops malformed entries and sorts by name", () => {
	const catalog = edition.parseCatalog([
		{
			id: "wiki",
			name: "Wiki",
			url: "https://wiki.example/mcp",
			authType: "oauth",
			defaultEnabled: true,
		},
		{ id: "bad id", url: "https://x.example" },
		{ id: "no-target" },
		{ id: "calc", command: "calc-mcp", args: ["--stdio"] },
	]);
	assert.deepEqual(
		catalog.map((entry) => entry.id),
		["calc", "wiki"],
	);
	assert.equal(catalog[1].authType, "oauth");
	assert.deepEqual(edition.parseCatalog("nope"), []);
});

test("switching connectors on writes reserved ids and never touches the user's own", () => {
	const catalog = edition.parseCatalog([
		{ id: "wiki", url: "https://wiki.example/mcp" },
		{ id: "calc", command: "calc-mcp" },
		{ id: "notes", kind: "skill", url: "https://x.example/SKILL.md" },
	]);
	const existing = {
		theme: "keep",
		mcpServers: {
			mine: { url: "https://mine.example" },
			"catalog-removed": { url: "https://gone.example" },
		},
	};
	const next = edition.applyCatalogToMcpConfig(
		existing,
		catalog,
		new Set(["wiki", "notes"]),
	);
	assert.equal(next.theme, "keep");
	assert.deepEqual(Object.keys(next.mcpServers).sort(), [
		"catalog-wiki",
		"mine",
	]);
	assert.deepEqual(next.mcpServers["catalog-wiki"], {
		url: "https://wiki.example/mcp",
	});
	const off = edition.applyCatalogToMcpConfig(next, catalog, new Set());
	assert.deepEqual(Object.keys(off.mcpServers), ["mine"]);
});

test("a token connector carries its header into the server it writes, and nothing else does", () => {
	const catalog = edition.parseCatalog([
		{
			id: "platform",
			url: "https://api.example/mcp/platform-management",
			authType: "token",
			tokenHeader: "X-Api-Token",
		},
		{ id: "plain", url: "https://plain.example/mcp", authType: "token" },
		// A header on a connector that signs in another way is ignored on write.
		{
			id: "oauth",
			url: "https://oauth.example/mcp",
			authType: "oauth",
			tokenHeader: "X-Api-Token",
		},
		// A name that is not a header name is dropped when the catalog is read.
		{
			id: "bad",
			url: "https://bad.example/mcp",
			authType: "token",
			tokenHeader: "X: y\r\nInjected",
		},
	]);
	assert.equal(
		catalog.find((e) => e.id === "platform").tokenHeader,
		"X-Api-Token",
	);
	assert.equal(catalog.find((e) => e.id === "bad").tokenHeader, undefined);
	const next = edition.applyCatalogToMcpConfig(
		{},
		catalog,
		new Set(["platform", "plain", "oauth", "bad"]),
	);
	assert.deepEqual(next.mcpServers["catalog-platform"], {
		url: "https://api.example/mcp/platform-management",
		tokenHeader: "X-Api-Token",
	});
	assert.deepEqual(next.mcpServers["catalog-plain"], {
		url: "https://plain.example/mcp",
	});
	assert.deepEqual(next.mcpServers["catalog-oauth"], {
		url: "https://oauth.example/mcp",
	});
	assert.deepEqual(next.mcpServers["catalog-bad"], {
		url: "https://bad.example/mcp",
	});
});

test("on-by-default entries switch on once, then the user's choice stays", () => {
	const catalog = edition.parseCatalog([
		{ id: "a", url: "https://a.example", defaultEnabled: true },
		{ id: "b", url: "https://b.example" },
	]);
	const first = edition.initialEnabled(catalog, undefined, []);
	assert.deepEqual(first.enabled, ["a"]);
	// The user turns "a" off; it must not come back on the next refresh.
	const second = edition.initialEnabled(catalog, [], first.seen);
	assert.deepEqual(second.enabled, []);
});

test("the routing table becomes ordered, unique model preferences", () => {
	const table = {
		planning: ["sonnet-5", "sonnet-5", "opus-5"],
		implementation: ["haiku-5"],
		documentation: ["haiku-5"],
		exploration: ["haiku-5"],
	};
	assert.deepEqual(edition.routingTableToPreferences(table).planning, [
		{ family: "sonnet-5", weight: 1 },
		{ family: "opus-5", weight: 1 },
	]);
	assert.equal(
		edition.parsePolicy({ edition: "business", routingTable: { planning: [] } })
			.routingTable,
		null,
	);
	assert.equal(
		edition.parsePolicy({ edition: "business", routingTable: table })
			.routingTable.planning.length,
		3,
	);
});

test("work-log steps read in plain language", () => {
	assert.equal(edition.plainStepLabel("mcpTool"), "Using a connector");
	assert.equal(edition.plainStepLabel("somethingNew"), "Working");
});

test("the business shell hides the developer chrome and never names a model", () => {
	const settings = edition.BUSINESS_WORKBENCH_SETTINGS;
	assert.equal(settings["workbench.statusBar.visible"], true);
	assert.equal(settings["workbench.activityBar.location"], "hidden");
	// The bar is there for the version only: the window hides every other entry
	// while the activity bar is hidden.
	const statusbarModel = readFileSync(
		new URL(
			"../../../vendor/code-oss/src/vs/workbench/browser/parts/statusbar/statusbarModel.ts",
			import.meta.url,
		),
		"utf8",
	);
	assert.match(statusbarModel, /entry\.name === 'HitchQuill: version'/);
	const chat = readFileSync(
		new URL("../extension/src/chat.ts", import.meta.url),
		"utf8",
	);
	assert.match(
		chat,
		/isBusiness\(\)\s*\? '<span id="model-auto"[^']*>Auto<\/span>/,
	);
	const js = readFileSync(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	assert.match(js, /if \(BUSINESS\) \{[^}]*modelLabel\.textContent = "Auto"/s);
	const pkg = JSON.parse(
		readFileSync(new URL("../extension/package.json", import.meta.url), "utf8"),
	);
	const palette = pkg.contributes.menus.commandPalette;
	assert.match(
		palette.find((entry) => entry.command === "hitchquill.restartDaemon").when,
		/hitchquill\.edition != 'business'/,
	);
	assert.ok(
		pkg.contributes.keybindings.some(
			(k) => k.command === "hitchquill.businessMenu" && /business/.test(k.when),
		),
	);
});

test("task-type chains reach the daemon as their own preferences", () => {
	const table = {
		planning: ["a"],
		implementation: ["a"],
		documentation: ["a"],
		exploration: ["a"],
		presentation: ["opus-5", "sonnet-5"],
	};
	const preferences = edition.routingTableToPreferences(table);
	assert.deepEqual(Object.keys(preferences).sort(), [
		"documentation",
		"exploration",
		"implementation",
		"planning",
		"presentation",
	]);
	assert.equal(preferences.presentation[1].family, "sonnet-5");
	const policy = edition.parsePolicy({
		edition: "business",
		routingTable: { ...table, dashboard: [], script: ["x"] },
	});
	assert.deepEqual(policy.routingTable.script, ["x"]);
	assert.equal(policy.routingTable.dashboard, undefined);
});

test("a service the person already added is used, not connected a second time", () => {
	const catalog = edition.parseCatalog([
		{ id: "atlassian", url: "https://mcp.atlassian.com/v1/mcp" },
		{ id: "sg", url: "https://sg.example/.api/mcp/v1" },
		{ id: "wiki", url: "https://wiki.example/mcp" },
	]);
	const existing = {
		mcpServers: {
			// Same service, spelled differently: a trailing slash, no /v1.
			atlassian: { url: "https://mcp.atlassian.com/v1/mcp/" },
			sourcegraph: { url: "https://sg.example/.api/mcp" },
		},
	};
	const next = edition.applyCatalogToMcpConfig(
		existing,
		catalog,
		new Set(["atlassian", "sg", "wiki"]),
	);
	assert.deepEqual(Object.keys(next.mcpServers).sort(), [
		"atlassian",
		"catalog-wiki",
		"sourcegraph",
	]);
	assert.equal(
		edition.serverUrlKey("https://A.example/x/v2/"),
		edition.serverUrlKey("https://a.example/x"),
	);
});

test("a catalog connector's sign-in type is known by its server id, and only for catalog servers", () => {
	edition.rememberCatalogAuthTypes([
		{ id: "acme-platform", authType: "token" },
		{ id: "atlassian", authType: "oauth" },
	]);
	assert.equal(edition.catalogAuthTypeFor("catalog-acme-platform"), "token");
	assert.equal(edition.catalogAuthTypeFor("catalog-atlassian"), "oauth");
	// A server the person added has no catalog entry, whatever its name.
	assert.equal(edition.catalogAuthTypeFor("acme-platform"), undefined);
	// A connector removed from the catalog is forgotten.
	edition.rememberCatalogAuthTypes([{ id: "atlassian", authType: "oauth" }]);
	assert.equal(edition.catalogAuthTypeFor("catalog-acme-platform"), undefined);
});

test("a token connector says 'Token needed' and takes the token in its own row", () => {
	const root = (path) =>
		readFileSync(new URL(`../extension/${path}`, import.meta.url), "utf8");
	const library = root("media/library.js");
	assert.match(library, /function mcpStatus\(server, authType\)/);
	assert.match(library, /\? "Token rejected"\s*: "Token needed"/);
	assert.match(library, /: "Sign-in needed"/);
	// A token the server answered 401/403 to says so, in the row and when saved,
	// instead of repeating "MCP HTTP returned 401" as if nothing happened.
	assert.match(library, /returned 40\[13\]\\b/);
	assert.match(library, /did not accept that token/);
	assert.match(
		root("src/extension.ts"),
		/did not accept that token\. It was saved/,
	);
	// "Add token" opens a field in the row itself; "Change token" does the same
	// for a connector that is already connected; the menu action points there too.
	assert.match(
		library,
		/tokenRejected\(server\)\s*\? "Replace token"\s*: "Add token"/,
	);
	// What the server made of a saved token is said in the Library panel, where
	// it was pasted, not only in a message elsewhere.
	assert.match(root("src/library.ts"), /accepted the token and is connected/);
	assert.match(
		root("src/library.ts"),
		/did not accept that token\. It was saved/,
	);
	assert.match(
		library,
		/button\("Change token", \(\) => openTokenField\(server\.id\)/,
	);
	assert.match(library, /run: \(\) => openTokenField\(server\.id\)/);
	assert.match(library, /extra: details\?\.tokenField/);
	assert.match(library, /mcpDetails\(server, entry\.authType\)/);
	// A password field, saved on Enter or Save, closed on Escape or Cancel, an
	// empty one refused in place, and the typed text kept across redraws.
	assert.match(library, /type: "password"/);
	assert.match(library, /event\.key === "Escape"/);
	assert.match(library, /Paste the token first/);
	assert.match(library, /act\("setMcpToken", \{ id, token \}\)/);
	assert.match(library, /tokenDraft = event\.target\.value/);
	// The page asks the host to save it; the host keeps it and reconnects.
	const host = root("src/library.ts");
	assert.match(host, /case "setMcpToken"/);
	assert.match(host, /message\.token\.length > 8192/);
	assert.match(host, /run\("hitchquill\.setMcpToken", id, message\.token\)/);
	const extension = root("src/extension.ts");
	assert.match(extension, /command\("hitchquill\.setMcpToken"/);
	assert.match(extension, /async function saveMcpToken\(/);
	// Asking a token connector to sign in with the browser asks for the token;
	// the automatic sign-in leaves it alone.
	assert.match(
		extension,
		/chosen === "Sign in with browser" &&\s*catalogAuthTypeFor\(selected\.server\.id\) === "token"\s*\? "Set bearer token"/,
	);
	assert.match(extension, /catalogAuthTypeFor\(id\) === "token" \|\|/);
	// A connector's header reaches the daemon when the server is registered.
	assert.match(
		extension,
		/tokenHeader:\s*transport\.type === "stdio" \? undefined : server\.tokenHeader/,
	);
});

test("HitchQuill's activity bar items are drawn at the size of the built-in ones and come first", () => {
	for (const name of ["activity", "activity-grid", "activity-library"]) {
		const svg = readFileSync(
			new URL(`../extension/media/${name}.svg`, import.meta.url),
			"utf8",
		);
		// The drawing fills its box, like the built-in icons; a wide empty margin
		// made these three look half the size.
		assert.match(svg, /viewBox="0 0 16 16"/);
	}
	const views = readFileSync(
		new URL(
			"../../../vendor/code-oss/src/vs/workbench/api/browser/viewsExtensionPoint.ts",
			import.meta.url,
		),
		"utf8",
	);
	assert.match(views, /'hitchquill-dev\.hitchquill'/);
	assert.match(views, /hitchquillFirst \? hitchquillOrder\+\+ : order\+\+/);
});

test("a pre-registered OAuth app is carried into the user's MCP config", () => {
	const catalog = edition.parseCatalog([
		{
			id: "slack",
			url: "https://mcp.slack.com/mcp",
			authType: "oauth",
			oauthClientId: "123.456",
			oauthAuthorizationUrl: "https://slack.com/oauth/v2_user/authorize",
			oauthTokenUrl: "https://slack.com/api/oauth.v2.user.access",
			oauthScopes: ["search:read.public", "users:read"],
			oauthRedirectUri: "http://localhost:53682/callback",
		},
		// Incomplete: no token URL, so none of it is applied.
		{
			id: "half",
			url: "https://half.example/mcp",
			authType: "oauth",
			oauthClientId: "x",
			oauthAuthorizationUrl: "https://half.example/authorize",
		},
	]);
	const next = edition.applyCatalogToMcpConfig(
		{},
		catalog,
		new Set(["slack", "half"]),
	);
	assert.deepEqual(next.mcpServers["catalog-slack"], {
		url: "https://mcp.slack.com/mcp",
		oauthClientId: "123.456",
		oauthAuthorizationUrl: "https://slack.com/oauth/v2_user/authorize",
		oauthTokenUrl: "https://slack.com/api/oauth.v2.user.access",
		oauthScopes: ["search:read.public", "users:read"],
		oauthRedirectUri: "http://localhost:53682/callback",
	});
	assert.deepEqual(next.mcpServers["catalog-half"], {
		url: "https://half.example/mcp",
	});
});

test("suggested memory is off for business users unless the server turns it on", () => {
	assert.equal(
		edition.parsePolicy({ edition: "business" }).learnedMemory,
		false,
	);
	assert.equal(
		edition.parsePolicy({ edition: "business", learnedMemory: true })
			.learnedMemory,
		true,
	);
	assert.equal(
		edition.parsePolicy({ edition: "developer" }).learnedMemory,
		true,
	);
	assert.equal(
		edition.parsePolicy({ edition: "developer", learnedMemory: false })
			.learnedMemory,
		false,
	);
	assert.equal(edition.parsePolicy(undefined).learnedMemory, true);
});

test("leaving the app layout with no saved originals resets only its own values", () => {
	const settings = {
		"workbench.editor.showTabs": "none",
		"workbench.hitchquill.shell": true,
		// The person's own choice, not the app layout's value: kept.
		"workbench.startupEditor": "welcomePage",
	};
	const back = edition.appLayoutLeftovers((key) => settings[key]);
	assert.equal(back["workbench.editor.showTabs"], null);
	assert.equal(back["workbench.hitchquill.shell"], null);
	assert.ok(!("workbench.startupEditor" in back));
	// A classic window that never had the app layout: nothing to reset.
	assert.deepEqual(
		edition.appLayoutLeftovers(() => undefined),
		{},
	);
	// Settings the developer view keeps as its own are never reset.
	const own = Object.keys(edition.BUSINESS_WORKBENCH_SETTINGS)[0];
	const all = (key) => edition.BUSINESS_WORKBENCH_SETTINGS[key];
	assert.ok(!(own in edition.appLayoutLeftovers(all, new Set([own]))));
});
