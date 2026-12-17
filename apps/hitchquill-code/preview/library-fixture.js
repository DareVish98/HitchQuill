// Fixture for preview/library.html: the shapes src/library.ts posts.
// Open with ?tab=skills|usage|… to start on a tab; &empty=1 shows empty states;
// &expired=1 shows an expired Databricks sign-in on Usage.
const params = new URLSearchParams(location.search);
const tab = params.get("tab") ?? "skills";
const emptyMode = params.has("empty");
const hour = 3_600_000;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const home = "/Users/jane";

const skill = (folder, name, description, extra = {}) => ({
	id: name,
	name,
	description,
	path: `${home}/.hitchquill/skills/${folder}/SKILL.md`,
	scope: "user",
	version: "1.0.0",
	enabled: true,
	trusted: true,
	dependencies: [],
	status: "ready",
	diagnostics: [],
	source: "~/.hitchquill/skills",
	sourceRoot: "~/.hitchquill/skills",
	alsoInClaude: true,
	...extra,
});

const skills = {
	daemonRunning: true,
	skills: emptyMode
		? []
		: [
				skill(
					"friendly",
					"friendly",
					"Approachable, intuitive design with rounded elements, ample whitespace, and soft pastel color palettes.",
				),
				skill(
					"redesign-skill",
					"redesign-existing-projects",
					"Upgrades existing websites and apps to premium quality. Audits current design, identifies generic AI patterns, and applies high-end design standards without breaking functionality.",
				),
				skill(
					"refined",
					"refined",
					"Carefully curated, modern minimal style with elegant serif typography and understated, sophisticated palettes.",
				),
				skill(
					"soft-skill",
					"high-end-visual-design",
					"Teaches the AI to design like a high-end agency: fonts, spacing, card structures and motion that make a site feel expensive.",
					{ enabled: false, status: "disabled" },
				),
				skill(
					"taste-skill",
					"design-taste-frontend",
					"tasteskill v2, the anti-slop frontend skill. Art direction for websites distilled from 247 curated gallery sites.",
				),
				...[
					[
						"agent-benchmark",
						"Run an agent benchmark to evaluate response quality (single-turn parquet or multi-turn sessions). Use when the user asks to benchmark, evaluate, or score any agent, run a benchmark, or compare agents.",
					],
					[
						"agent-feature-docs",
						"Document an agent feature end to end. Use when the user asks for feature docs, a changelog entry or a how-to for an agent.",
					],
					[
						"search-v2-feedback-fixtures",
						"Master workflow for turning Search API v2 user feedback traces into reviewed benchmark cases and sanitized GraphQL fixture snapshots. Use when the task is to select feedback traces, extract cases or build fixtures.",
					],
				].map(([name, description]) =>
					skill(name, name, description, {
						trusted: false,
						status: "untrusted",
						source: ".claude/skills",
						alsoInClaude: false,
						diagnostics: ["skill trust has not been reviewed"],
					}),
				),
				skill(
					"web-design-guidelines",
					"web-design-guidelines",
					"Review UI code for Web Interface Guidelines compliance. Use when asked to review UI, check accessibility or audit design.",
					{ version: "1.0.0" },
				),
			],
};

const agents = {
	daemonRunning: true,
	runs: emptyMode
		? []
		: [
				{
					id: "r1",
					parentRunId: "p",
					definitionId: "verifier",
					objective:
						"Run the extension test suite and report failures with file and line",
					mode: "background",
					status: "waiting-approval",
					model: "gpt-5-6-sol",
					createdAt: ago(0.1 * hour),
				},
				{
					id: "r2",
					parentRunId: "p",
					definitionId: "explorer",
					objective: "Map every command that reveals a HitchQuill Tools view",
					mode: "background",
					status: "running",
					model: "gpt-5-6-luna",
					worktreePath: "/repo/.hitchquill/worktrees/explore-commands",
					createdAt: ago(0.3 * hour),
				},
				{
					id: "r3",
					parentRunId: "p",
					definitionId: "implementer",
					objective: "Add the Publish button to the canvas panel",
					mode: "background",
					status: "completed",
					model: "gpt-5-6-sol",
					result:
						"Added Publish with an inline confirm; canvas-security tests pass.",
					createdAt: ago(3 * hour),
				},
				{
					id: "rv0",
					parentRunId: "p",
					definitionId: "explore",
					objective:
						"You are reviewing GitLab MR !3201 in the Beacon repo (current workspace). The MR head is fetched locally as git ref `mr-3201`; the base is `origin/master`. Use `git diff origin/master...mr-3201 -- <path>` to read code. Do NOT edit files or run mutating commands.",
					mode: "background",
					status: "completed",
					model: "gpt-6-luna",
					result:
						"I'll first verify the checkout and enumerate the MR's changed paths, then inspect the scoped diffs and targeted tests without modifying anything.",
					createdAt: ago(3.0 * hour),
				},
				{
					id: "rv1",
					parentRunId: "p",
					definitionId: "explore",
					objective:
						"You are reviewing GitLab MR !3201 in the Beacon repo (current workspace). The MR head is fetched locally as git ref `mr-3201`; the base is `origin/master`. Use `git diff origin/master...mr-3201 -- <path>` to read code. Do NOT edit files or run mutating commands.",
					mode: "background",
					status: "completed",
					model: "gpt-6-luna",
					result:
						"I'll first verify the checkout and enumerate the MR's changed paths, then inspect the scoped diffs and targeted tests without modifying anything.",
					createdAt: ago(3.01 * hour),
				},
				{
					id: "rv2",
					parentRunId: "p",
					definitionId: "explore",
					objective:
						"You are reviewing GitLab MR !3201 in the Beacon repo (current workspace). The MR head is fetched locally as git ref `mr-3201`; the base is `origin/master`. Use `git diff origin/master...mr-3201 -- <path>` to read code. Do NOT edit files or run mutating commands.",
					mode: "background",
					status: "completed",
					model: "gpt-6-luna",
					result:
						"I'll first verify the checkout and enumerate the MR's changed paths, then inspect the scoped diffs and targeted tests without modifying anything.",
					createdAt: ago(3.02 * hour),
				},
				{
					id: "rv3",
					parentRunId: "p",
					definitionId: "explore",
					objective:
						"You are reviewing GitLab MR !3201 in the Beacon repo (current workspace). The MR head is fetched locally as git ref `mr-3201`; the base is `origin/master`. Use `git diff origin/master...mr-3201 -- <path>` to read code. Do NOT edit files or run mutating commands.",
					mode: "background",
					status: "completed",
					model: "gpt-6-luna",
					result:
						"I'll first verify the checkout and enumerate the MR's changed paths, then inspect the scoped diffs and targeted tests without modifying anything.",
					createdAt: ago(3.03 * hour),
				},
				{
					id: "sq1",
					parentRunId: "p",
					definitionId: "explore",
					objective:
						"Answer the user's side question about the work in progress in this chat, without changing anything and without interrupting the main agent. Reply directly to the user in a few sentences or bullets. Current request: You there? Recent steps (newest last): - readFile /private/tmp/web-app/ReportTable.tsx",
					mode: "background",
					status: "failed",
					error: "subagent cancelled",
					model: "sonnet-5-5",
					createdAt: ago(22 * hour),
				},
				{
					id: "r4",
					parentRunId: "p",
					definitionId: "implementer",
					objective: "Migrate usage tree to structured snapshot",
					mode: "foreground",
					status: "failed",
					error:
						"Typecheck failed: Property 'snapshot' is private in SessionTree.",
					createdAt: ago(26 * hour),
				},
			],
	definitions: [
		{
			id: "explorer",
			name: "Explorer",
			kind: "builtin",
			readOnly: true,
			instructions:
				"Read-only codebase search and summarisation. Never edits files.",
		},
		{
			id: "implementer",
			name: "Implementer",
			kind: "builtin",
			readOnly: false,
			instructions:
				"Makes focused code changes in an isolated worktree and reports a diff for review.",
		},
		{
			id: "verifier",
			name: "Verifier",
			kind: "builtin",
			readOnly: true,
			instructions: "Runs the affected checks and reports evidence.",
		},
	],
	custom: [
		{
			id: "repository-review",
			name: "Repository review",
			scope: "workspace",
			path: ".hitchquill/agents/repository-review.json",
		},
	],
	diagnostics: [],
};

const connectors = {
	edition: "developer",
	signedIn: true,
	daemonRunning: true,
	entries: emptyMode
		? []
		: [
				{
					id: "atlassian",
					kind: "mcp",
					name: "Jira and Confluence",
					description: "Search and read Jira issues and Confluence pages.",
					url: "https://mcp.atlassian.com/v1/mcp",
					authType: "oauth",
					defaultEnabled: true,
					enabled: true,
				},
				{
					id: "acme-platform",
					kind: "mcp",
					name: "Acme Platform",
					description: "Run GraphQL queries against the Acme platform.",
					url: "https://api.example.com/mcp/platform-management",
					authType: "token",
					tokenHeader: "X-Api-Token",
					defaultEnabled: false,
					enabled: true,
				},
				{
					id: "acme-platform-ext-sb",
					kind: "mcp",
					name: "Acme Platform (external sandbox)",
					description:
						"The same as Acme Platform, against the external sandbox.",
					url: "https://ext-api.sb.example.com/mcp/platform-management",
					authType: "token",
					tokenHeader: "X-Api-Token",
					defaultEnabled: false,
					enabled: true,
				},
				{
					id: "wiki",
					kind: "mcp",
					name: "Team wiki",
					description: "Read the team wiki.",
					url: "https://wiki.example/mcp",
					authType: "none",
					defaultEnabled: false,
					enabled: false,
				},
				{
					id: "brand",
					kind: "skill",
					name: "Acme brand formatting",
					description: "Colours, fonts and layouts for Acme documents.",
					url: "https://example.test/SKILL.md",
					authType: "none",
					defaultEnabled: false,
					enabled: true,
				},
			],
	servers: emptyMode
		? []
		: [
				{
					id: "atlassian",
					url: "https://mcp.atlassian.com/v1/mcp/",
					enabled: true,
					connected: false,
					state: "auth-required",
					tools: [],
					health: {
						state: "auth-required",
						lastError: "Token expired 2 hours ago.",
					},
					provenance: { scope: "user", path: `${home}/.hitchquill/mcp.json` },
				},
				{
					id: "catalog-acme-platform",
					url: "https://api.example.com/mcp/platform-management",
					enabled: true,
					connected: false,
					state: "auth-required",
					tools: [],
					health: {
						state: "auth-required",
						lastError: "MCP HTTP returned 401",
					},
					provenance: { scope: "user", path: `${home}/.hitchquill/mcp.json` },
				},
				{
					id: "catalog-acme-platform-ext-sb",
					url: "https://ext-api.sb.example.com/mcp/platform-management",
					enabled: true,
					connected: true,
					state: "healthy",
					tools: [
						"ask_platform_assistant",
						"search_knowledge_base",
						"execute_proposal",
					],
					health: { state: "healthy" },
					provenance: { scope: "user", path: `${home}/.hitchquill/mcp.json` },
				},
				{
					id: "sourcegraph",
					url: "https://sourcegraph.example.com/.api/mcp",
					enabled: true,
					connected: true,
					state: "healthy",
					tools: [
						"sg_commit_search",
						"sg_compare_revisions",
						"sg_deepsearch_read",
						"sg_diff_search",
						"sg_find_references",
						"sg_go_to_definition",
						"sg_keyword_search",
						"sg_list_files",
						"sg_list_repos",
						"sg_nls_search",
						"sg_read_file",
					],
					health: { state: "healthy" },
					provenance: { scope: "user", path: `${home}/.hitchquill/mcp.json` },
				},
			],
};

const canvases = {
	repos: emptyMode
		? []
		: [
				{
					kind: "repo",
					label: "sample-app",
					repoRoot: `${home}/src/sample-app`,
					children: [
						{
							kind: "canvas",
							label: "help-feedback-compact",
							repoRoot: `${home}/src/sample-app`,
							path: ".hitchquill/mr2519/canvases/help-feedback-compact.canvas.tsx",
						},
						{
							kind: "canvas",
							label: "help-feedback-review",
							repoRoot: `${home}/src/sample-app`,
							path: ".hitchquill/mr2519/canvases/help-feedback-review.canvas.tsx",
						},
						{
							kind: "canvas",
							label: "help-feedback-compact",
							repoRoot: `${home}/src/sample-app`,
							path: "artifacts/mr2772-review/canvases/help-feedback-compact.canvas.tsx",
						},
						{
							kind: "canvas",
							label: "help-feedback-review",
							repoRoot: `${home}/src/sample-app`,
							path: "artifacts/mr2772-review/canvases/help-feedback-review.canvas.tsx",
						},
						{
							kind: "canvas",
							label: "help-feedback-compact",
							repoRoot: `${home}/src/sample-app`,
							path: "effective-opener-worktree/canvases/help-feedback-compact.canvas.tsx",
						},
						{
							kind: "canvas",
							label: "help-feedback-review",
							repoRoot: `${home}/src/sample-app`,
							path: "effective-opener-worktree/canvases/help-feedback-review.canvas.tsx",
						},
						{
							kind: "canvas",
							label: "help-feedback-compact",
							repoRoot: `${home}/src/sample-app`,
							path: "mr2873-worktree/canvases/help-feedback-compact.canvas.tsx",
						},
						{
							kind: "canvas",
							label: "help-feedback-review",
							repoRoot: `${home}/src/sample-app`,
							path: "mr2873-worktree/canvases/help-feedback-review.canvas.tsx",
						},
						{
							kind: "canvas",
							label: "help-feedback-compact",
							repoRoot: `${home}/src/sample-app`,
							path: "canvases/help-feedback-compact.canvas.tsx",
						},
						{
							kind: "folder",
							label: "artifacts",
							repoRoot: `${home}/src/sample-app`,
							relativePath: "artifacts",
							children: [
								{
									kind: "canvas",
									label: "quick-replies-status",
									repoRoot: `${home}/src/sample-app`,
									path: "artifacts/quick-replies-status.canvas.html",
								},
								{
									kind: "canvas",
									label: "token-budget",
									repoRoot: `${home}/src/sample-app`,
									path: "artifacts/token-budget.canvas.tsx",
								},
							],
						},
						{
							kind: "folder",
							label: ".claude",
							repoRoot: `${home}/src/sample-app`,
							relativePath: ".claude",
							children: [
								{
									kind: "canvas",
									label: "help-feedback-compact",
									repoRoot: `${home}/src/sample-app`,
									path: ".claude/worktrees/review-mr2973/canvases/help-feedback-compact.canvas.tsx",
								},
							],
						},
						{
							kind: "folder",
							label: ".claude",
							repoRoot: `${home}/src/sample-app`,
							relativePath: ".claude",
							children: [
								{
									kind: "canvas",
									label: "help-feedback-compact",
									repoRoot: `${home}/src/sample-app`,
									path: ".claude/worktrees/review-pr1873/canvases/help-feedback-compact.canvas.tsx",
								},
							],
						},
						{
							kind: "folder",
							label: ".claude",
							repoRoot: `${home}/src/sample-app`,
							relativePath: ".claude",
							children: [
								{
									kind: "canvas",
									label: "help-feedback-compact",
									repoRoot: `${home}/src/sample-app`,
									path: ".claude/worktrees/review-spiking/canvases/help-feedback-compact.canvas.tsx",
								},
							],
						},
					],
				},
				{
					kind: "repo",
					label: "Beacon",
					repoRoot: `${home}/src/Beacon`,
					children: [
						{
							kind: "canvas",
							label: "alert-routing",
							repoRoot: `${home}/src/Beacon`,
							path: "docs/alert-routing.canvas.html",
						},
					],
				},
			],
	artifacts: emptyMode
		? []
		: [
				{
					id: "aB3xY9kq",
					url: "https://hitchquill.example.com/a/aB3xY9kq",
					title: "Quick replies status",
					version: 3,
					visibility: "private",
					updatedAt: ago(2 * hour),
					path: "artifacts/quick-replies-status.canvas.html",
				},
				{
					id: "Qm7Lr2pz",
					url: "https://hitchquill.example.com/a/Qm7Lr2pz",
					title: "Q4 inference spend review",
					version: 1,
					visibility: "org",
					updatedAt: ago(5 * 24 * hour),
				},
			],
	artifactsSupported: true,
	publishSupported: true,
	serverUrl: "https://hitchquill.example.com",
	defaultServerUrl: "https://hitchquill.example.com",
	auth: {
		signedIn: !params.has("signedout"),
		expiresAt: new Date(Date.now() + 6 * hour).toISOString(),
	},
};

// Usage comes from the real UsageTree over synthetic chats shaped like heavy
// agent use; regenerate with preview/make-library-usage-fixture.mjs.
const usage = emptyMode
	? { state: "ready", issues: [], months: [], nodes: [] }
	: await fetch(new URL("./library-usage-data.json", import.meta.url)).then(
			(response) => response.json(),
		);
// The generated data predates "This month"; stand in the past 30 days for it.
if (usage.ranges && !usage.ranges.month && usage.ranges["30d"])
	usage.ranges.month = { ...usage.ranges["30d"], range: "month" };
// The server counts a little more than this computer shows (&noserver=1 hides
// the line): another computer, or chats removed before they were kept.
if (usage.ranges && !params.has("noserver")) {
	// Cloud task runs the server counts; &nocloud=1 leaves them out.
	if (!params.has("nocloud"))
		usage.serverCloud = Object.fromEntries(
			Object.entries(usage.ranges).map(([range, summary]) => [
				range,
				{ costUsd: summary.totals.costUsd * 0.6, runs: 40 },
			]),
		);
	usage.serverTotals = Object.fromEntries(
		Object.entries(usage.ranges).map(([range, summary]) => [
			range,
			(summary.totals.costUsd + (usage.serverCloud?.[range]?.costUsd ?? 0)) *
				1.1 +
				5,
		]),
	);
}
// &expired=1: the Databricks sign-in expired, so rate lookups fail.
// The cost-killer rows show per-call growth, a comparison with a typical turn
// and advice; the generated data predates them, so add plausible ones here.
for (const range of Object.values(usage.ranges ?? {}))
	for (const [kindName, rows] of Object.entries(range?.killers ?? {}))
		if (kindName !== "calls")
			rows.slice(0, 3).forEach((row, rank) => {
				const calls = Math.max(row.calls, 3);
				row.growth = Array.from(
					{ length: Math.min(calls, 40) },
					(_, index) => ({
						added: index === 7 ? 96_000 : 8_000 + ((index * 3_137) % 9_000),
						costUsd: 0.05 + (index % 5) * 0.02,
					}),
				);
				row.versusTypical = rank === 0 ? 3.4 : 2.1;
				row.longWriteTokens = Math.round((row.tokens?.cacheWrite ?? 0) * 0.8);
				row.advice = [
					"Cache writes pay for each new token once. Call 8 added 96K tokens (the rest averaged 11K). A large file or command output is the usual cause; asking for a narrower read or search avoids it.",
					"80% of the cache writes used the 1-hour lifetime, billed at 2× input instead of 1.25×. HitchQuill now writes the recent part of a quick back-and-forth chat with the 5-minute lifetime.",
				];
			});
if (params.has("expired")) usage.databricksSignInNeeded = true;
if (params.has("expired"))
	usage.issues.unshift({
		id: "pricing-error",
		label: "Databricks rate lookup unavailable",
		description: "Some estimates may be missing",
		tooltip:
			'Databricks sign-in expired. Run "Sign in with Databricks" and retry. (400)',
		icon: "warning",
	});

const activity = {
	approvals: emptyMode
		? []
		: [
				{
					requestId: "q1",
					sessionId: "s1",
					runId: "r1",
					effect: "network",
					reason:
						"Push the reviewed branch so the merge request can be opened.",
					command: "git",
					args: ["push", "origin", "claude/hitchquill-skills-redesign"],
					permissionMode: "review",
					permissionSource: "workspace",
					createdAt: ago(0.05 * hour),
				},
			],
	tasks: emptyMode
		? []
		: [
				{
					id: "s1",
					label: "HitchQuill redesign: Library and Usage",
					state: "running",
					kind: "session",
					children: [
						{
							id: "t1",
							label: "Explore view registrations",
							detail: "Found 9 tree views in extension.ts",
							state: "complete",
							kind: "task",
							children: [],
						},
						{
							id: "t2",
							label: "Write library.ts",
							detail: "Drafting the singleton panel",
							state: "running",
							kind: "task",
							children: [],
						},
					],
				},
			],
	processes: emptyMode
		? []
		: [
				{
					id: "p1",
					title: "npm run dev",
					status: "running",
					command: "npm",
					args: ["run", "dev"],
					owner: "agent",
				},
				{
					id: "p2",
					title: "zsh · test output",
					status: "exited",
					owner: "user",
				},
			],
};

const history = {
	foldersAvailable: true,
	query: "",
	roots: emptyMode
		? []
		: [
				{
					kind: "folder",
					id: "f1",
					title: "Redesign",
					children: [
						{
							kind: "session",
							id: "s1",
							title: "HitchQuill redesign: Library and Usage",
							updatedAt: ago(0.2 * hour),
							messages: 42,
							model: "gpt-5-6-sol",
							mode: "agent",
							children: [
								{
									kind: "session",
									id: "s1b",
									title: "Side chat · canvas publish",
									updatedAt: ago(1 * hour),
									messages: 6,
									sideChat: true,
									fork: true,
									children: [],
								},
							],
						},
					],
				},
				{
					kind: "session",
					id: "s2",
					title: "Quick Replies Epic Summary",
					updatedAt: ago(2 * hour),
					messages: 18,
					model: "gpt-5-6-luna",
					mode: "agent",
					children: [],
				},
				{
					kind: "session",
					id: "s3",
					title: "Investigate flaky usage reconciliation",
					updatedAt: ago(30 * hour),
					messages: 11,
					interrupted: true,
					children: [],
				},
			],
};

const tp = window.hitchquillPreview;
tp.emit({ type: "tab", tab });
tp.emit({ type: "signedIn", value: !params.has("signedout") });
for (const [section, data] of Object.entries({
	agents,
	skills,
	connectors,
	canvases,
	usage,
	activity,
	history,
}))
	tp.emit({ type: "data", section, data });
// Echo host behaviour for clicks so the preview stays interactive.
// The question Delete asks, as the host posts it (media/inline-confirm.mjs).
const deleteQuestion = {
	type: "inlineConfirm",
	id: "preview",
	title: "Delete “HitchQuill — Worth choosing. Built to be ours.”?",
	detail:
		"The link stops working for everyone it was shared with. Your local file is kept.",
	buttons: ["Delete Artifact"],
	tone: "warning",
};
window.addEventListener("hitchquill-preview-post", (event) => {
	const message = event.detail;
	if (message.type === "action" && message.action === "copyArtifact")
		tp.emit({ type: "notice", text: "Link copied." });
	if (message.type === "action" && message.action === "deleteArtifact")
		tp.emit(deleteQuestion);
	if (message.type === "action" && message.action === "signOut")
		tp.emit({
			type: "inlineConfirm",
			id: "preview-signout",
			title: "Sign out of HitchQuill?",
			detail:
				"Your chats and files stay on this computer. You will need to sign in again to use HitchQuill's models, usage and connectors.",
			buttons: ["Sign out"],
			tone: "warning",
		});
	if (message.type === "inlineConfirmResult")
		tp.emit({
			type: "notice",
			text:
				message.index === undefined
					? "Cancelled. Nothing was deleted."
					: "Deleted.",
		});
});
// ?confirm opens the question straight away.
if (params.has("confirm")) tp.emit(deleteQuestion);
