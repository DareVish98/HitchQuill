// Replays the host's {type: "review"} message with the Layout A mock's chat.
const params = new URLSearchParams(location.search);
const mode = params.get("mode");
// ?w=290 pins the panel width (headless Chrome won't open a window that narrow).
if (params.get("w")) {
	document.documentElement.style.width = `${Number(params.get("w"))}px`;
	document.documentElement.style.height = "566px";
}
const DIFF_CLIENT = `--- a/src/Nova/ApiClient.cs
+++ b/src/Nova/ApiClient.cs
@@ -14,16 +14,21 @@ public sealed class ApiClient
     private readonly HttpClient _http;
     private readonly ILogger<ApiClient> _log;

-    public async Task<LinkResult> LinkAsync(string userId, string openerPath)
+    public async Task<LinkResult> LinkAsync(string userId, string withPortalUrl)
     {
         var request = new LinkRequest
         {
             UserId = userId,
-            LinkPath = openerPath,
+            WithPortalUrl = withPortalUrl,
         };

         using var response = await _http.PostAsJsonAsync("v1/opener", request);
         response.EnsureSuccessStatusCode();
+        _log.LogInformation("Linker allocated for {User}", userId);
+
         var body = await response.Content.ReadFromJsonAsync<LinkResult>();
         return body ?? throw new InvalidOperationException("Empty opener response");
     }
@@ -61,7 +66,8 @@ public sealed class ApiClient
     public async Task SendChipClickAsync(string userId, string chipId)
     {
         var payload = new { userId, chipId, origin = "chip" };
-        await _http.PostAsJsonAsync("v1/opener/click", payload);
+        using var response = await _http.PostAsJsonAsync("v1/opener/click", payload);
+        response.EnsureSuccessStatusCode();
     }
`;
const DIFF_MODELS = `--- a/src/Nova/AgentModels.cs
+++ b/src/Nova/AgentModels.cs
@@ -22,9 +22,13 @@ public sealed record LinkRequest
 {
     public string UserId { get; init; } = "";

-    public string LinkPath { get; init; } = "";
+    public string WithPortalUrl { get; init; } = "";

     public string? ConversationId { get; init; }
+
+    /// <summary>Where the click came from: "chip" or "typed".</summary>
+    public string Origin { get; init; } = "chip";
+
     public DateTimeOffset RequestedAt { get; init; } = DateTimeOffset.UtcNow;
 }
`;
const snapshot = {
	key: "draft-sticky",
	sessionId: "s-sticky",
	title: "Enable Pinned Prompts",
	folder: "Quick replies",
	state: "running",
	branch: "jdoe-PROJ-1700-pinned-prompts",
	repoRoot: "/Users/me/src/NOVA",
	changes: {
		scope: "last turn",
		added: 18,
		deleted: 9,
		files: [
			{
				path: "src/Nova/ApiClient.cs",
				added: 11,
				deleted: 6,
				status: "M",
				unified: DIFF_CLIENT,
			},
			{
				path: "src/Nova/AgentModels.cs",
				added: 7,
				deleted: 3,
				status: "M",
				unified: DIFF_MODELS,
			},
			{
				path: "tests/Nova/LinkClickTests.cs",
				added: 24,
				deleted: 0,
				status: "A",
			},
		],
	},
	lastRunId: "run-7f3a",
	jiraTickets: [
		{
			key: "PROJ-1968",
			url: "https://example.atlassian.net/browse/PROJ-1968",
			title: "CSV export for every report page",
			status: "In Progress",
			statusCategory: "inprogress",
			type: "Story",
			assignee: "Jane Doe",
			sprint: "PROJ Sprint 12",
			priority: "P1",
			reporter: "Jane Doe",
			description:
				"Only the sales report can be exported today, so people copy tables by hand from every other report.\n\nScope:\n* Export button on the shared report table\n* API: format=csv on /reports, capped at 250,000 rows",
			read: true,
		},
		{
			key: "PROJ-1861",
			url: "https://example.atlassian.net/browse/PROJ-1861",
			title: "Add dashboards for Vector search latency",
			status: "To Do",
			statusCategory: "todo",
			type: "Task",
			assignee: null,
			read: true,
		},
	],
	mergeRequest: {
		url: "https://gitlab.example.com/ai/NOVA/-/merge_requests/431",
		iid: 431,
		title: "Rename LinkPath to WithPortalUrl",
	},
	mergeRequests: [
		{
			url: "https://gitlab.example.com/ai/NOVA/-/merge_requests/431",
			label: "NOVA !431",
			host: "gitlab.example.com",
			project: "ai/NOVA",
			title: "Rename LinkPath to WithPortalUrl",
			state: "open",
			ci: {
				status: "running",
				pipelineId: 5919972,
				pipelineUrl: "https://gitlab.example.com/ai/NOVA/-/pipelines/5919972",
				approved: false,
				jobs: [],
				moreJobs: 0,
				unfinished: 5,
				total: 9,
				stages: [
					{
						name: "validate",
						status: "passed",
						passed: 2,
						total: 2,
						jobs: [
							{ name: "format", status: "passed", seconds: 14 },
							{
								name: "lint-and-static-analysis",
								status: "passed",
								seconds: 48,
							},
						],
					},
					{
						name: "verify",
						status: "running",
						passed: 1,
						total: 3,
						jobs: [
							{
								name: "typescript-unit-tests",
								status: "passed",
								url: "https://gitlab.example.com/ai/NOVA/-/jobs/1",
							},
							{
								name: "rider-plugin-integration-test",
								status: "running",
								seconds: 95,
							},
							{ name: "e2e", status: "pending" },
							{
								id: 4,
								name: "trigger-diff-child-pipeline",
								status: "failed",
								url: "https://gitlab.example.com/ai/NOVA/-/pipelines/5919980",
								downstream: {
									id: 5919980,
									projectId: 42,
									status: "failed",
									url: "https://gitlab.example.com/ai/NOVA/-/pipelines/5919980",
									stages: [
										{
											name: "diff",
											status: "failed",
											passed: 0,
											total: 2,
											jobs: [
												{ id: 5, name: "count-diff-stacks", status: "failed" },
												{ id: 6, name: "apply-gate", status: "manual" },
											],
										},
									],
								},
							},
						],
					},
					{
						name: "build",
						status: "created",
						passed: 0,
						total: 2,
						jobs: [
							{ name: "build-image", status: "created" },
							{ name: "build-docs", status: "skipped" },
						],
					},
					{
						name: "deploy",
						status: "manual",
						passed: 0,
						total: 2,
						jobs: [
							{ id: 7, name: "deploy-preview", status: "manual" },
							{ name: "deploy-production", status: "canceled" },
						],
					},
				],
			},
		},
	],
	pipeline: {
		id: "5919972",
		status: "running",
		url: "https://gitlab.example.com/ai/NOVA/-/pipelines/5919972",
	},
	model: "Opus 5.5",
	mode: "Agent",
	permission: "Unrestricted",
	context: { usedTokens: 48200, limitTokens: 200000 },
	processes:
		mode === "files-terminal"
			? [
					{
						id: "req-9",
						label: "glab ci status",
						status: "running 3m12s",
					},
					{
						id: "req-8",
						label:
							"bash -c python3 artifacts/self-review-2026/make_ecat_nov2026.py && unzip -tq '/Users/me/Downloads/ECAT-Template JaneSingh Nov 2026.xlsx' && echo ok",
						status: "done",
					},
					{
						id: "req-7",
						label: "ls -la /Users/me/Downloads",
						status: "done",
					},
					{
						id: "req-6",
						label:
							"bash -c cd /tmp/ecatx && grep -o '<cols>.*</cols>' xl/worksheets/sheet2.xml; grep -c 'Guidance' /tmp/ecat_dump.txt",
						status: "exit 1",
					},
					{
						id: "req-5",
						label:
							"python3 -c import json,re raw=open('.hitchquill/tool-results/5a6e7ca7-fb39-4bfb-8aee-125d6a7c623c/456fcbc792a17dcb.txt').read() print(len(raw))",
						status: "done",
					},
				]
			: [{ id: "req-9", label: "glab ci status", status: "running 3m12s" }],
	files:
		mode === "files-terminal"
			? [
					{
						path: "artifacts/self-review-2026/make_ecat_nov2026.py",
						reason: "created",
					},
					{
						path: "artifacts/self-review-2026/self-review-2026.md",
						reason: "read",
					},
					{ path: "/tmp/ecat_dump.txt", reason: "read" },
					{ path: "/tmp/ecat_competency.md", reason: "read" },
					{ path: "/tmp/ecm_general.md", reason: "read" },
					{
						path: ".hitchquill/tool-results/5a6e7ca7-fb39-4bfb-8aee-125d6a7c623c/6e4d57a44592f426.txt",
						reason: "read",
					},
					{ path: "/tmp/evidence.txt", reason: "read" },
					{
						path: "artifacts/self-review-2026/make_ecat_nov2026.py",
						reason: "edited",
					},
				]
			: [
					{ path: "src/Nova/ApiClient.cs", reason: "edited" },
					{ path: "src/Nova/AgentModels.cs", reason: "edited" },
					{ path: "tests/Nova/LinkClickTests.cs", reason: "created" },
					{ path: "src/Nova/LinkController.cs", reason: "read" },
					{ path: "src/Nova/ChipAllocator.cs", reason: "read" },
				],
};
const now = Date.now();
snapshot.deliverables = [
	{
		id: "f1",
		kind: "presentation",
		title: "Q3 business review",
		path: "/Users/me/HitchQuill/Chat 2026-10-23 a1b2c3/q3-business-review.pptx",
		action: "created",
		at: now - 4 * 60_000,
	},
	{
		id: "f2",
		kind: "presentation",
		title: "Pitch for Northwind",
		path: "/Users/me/HitchQuill/Chat 2026-10-23 a1b2c3/northwind-pitch.pptx",
		action: "updated",
		at: now - 55 * 60_000,
	},
	{
		id: "f3",
		kind: "document",
		title: "Campaign recap",
		path: "/Users/me/HitchQuill/Chat 2026-10-23 a1b2c3/campaign-recap.docx",
		action: "created",
		at: now - 20 * 60_000,
	},
	{
		id: "f4",
		kind: "spreadsheet",
		title: "Weekly budget",
		path: "/Users/me/HitchQuill/Chat 2026-10-23 a1b2c3/weekly-budget.xlsx",
		action: "updated",
		at: now - 2 * 60_000,
	},
	{
		id: "f5",
		kind: "canvas",
		title: "Spend by channel",
		path: "canvases/spend-by-channel.canvas.tsx",
		action: "created",
		at: now - 9 * 60_000,
	},
	{
		id: "u1",
		kind: "page",
		title: "Client dashboard",
		url: "https://hitchquill.example.com/artifact/abc",
		action: "created",
		at: now - 30 * 60_000,
	},
	// Published, then edited since (by another chat, a script, an editor): the
	// row says so and offers Publish update where it can be seen.
	{
		id: "c-bench",
		kind: "canvas",
		title: "Agent harness benchmark",
		path: "canvases/agent-harness-benchmark.canvas.tsx",
		shared: "https://hitchquill.example.com/artifact/5QkP",
		sharedAt: now - 59 * 60_000,
		action: "updated",
		at: now - 27 * 60_000,
	},
	// ...and one whose update is being published right now.
	{
		id: "c-hello",
		kind: "canvas",
		title: "Hello dashboard",
		path: "canvases/hello-dashboard.canvas.tsx",
		shared: "https://hitchquill.example.com/artifact/C48K",
		sharedAt: now - 3 * 86_400_000,
		action: "updated",
		at: now - 2 * 60_000,
		publishing: true,
	},
];
if (mode === "plan") {
	snapshot.plan = {
		text: "## Context\n\nThe unattended toggle short-circuits the agent before it can ask a question.\n\n## Approach\n\n1. Stop short-circuiting in `server.ts`.\n2. Drop the placeholder message.\n3. Cover both paths with tests.\n\n## Verification\n\n- Run the daemon tests and the preview harness.",
	};
}
snapshot.workers = [
	{
		id: "w1",
		kind: "agent",
		title: "Beacon: page queries + call-time injection",
		meta: "Sonnet 5.5 · 13m · 93 steps",
		status: "running",
		steps: [
			"Edited /tmp/aria_queries_contract.md +19 -0",
			'Ran grep -rn "pageContext" apps/',
			"Thought for 4s",
		],
	},
	{
		id: "w2",
		kind: "agent",
		title: "Frontends: page size, sort fields",
		meta: "Sonnet 5.5 · 13m · 61 steps",
		status: "running",
		steps: ["Ran git diff -- apps/Client/components/framework"],
	},
	{
		id: "w3",
		kind: "agent",
		title: "Review contract doc",
		meta: "Finished 2m ago",
		status: "done",
		steps: ["Finished: 3 findings, none blocking"],
	},
	{
		id: "p1",
		kind: "process",
		title: "npm run dev -- --port 4010",
		meta: "running 8m · pid 41822",
		status: "running",
		steps: ["ready on http://localhost:4010"],
	},
	{
		id: "p2",
		kind: "process",
		title: "pytest -x tests/aria",
		meta: "exited 1 · 40s ago",
		status: "failed",
		steps: ["FAILED tests/aria/test_page.py::test_ttl"],
	},
];
const follow = mode === "follow";
await new Promise((resolve) => setTimeout(resolve, 0));
window.hitchquillPreview.emit({
	type: "review",
	business: mode === "business",
	following: follow,
	snapshot:
		mode === "empty"
			? undefined
			: follow
				? {
						...snapshot,
						changes: { ...snapshot.changes, scope: "this chat" },
					}
				: snapshot,
	empty: follow
		? "Focus a tile to review its changes."
		: "Open a chat to review its changes.",
});
