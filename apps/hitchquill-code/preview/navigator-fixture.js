import { sessionsMessage } from "./chats-fixture-data.js";

// ?state=empty | disconnected | reconnecting
// ?search=<text>  ?group=folder|status|repo  ?mock=a (the Layout A mock's rows)
// ?open=new | group | context | confirm | hover | newfolder | subfolder
//       | rename | renamefolder | duplicate | folder | move | orchestration
const params = new URLSearchParams(location.search);
const state = params.get("state");

const minutes = (value) => new Date(Date.now() - value * 60_000).toISOString();

/** The rows the Layout A mock shows, for side-by-side comparison. */
function mockA() {
	const chat = (id, title, overrides = {}) => ({
		id,
		title,
		status: "completed",
		mode: "agent",
		model: "databricks-claude-opus-4-5",
		activityAt: minutes(overrides.minutes ?? 60),
		updatedAt: minutes(overrides.minutes ?? 60),
		...overrides,
	});
	const children = [
		chat("c-ui", "Settings page UI", {
			folderId: "f-orch",
			status: "running",
			startedAt: minutes(6),
			activity: "Editing SettingsPage.tsx",
			parentSessionId: "p",
			minutes: 6,
		}),
		chat("c-api", "Settings API endpoints", {
			folderId: "f-orch",
			parentSessionId: "p",
			minutes: 35,
		}),
	];
	const worktree = (n) =>
		`/src/hitchquill/.hitchquill/worktrees/account-settings-${n}`;
	return sessionsMessage({
		folders: [
			{ id: "f-chips", name: "Quick replies" },
			{
				id: "f-orch",
				name: "Account settings rollout",
				kind: "orchestration",
				parentSessionId: "p",
			},
			{ id: "f-mr", name: "MR Reviews" },
		],
		orchestrations: [
			{
				id: "f-orch",
				title: "Account settings rollout",
				parentSessionId: "p",
				parentStatus: "running",
				children: [
					{ ...children[1], worktreePath: worktree(1) },
					{ ...children[0], worktreePath: worktree(2) },
					{ id: "c-3", status: "completed", worktreePath: worktree(3) },
					{ id: "c-4", status: "running", worktreePath: worktree(4) },
				],
			},
		],
		items: [
			chat("w1", "Implement Linker Attribution", {
				status: "waiting",
				ask: "Approve git push",
				worktree: "1653-review-fixes",
				minutes: 1,
			}),
			chat("w2", "Use Atlassian MCP read-only to find the chips page", {
				status: "needs_input",
				ask: "Asked which Confluence space",
				minutes: 3,
			}),
			chat("r1", "Enable Pinned Prompts", {
				folderId: "f-chips",
				status: "running",
				active: true,
				startedAt: minutes(4),
				activity: "Waiting for build job",
				step: {
					label: "Waiting for build",
					startedAt: new Date(Date.now() - 192_000).toISOString(),
					estimateMs: 360_000,
				},
				changes: { added: 18, deleted: 9, files: 2 },
			}),
			chat("d1", "Quick Replies Epic Summary", {
				folderId: "f-chips",
				minutes: 120,
			}),
			chat("i1", "Implement Five-Chip Daily Rotation", {
				folderId: "f-chips",
				status: "idle",
				minutes: 60 * 24 * 4,
			}),
			...children,
			...Array.from({ length: 11 }, (_, index) =>
				chat(`mr-${index}`, `Review NOVA !${420 + index}`, {
					folderId: "f-mr",
				}),
			),
			chat("r2", "Draft Customer Feedback Response", {
				status: "running",
				startedAt: minutes(2),
				activity: "Searching sourcegraph",
				minutes: 2,
			}),
			chat("f1", "Diagnose Production Beacon Issue", {
				status: "failed",
				error: "Databricks 429",
				minutes: 180,
			}),
		],
	});
}

const message =
	params.get("mock") === "a"
		? mockA()
		: state === "empty"
			? sessionsMessage({ items: [], folders: [], orchestrations: [] })
			: sessionsMessage(
					state === "disconnected"
						? {
								connection: "disconnected",
								detail: "socket closed (ECONNREFUSED)",
							}
						: state === "reconnecting"
							? { connection: "reconnecting" }
							: {},
				);
window.hitchquillPreview.emit(message);
// Mirror a typical layout: MR Reviews and Bugs/Issues collapsed.
for (const name of ["MR Reviews", "Bugs/Issues"])
	[...document.querySelectorAll(".folder-row .row-main")]
		.find((node) => node.textContent.includes(name))
		?.click();
document.activeElement?.blur();
document.getElementById("sessions").scrollTop = 0;
const group = params.get("group");
if (group) {
	document.querySelector(".group-toggle")?.click();
	[...document.querySelectorAll(".folder-context-menu button")]
		.find((node) => node.textContent.toLowerCase() === group)
		?.click();
}
const search = params.get("search");
if (search) {
	const input = document.getElementById("search");
	input.value = search;
	input.dispatchEvent(new Event("input"));
}
const open = params.get("open");
if (open === "new") document.querySelector(".new-more").open = true;
if (open === "group") document.querySelector(".group-toggle")?.click();
if (open === "context") {
	const row =
		document.querySelector('.chat-row[data-chat-id="s-1"]') ||
		document.querySelectorAll(".unfiled-chats .chat-row")[0];
	const bounds = row.getBoundingClientRect();
	row.dispatchEvent(
		new MouseEvent("contextmenu", {
			bubbles: true,
			clientX: bounds.left + 40,
			clientY: bounds.bottom,
		}),
	);
}
if (open === "confirm") {
	const row = document.querySelectorAll(
		".unfiled-chats .chat-row .row-main",
	)[0];
	row.focus();
	row.dispatchEvent(
		new KeyboardEvent("keydown", { key: "Delete", bubbles: true }),
	);
}
if (open === "hover")
	document.querySelectorAll(".unfiled-chats .chat-row .row-main")[1]?.focus();

const firstFolder = () =>
	document.querySelector(".folder-row:not(.orchestration-row)[data-folder-id]");
const contextOn = (node) => {
	const bounds = node.getBoundingClientRect();
	node.dispatchEvent(
		new MouseEvent("contextmenu", {
			bubbles: true,
			cancelable: true,
			clientX: bounds.left + 40,
			clientY: bounds.bottom,
		}),
	);
};
if (open === "newfolder") document.querySelector(".tree-add-folder")?.click();
if (open === "subfolder") {
	contextOn(firstFolder());
	[...document.querySelectorAll(".folder-context-menu button")]
		.find((node) => node.textContent === "New subfolder")
		?.click();
}
if (open === "rename") {
	const row = document.querySelectorAll(
		".unfiled-chats .chat-row .row-main",
	)[1];
	row.focus();
	row.dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true }));
}
if (open === "renamefolder" || open === "duplicate") {
	const row = firstFolder().querySelector(".row-main");
	row.focus();
	row.dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true }));
	if (open === "duplicate") {
		const input = document.querySelector("[data-edit-input]");
		const other = [
			...document.querySelectorAll(
				".folder-row:not(.orchestration-row) .group-name",
			),
		][1];
		input.value = other?.textContent || "MR Reviews";
		input.dispatchEvent(new Event("input"));
		input.dispatchEvent(
			new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
		);
	}
}
if (open === "folder") contextOn(firstFolder());
if (open === "orchestration")
	contextOn(document.querySelector(".orchestration-row"));
if (open === "move") {
	contextOn(document.querySelectorAll(".unfiled-chats .chat-row")[1]);
	const item = [
		...document.querySelectorAll(".folder-context-menu button"),
	].find((node) => node.textContent.startsWith("Move to folder"));
	item?.dispatchEvent(
		new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
	);
}
