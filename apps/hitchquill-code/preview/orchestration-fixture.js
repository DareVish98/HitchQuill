// Preview fixture for orchestration.html: replays what OrchestrationViews posts.
// A plan that ran as stages (build, then test, then review): Build is done,
// Test is running, and Review has no chat yet because it waits for the others.
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const minute = 60_000;
const model = "databricks-claude-sonnet-5-5";

const child = (title, overrides) => ({
	id: `s-${title.toLowerCase()}`,
	title,
	mode: "agent",
	model,
	open: false,
	inWorkspace: false,
	parentSessionId: "s-parent",
	worktreePath: `/Users/dev/src/orders-api/.hitchquill/worktrees/${title.toLowerCase()}`,
	...overrides,
});

const orchestration = {
	id: "f-auth",
	title: "Add authorisation to the API",
	objective:
		"Carry out this plan: build token auth middleware and roles, test login, expiry and forbidden cases, then review the finished change for bugs, gaps and suggestions.",
	parentSessionId: "s-parent",
	parentStatus: "running",
	parentPreview:
		"Build is done and Test is running. Review starts once Test finishes, so it can look at the finished change.",
	parentModel: model,
	childModels: { mode: "parent-picks" },
	parent: {
		startedAt: ago(14 * minute),
		updatedAt: ago(20_000),
		activity: "Waiting for Test",
	},
	children: [
		child("Build", {
			status: "completed",
			startedAt: ago(14 * minute),
			activityAt: ago(6 * minute),
			updatedAt: ago(6 * minute),
			createdAt: ago(14 * minute),
			changes: { added: 186, deleted: 9, files: 5 },
			preview:
				"## Outcome Added token middleware and admin/member roles. **/users** and **/orders** now return 401 without a token and 403 for the wrong role.",
			report: [
				"## Outcome",
				"Added token middleware and admin/member roles. `/users` and `/orders` now return **401** without a token and **403** for the wrong role.",
				"",
				"## What changed",
				"- `src/auth/middleware.ts`: verifies the bearer token and attaches the user",
				"- `src/auth/roles.ts`: `admin` and `member`, checked per route",
				"- Tests still pass: 38 of 38",
				"",
				"## Follow-ups",
				"1. Rotate the signing key before release",
				"2. Add a refresh-token endpoint (not part of this change)",
			].join("\n"),
		}),
		child("Test", {
			status: "running",
			startedAt: ago(5 * minute),
			activityAt: ago(10_000),
			updatedAt: ago(10_000),
			createdAt: ago(5 * minute),
			activity: "Running node --test",
			changes: { added: 94, deleted: 0, files: 2 },
			preview: "Writing tests for login, expired tokens and forbidden routes.",
		}),
		child("Deploy", {
			status: "queued",
			held: true,
			after: [
				{ id: "s-build", title: "Build" },
				{ id: "s-test", title: "Test" },
			],
			worktreePath: undefined,
		}),
	],
};

window.addEventListener("hitchquill-preview-post", (event) => {
	if (event.detail?.type !== "ready") return;
	window.hitchquillPreview.emit({
		type: "state",
		orchestration,
		business: new URLSearchParams(location.search).has("business"),
		now: Date.now(),
	});
});
