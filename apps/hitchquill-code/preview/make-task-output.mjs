// Builds preview/task-output.html: the real renderTaskOutputHtml (sub-agent
// "Task output" tab) with fixture steps, themed like the app. Dev only.
// Run from this folder: node make-task-output.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { transformSync } from "esbuild";

// The tab's renderer is a self-contained block of extension.ts (escapeHtml
// through renderTaskOutputHtml): cut it out so no vscode import is needed.
const lines = readFileSync("../extension/src/extension.ts", "utf8").split("\n");
const start = lines.findIndex((line) =>
	line.startsWith("function escapeHtml("),
);
let end = lines.findIndex((line) =>
	line.startsWith("function renderTaskOutputHtml("),
);
while (lines[end] !== "}") end++;
const code = transformSync(
	`${lines.slice(start, end + 1).join("\n")}\nreturn { renderTaskOutputHtml };`,
	{ loader: "ts" },
).code;
const { renderTaskOutputHtml } = new Function(code)();
const step = (message) => ({ kind: "progress", message });
const think = (message) => ({ kind: "thinking", message });
const html = renderTaskOutputHtml({
	title: "Beacon: streaming CSV export",
	objective:
		"Add the streaming CSV export to the Beacon reports API, following /tmp/report_export_contract.md.",
	model: "databricks-claude-sonnet-5-5",
	definitionId: "general-purpose",
	live: true,
	status: "running",
	createdAt: new Date(Date.now() - 26 * 60_000).toISOString(),
	tokensUsed: 412_000,
	tokenBudget: 600_000,
	costUsd: 5.63,
	modelCalls: 101,
	entries: [
		think(
			"I need middleware to access page context, but the standard middleware inputs don't include it.",
		),
		step("Running run: grep -rn pageContext apps/"),
		step("Finished run: grep -rn pageContext apps/::12 matches"),
		step("Running readFile: apps/beacon/runtime.py"),
		step("Finished readFile: apps/beacon/runtime.py::ok"),
		think("Reading is capped at 500 lines, which should be fine."),
		step("Running searchReplace: apps/beacon/page_queries.py"),
		step("Finished searchReplace: apps/beacon/page_queries.py::edited"),
		step("Running readFile: apps/beacon/index.tsv"),
	],
});
// Same theme variables and webview API stub the other preview pages use.
writeFileSync(
	"task-output.html",
	html.replace(
		"<head>",
		'<head><link rel="stylesheet" href="preview-theme.css"><script src="vscode-stub.js"></script>',
	),
);
console.log("wrote preview/task-output.html");
