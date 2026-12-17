// Shared fixture for the Chats sidebar and Board previews. Shapes follow what
// MultiChatManager posts: `sessions` (refreshLauncher) and `snapshot`
// (buildAndPostSnapshot). Times are relative to page load.

const now = Date.now();
const ago = (minutes) => new Date(now - minutes * 60_000).toISOString();
const model = "databricks-claude-opus-4-5";

export const folders = [
	{ id: "f-chips", name: "Quick replies", kind: undefined },
	{
		id: "f-orch",
		name: "Account settings rollout",
		kind: "orchestration",
		objective: "Ship account settings behind a flag and verify the release",
		parentSessionId: "s-orch-parent",
	},
	{ id: "f-mr", name: "MR Reviews" },
	{ id: "f-bugs", name: "Bugs/Issues" },
];

let sequence = 0;
function chat(title, overrides = {}) {
	sequence += 1;
	const minutes = overrides.minutes ?? 60 * sequence;
	return {
		id: overrides.id ?? `s-${sequence}`,
		title,
		status: "completed",
		mode: "agent",
		model,
		activityAt: ago(minutes),
		updatedAt: ago(minutes),
		createdAt: ago(minutes + 30),
		preview:
			overrides.preview ??
			"Summarised the change and linked the merge request.",
		open: false,
		inWorkspace: false,
		...overrides,
	};
}

export const items = [
	// Needs you
	chat("Implement Linker Attribution and Resets", {
		id: "s-approve",
		status: "waiting",
		minutes: 1,
		startedAt: ago(17),
		ask: "Approve: git push origin jdoe-PROJ-1653-review-fixes",
		approval: {
			requestId: "approval-1",
			runId: "run-approve",
			reason: "Push the review fixes to the remote branch",
			effect: "git",
			command: "git push origin jdoe-PROJ-1653-review-fixes",
			choices: ["this-time", "always", "deny"],
		},
		editedFiles: 10,
		changes: { added: 1220, deleted: 191, files: 10 },
		// Basename of the chat's own worktree, when it is not the main checkout.
		worktree: "1653-review-fixes",
		open: true,
	}),
	chat("Use connected Atlassian MCP read-only to find the quick replies page", {
		id: "s-ask",
		status: "needs_input",
		mode: "ask",
		minutes: 3,
		ask: "Asked: Should I search the PROJ space or the whole site for the quick-replies page?",
	}),
	// Running
	chat("Enable Pinned Prompts", {
		id: "s-run-1",
		status: "running",
		folderId: "f-chips",
		minutes: 4,
		startedAt: ago(4),
		activity: "Waiting for build job to compile the renamed helper",
		// The timed step and its estimate from the last run of the same command.
		step: {
			label: "Waiting for build",
			startedAt: new Date(now - 192_000).toISOString(),
			estimateMs: 360_000,
		},
		editedFiles: 2,
		changes: { added: 18, deleted: 9, files: 2 },
		open: true,
		// The chat in the active editor tab.
		active: true,
		inWorkspace: true,
	}),
	chat("Draft Customer Feedback Response", {
		id: "s-run-2",
		status: "running",
		minutes: 2,
		startedAt: ago(2),
		activity: "Searching for “reply_feedback”",
		inWorkspace: true,
	}),
	// Failed, seen live: needs action
	chat("Diagnose Production Beacon Issue", {
		id: "s-failed",
		status: "failed",
		minutes: 180,
		error:
			"Databricks returned 429 Too Many Requests. Retry when the quota resets.",
		runStatus: "failed",
		needsAction: false,
	}),
	// Quick replies (8 total incl. the running one above)
	chat("Quick Replies Epic Summary", {
		folderId: "f-chips",
		minutes: 120,
		preview: "Published “Quick replies status” artifact",
	}),
	chat("Implement Five-Chip Daily Rotation", {
		folderId: "f-chips",
		status: "idle",
		minutes: 60 * 24 * 3,
	}),
	chat("Resolve Effective Linker Action Groups", {
		folderId: "f-chips",
		status: "idle",
		minutes: 60 * 24 * 4,
	}),
	chat("Chip dismissal analytics", {
		folderId: "f-chips",
		status: "idle",
		minutes: 60 * 24 * 5,
	}),
	chat("Linker copy review", {
		folderId: "f-chips",
		status: "idle",
		minutes: 60 * 24 * 6,
		mode: "ask",
	}),
	chat("Chip ordering experiment", {
		folderId: "f-chips",
		status: "idle",
		minutes: 60 * 24 * 8,
	}),
	chat("Beacon chip contract", {
		folderId: "f-chips",
		status: "idle",
		minutes: 60 * 24 * 9,
	}),
	// MR Reviews (11)
	...Array.from({ length: 11 }, (_, index) =>
		chat(`Review NOVA !${420 + index}`, {
			folderId: "f-mr",
			minutes: 60 * 24 * (index + 1),
			preview: "Left review notes on the merge request.",
		}),
	),
	// Bugs/Issues (2)
	chat("Null opener path on cold start", {
		folderId: "f-bugs",
		minutes: 60 * 26,
	}),
	chat("Chip flicker after dismiss", {
		folderId: "f-bugs",
		minutes: 60 * 50,
		status: "idle",
	}),
	// Unfiled (13 incl. the failed one, minus pinned)
	chat("Request for Review", {
		minutes: 60,
		preview: "Posted review notes on NOVA !428",
	}),
	chat("Explain the opener feature flag", { minutes: 300, mode: "ask" }),
	chat("Draft release notes", { minutes: 500, draft: true, status: "draft" }),
	chat("Sourcegraph search for message history", { minutes: 60 * 20 }),
	chat("Fix flaky integration test", { minutes: 60 * 28, status: "cancelled" }),
	chat("Plan the Q4 opener roadmap", { minutes: 60 * 30, mode: "plan" }),
	chat("Upgrade the Databricks SDK", { minutes: 60 * 49 }),
	chat("Investigate slow chat open", { minutes: 60 * 72 }),
	chat("Clean up feature flags", { minutes: 60 * 96 }),
	chat("Write onboarding doc for chips", { minutes: 60 * 120 }),
	chat("Prompt caching experiment", {
		minutes: 60 * 150,
		status: "failed",
		error: "The run was interrupted by a daemon restart.",
		runStatus: "interrupted",
	}),
	chat("Summarise incident 4812", { minutes: 60 * 200 }),
	// Orchestration: parent + 4 children
	chat("Account settings rollout", {
		id: "s-orch-parent",
		folderId: "f-orch",
		status: "running",
		minutes: 40,
		startedAt: ago(40),
		activity: "Coordinating child chats",
		orchestrationParent: true,
	}),
	chat("Settings API endpoints", {
		id: "s-c1",
		folderId: "f-orch",
		// Worktree children report git's diff against their base commit.
		changes: { added: 214, deleted: 12, files: 6 },
		parentSessionId: "s-orch-parent",
		minutes: 35,
		status: "completed",
	}),
	chat("Settings page UI", {
		id: "s-c2",
		folderId: "f-orch",
		changes: { added: 96, deleted: 31, files: 3 },
		parentSessionId: "s-orch-parent",
		minutes: 6,
		status: "running",
		startedAt: ago(30),
		activity: "Editing SettingsPage.tsx",
	}),
	chat("Feature flag wiring", {
		id: "s-c3",
		folderId: "f-orch",
		changes: { added: 41, deleted: 4, files: 2 },
		parentSessionId: "s-orch-parent",
		minutes: 20,
		status: "completed",
	}),
	chat("Release verification", {
		id: "s-c4",
		folderId: "f-orch",
		parentSessionId: "s-orch-parent",
		minutes: 2,
		status: "waiting",
		ask: "Approve: npm run test:e2e -- --grep settings",
	}),
];

// The failed chat failed while this window was open, so it asks for action.
items.find((item) => item.id === "s-failed").needsAction = true;

export const orchestrations = [
	{
		id: "f-orch",
		title: "Account settings rollout",
		objective: "Ship account settings behind a flag and verify the release",
		parentSessionId: "s-orch-parent",
		parentStatus: "running",
		parentPreview:
			"Two children are done; waiting on the UI and the release check.",
		parent: {
			startedAt: ago(40),
			updatedAt: ago(1),
			activity: "Coordinating child chats",
		},
		children: items
			.filter((item) => item.parentSessionId === "s-orch-parent")
			.map((item, index) => ({
				...item,
				worktreePath: `/Users/dev/src/hitchquill/.hitchquill/worktrees/account-settings-${index + 1}`,
			})),
	},
];

export function sessionsMessage(overrides = {}) {
	return {
		type: "sessions",
		folders,
		orchestrations,
		folderEnabled: true,
		connection: "connected",
		provider: "databricks",
		items,
		// ?pin=1 in the navigator preview pins two chats.
		pinned: new URLSearchParams(globalThis.location?.search).has("pin")
			? ["s-ask", "s-run-2"]
			: [],
		...overrides,
	};
}

export function snapshotMessage() {
	return {
		type: "snapshot",
		workspaceState: {
			draftIds: ["s-run-1", "s-run-2", "s-approve"],
			tile: {
				type: "split",
				dir: "row",
				sizes: [0.5, 0.5],
				children: [
					{ type: "leaf", id: "s-run-1" },
					{
						type: "split",
						dir: "col",
						sizes: [0.5, 0.5],
						children: [
							{ type: "leaf", id: "s-run-2" },
							{ type: "leaf", id: "s-approve" },
						],
					},
				],
			},
			presets: [],
		},
		folders,
		orchestrations,
		items: [
			...items.map((item) => ({
				...item,
				kind: item.parentSessionId ? "Child run" : "Run",
				queue: 0,
				queueItems: [],
			})),
			// 6 older failed runs from earlier days
			...Array.from({ length: 6 }, (_, index) => ({
				id: `old-fail-${index}`,
				title: `Nightly eval ${index + 1}`,
				status: "failed",
				runStatus: "failed",
				error: "Model endpoint timed out",
				updatedAt: ago(60 * 24 * (index + 2)),
				model,
				kind: "Run",
			})),
		],
	};
}
