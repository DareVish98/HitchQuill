import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("MCP setup defaults to global config and repo definitions override it", async () => {
	const [extension, provider] = await Promise.all([
		readFile(new URL("../extension/src/extension.ts", import.meta.url), "utf8"),
		readFile(
			new URL("../../agent-daemon/src/provider.ts", import.meta.url),
			"utf8",
		),
	]);
	// The add form offers a global scope first, applying to every repository.
	assert.match(
		extension,
		/label: "Global",\s*description: "all HitchQuill repositories"/,
	);
	// ~/.hitchquill/mcp.json, relocated by HITCHQUILL_STATE_HOME for isolated profiles.
	assert.match(
		extension,
		/join\(\s*process\.env\.HITCHQUILL_STATE_HOME \?\? homedir\(\),\s*"\.hitchquill",\s*"mcp\.json",?\s*\)/,
	);
	assert.match(extension, /watchFile\(globalPath/);
	assert.match(extension, /if \(!daemon\.running\) return;/);
	assert.match(extension, /if \(status === "connected"\) \{/);
	assert.match(extension, /deliveredTokens\.clear\(\);\s*sync\(true\)/);
	assert.match(extension, /if \(pendingReset\) managed\.clear\(\)/);
	assert.match(extension, /desired\.set\(id, \{ server, uri, scope \}\)/);
	assert.match(extension, /scope: "user" as const/);
	assert.match(
		extension,
		/installMcpJsonSync\(extensionContext, client, output, \[repoRoot\]\)/,
	);
	assert.match(
		extension,
		/workspaceRoots = workspaceRoots\.filter\(\(root\) => root !== homedir\(\)\)/,
	);
	// The agent is told to put MCP JSON in the global file, and to use the
	// repository's only when the user wants a repository-specific server.
	assert.match(provider, /merge it into ~\/\.hitchquill\/mcp\.json/);
	assert.match(
		provider,
		/\.vscode\/mcp\.json only when they want a repository-specific/,
	);
});

test("MCPs are browsable and manageable from Library", async () => {
	const [manifest, extension, tree, library, view] = await Promise.all([
		readFile(new URL("../extension/package.json", import.meta.url), "utf8"),
		readFile(new URL("../extension/src/extension.ts", import.meta.url), "utf8"),
		readFile(new URL("../extension/src/mcps.ts", import.meta.url), "utf8"),
		readFile(new URL("../extension/src/library.ts", import.meta.url), "utf8"),
		readFile(new URL("../extension/media/library.js", import.meta.url), "utf8"),
	]);
	// The MCPs sidebar tree moved into Library → MCPs.
	assert.doesNotMatch(manifest, /"id": "hitchquill\.mcps"/);
	assert.match(manifest, /"command": "hitchquill\.refreshMcps"/);
	assert.match(library, /servers: deps\.mcps\.list\(\)/);
	assert.match(library, /run\("hitchquill\.manageMcp", id, action\)/);
	assert.match(library, /run\("hitchquill\.manageMcp", "__add__"\)/);
	assert.match(
		extension,
		/"hitchquill\.manageMcp", async \(serverId, action\)/,
	);
	assert.match(extension, /requestedAction \?\?/);
	for (const action of [
		"Inspect tools",
		"Edit server",
		"Open MCP JSON",
		"Sign in with browser",
		"Set bearer token",
		"Restart",
		"Reconnect",
		"Remove server",
	]) {
		// The token action opens a field in the connector's own row, not a dialog.
		if (action === "Set bearer token")
			assert.match(view, /run: \(\) => openTokenField\(server\.id\)/);
		// Restart, Reconnect and browser sign-in answer at once: the row shows
		// "Connecting…" before the host is asked (startConnecting).
		else if (["Restart", "Reconnect", "Sign in with browser"].includes(action))
			assert.match(view, new RegExp(`startConnecting\\([^)]*"${action}"\\)`));
		else assert.match(view, new RegExp(`manage\\("${action}"\\)`));
		assert.match(library, new RegExp(`"${action}"`));
	}
	assert.match(view, /manage\(next \? "Enable" : "Disable"\)/);
	assert.match(tree, /this\.daemon\.listMcp\(\)/);
	assert.match(tree, /parent\.server\.health\?\.tools/);
	assert.match(tree, /TreeItemCollapsibleState\.Collapsed/);
	assert.match(tree, /Edit and manage server/);
	assert.match(extension, /"Edit server"/);
	assert.match(extension, /"Remove server"/);
	assert.match(extension, /delete config\.mcpServers\[selected\.server\.id\]/);
	assert.match(tree, /"hitchquill\.manageMcp"/);
});

test("Agents MCP customization discovers HitchQuill's global servers by default", async () => {
	const base = "../../../vendor/code-oss/src/vs/workbench/contrib";
	const [configuration, adapters, discovery, settings] = await Promise.all([
		readFile(
			new URL(`${base}/mcp/common/mcpConfiguration.ts`, import.meta.url),
			"utf8",
		),
		readFile(
			new URL(
				`${base}/mcp/common/discovery/nativeMcpDiscoveryAdapters.ts`,
				import.meta.url,
			),
			"utf8",
		),
		readFile(
			new URL(
				`${base}/mcp/common/discovery/nativeMcpDiscoveryAbstract.ts`,
				import.meta.url,
			),
			"utf8",
		),
		readFile(
			new URL(
				`${base}/chat/browser/chat.shared.contribution.ts`,
				import.meta.url,
			),
			"utf8",
		),
	]);
	assert.match(configuration, /HitchQuillGlobal = 'hitchquill-global'/);
	assert.match(
		adapters,
		/URI\.joinPath\(homedir, '\.hitchquill', 'mcp\.json'\)/,
	);
	assert.match(
		discovery,
		/createInstance\(HitchQuillGlobalMcpDiscoveryAdapter/,
	);
	assert.match(settings, /k === 'hitchquill-global'/);
});

test("MCP setup offers guided endpoints, secure tokens, and agent tool discovery", async () => {
	const [extension, server, oauth, request] = await Promise.all([
		readFile(new URL("../extension/src/extension.ts", import.meta.url), "utf8"),
		readFile(
			new URL("../../agent-daemon/src/server.ts", import.meta.url),
			"utf8",
		),
		readFile(new URL("../extension/src/mcpOAuth.ts", import.meta.url), "utf8"),
		readFile(
			new URL("../extension/src/mcpOAuthRequest.ts", import.meta.url),
			"utf8",
		),
	]);
	// One form with remote and local kinds, whose fields follow the choice.
	assert.match(
		extension,
		/label: "Remote",\s*description: "an HTTPS endpoint"/,
	);
	assert.match(
		extension,
		/label: "Local",\s*description: "a command and its arguments"/,
	);
	assert.match(extension, /showWhen: \{ field: "type", equals: "remote" \}/);
	assert.match(extension, /Set bearer token/);
	assert.match(extension, /Sign in with browser/);
	assert.match(
		extension,
		/appSecrets\(context\)\.store\(\s*`hitchquill\.mcp\.token/,
	);
	assert.match(oauth, /code_challenge_method", "S256"/);
	assert.match(oauth, /oauth-protected-resource|resource_metadata/);
	assert.match(oauth, /new URL\(resource\.origin\)/);
	assert.match(oauth, /function requestedScopes\(/);
	assert.match(oauth, /challenge\?\.match\(\/\\bscope=/);
	assert.match(oauth, /addMcpAuthorizationParameters\(/);
	assert.doesNotMatch(request, /searchParams\.set\("audience"/);
	assert.match(request, /scopes\.includes\("offline_access"\)/);
	assert.match(request, /searchParams\.set\("prompt", "consent"\)/);
	assert.match(oauth, /secrets\.store\(key\(id\)/);
	assert.match(
		extension,
		/oauthTokenRef: transport\.type === "stdio" \? undefined : id/,
	);
	assert.match(server, /case "mcp\/set-token"/);
	assert.match(server, /this\.mcpToolContext\(\)/);
});

test("expired MCP authentication refreshes or starts one guarded browser sign-in automatically", async () => {
	const extension = await readFile(
		new URL("../extension/src/extension.ts", import.meta.url),
		"utf8",
	);
	assert.match(extension, /automaticMcpSignIns\.has\(key\)/);
	// One automatic browser sign-in per server and session, not a timed retry.
	assert.match(extension, /automaticMcpSignInAttempts\.has\(key\)/);
	assert.match(extension, /health\.state === "auth-required"/);
	assert.match(
		extension,
		/mcpOAuthTokenStatus\(\s*id,\s*appSecrets\(context\),\s*server\.url,\s*true,?\s*\)/,
	);
	assert.match(extension, /recoverMcpAuthentication\(/);
	assert.match(extension, /signInMcpOAuth\(/);
	assert.match(
		extension,
		/daemon\.setMcpState\(\{ id, action: "reconnect" \}\)/,
	);
	assert.match(
		extension,
		/appSecrets\(context\)\.get\(`hitchquill\.mcp\.token\.\$\{id\}`\)/,
	);
});

test("subagent delegation runs in the background and avoids blocking issue lookups", async () => {
	const [provider, server, agents, protocol] = await Promise.all([
		readFile(
			new URL("../../agent-daemon/src/provider.ts", import.meta.url),
			"utf8",
		),
		readFile(
			new URL("../../agent-daemon/src/server.ts", import.meta.url),
			"utf8",
		),
		readFile(
			new URL("../../../packages/core/src/agents.ts", import.meta.url),
			"utf8",
		),
		readFile(
			new URL("../../../packages/protocol/src/index.ts", import.meta.url),
			"utf8",
		),
	]);
	assert.match(
		provider,
		/Do not delegate an issue\/document read or an authentication retry/,
	);
	assert.match(provider, /Every worker runs in the background/);
	assert.match(
		provider,
		/required: \[\s*"description",\s*"subagent_type",\s*"prompt",\s*"run_in_background",?\s*\]/,
	);
	assert.match(provider, /runInBackground: args\.run_in_background === true/);
	assert.match(server, /runInBackground: args\.run_in_background === true/);
	assert.match(
		protocol,
		/tool: z\.literal\("task"\)[\s\S]*?runInBackground: z\.boolean\(\)\.default\(false\)/,
	);
	assert.match(
		server,
		/Do not treat unauthenticated HTTP responses as evidence/,
	);
	assert.match(
		agents,
		/id: "general-purpose"[\s\S]*?tools: \["read", "search", "process", "mcp"\]/,
	);
	assert.match(
		agents,
		/id: "explore"[\s\S]*?tools: \["read", "search", "process"\]/,
	);
});
