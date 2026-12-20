import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const [
	tree,
	extension,
	manifest,
	sessionsProvider,
	canvasesAction,
	sessionsBridge,
	library,
	libraryView,
] = await Promise.all([
	readFile(new URL("../extension/src/canvases.ts", import.meta.url), "utf8"),
	readFile(new URL("../extension/src/extension.ts", import.meta.url), "utf8"),
	readFile(new URL("../extension/package.json", import.meta.url), "utf8"),
	readFile(
		new URL(
			"../../../vendor/code-oss/src/vs/sessions/contrib/providers/hitchquill/browser/hitchquillSessionsProvider.ts",
			import.meta.url,
		),
		"utf8",
	),
	readFile(
		new URL(
			"../../../vendor/code-oss/src/vs/sessions/contrib/providers/hitchquill/browser/hitchquillCanvasesAction.ts",
			import.meta.url,
		),
		"utf8",
	),
	readFile(
		new URL("../extension/src/hitchquillSessionsBridge.ts", import.meta.url),
		"utf8",
	),
	readFile(new URL("../extension/src/library.ts", import.meta.url), "utf8"),
	readFile(new URL("../extension/media/library.js", import.meta.url), "utf8"),
]);

test("Library exposes a live repo and folder canvas browser", () => {
	// The Canvases sidebar tree moved into Library → Canvases & artifacts.
	assert.doesNotMatch(manifest, /"id": "hitchquill\.canvases"/);
	assert.match(manifest, /"command": "hitchquill\.refreshCanvases"/);
	assert.match(manifest, /"command": "hitchquill\.openLibrary"/);
	assert.match(extension, /new CanvasesTree\(output\)/);
	assert.match(
		extension,
		/const libraryDeps: LibraryDependencies = \{[\s\S]*canvases,/,
	);
	assert.match(library, /repos: deps\.canvases\.snapshot\(\)/);
	assert.match(library, /deps\.canvases\.refresh\(\)/);
	assert.match(
		library,
		/run\("hitchquill\.openCanvas", message\.path, message\.repoRoot\)/,
	);
	assert.match(
		libraryView,
		/act\("openCanvas", \{\s*path: canvas\.path,\s*repoRoot: canvas\.repoRoot,?\s*\}\)/,
	);
	assert.match(libraryView, /Workspace canvases/);
	assert.match(tree, /discoverCandidateRepoRoots\(\)/);
	assert.match(tree, /"\*\*\/\*\.canvas\.\{tsx,html,htm\}"/);
	assert.match(tree, /fileName\.replace\(\/\\\.canvas\\\.\(\?:tsx\|html\?\)/);
	assert.match(sessionsBridge, /"\*\*\/\*\.canvas\.\{tsx,html,htm\}"/);
	assert.match(tree, /kind: "folder"/);
	assert.match(tree, /command: "hitchquill\.openCanvas"/);
	assert.match(tree, /arguments: \[node\.path, node\.repoRoot\]/);
	assert.match(tree, /createFileSystemWatcher/);
});

test("Agents window retries all-repo discovery and canvas browsing", () => {
	assert.match(sessionsProvider, /discoveryTick\+\+ % 4 === 0/);
	assert.match(sessionsProvider, /this\._refreshAllInFlight/);
	assert.match(sessionsProvider, /this\._doRefreshAll\(\)\.finally/);
	assert.match(
		canvasesAction,
		/HitchQuillSessionsBridgeExtensionCommand\.DiscoverRepos/,
	);
	assert.match(canvasesAction, /new Set\(\[/);
	assert.match(canvasesAction, /USAGE_ITEM/);
	assert.match(canvasesAction, /executeCommand\('hitchquill\.openUsage'\)/);
});

test("Agents window lists lightweight summaries before hydrating chat history", () => {
	assert.match(sessionsBridge, /client\.listSessionSummaries\(/);
	assert.match(sessionsBridge, /hasCurrentSessionStore\(repoRoot\)/);
	assert.match(
		sessionsProvider,
		/this\._repoRefreshesInFlight\.get\(repoRoot\)/,
	);
	assert.match(sessionsProvider, /this\._pendingHistoryLoads\.push/);
	assert.match(
		sessionsProvider,
		/this\._onDidChangeSessions\.fire\(\{ added, removed, changed \}\);\s*\}\s*this\._loadPendingHistories\(\)/,
	);
});
