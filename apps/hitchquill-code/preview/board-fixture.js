// Grid preview fixture: reproduces the Layout D mock's 2×2 grid. Shapes follow
// MultiChatManager.buildAndPostSnapshot() plus the grid's live fields
// (worklog, stepStartedAt, estimateMs, approval.command, question).
//   ?empty=1  empty grid      ?max=1  focused tile maximised
//   ?orch=1   open the orchestration fixture from the shared chat data
//   ?layout=uneven  a tall tile on the left, two stacked on the right
//   ?layout=docked  the same, with a chat docked along the whole bottom
//   ?layout=settled two settled chats with their last exchange and a reply box
//   ?drag=<zone>[:<tile id>]  hold a chat drag over a tile's edge or centre
//                  (left/right/top/bottom/center) or, with no tile id, an
//                  outer edge of the grid; shows the drop preview
//   ?picker=<n>    the grid plus <n> more chats (and sub-agent runs, which
//                  must not be listed), with "Add chats" open; &q=<text>
//                  types a search
import { snapshotMessage } from "./chats-fixture-data.js";

const params = new URLSearchParams(location.search);
const now = Date.now();
const ago = (ms) => new Date(now - ms).toISOString();
const minute = 60_000;
const model = "databricks-claude-opus-4-5";

const items = [
	{
		id: "d-sticky",
		sessionId: "s-sticky",
		title: "Enable Pinned Prompts",
		status: "running",
		mode: "agent",
		model,
		kind: "Run",
		startedAt: ago(4 * minute + 5_000),
		stepStartedAt: ago(3 * minute + 10_000),
		estimateMs: 6 * minute,
		activity: "Waiting for build",
		tool: { requestId: "t-build", label: "run", status: "running" },
		preview:
			"Renamed `LinkPath` to `WithPortalUrl`; build passed on `b64733a`.",
		queue: 0,
	},
	{
		id: "s-opener",
		title: "Linker Attribution",
		status: "waiting",
		mode: "agent",
		model,
		kind: "Run",
		startedAt: ago(17 * minute),
		ask: "Approve: git push origin jdoe-PROJ-1653",
		approval: {
			requestId: "approval-1",
			runId: "run-opener",
			reason: "Push the review fixes to the remote branch",
			effect: "execute",
			command: "git push origin jdoe-PROJ-1653",
			choices: ["this-time", "always", "deny"],
		},
		preview: "Review fixes are committed and ready to push.",
		queue: 0,
	},
	{
		id: "s-feedback",
		title: "Draft Customer Feedback",
		status: "running",
		mode: "agent",
		model,
		kind: "Run",
		startedAt: ago(2 * minute + 10_000),
		activity: "Tracing when Beacon started returning reply_feedback…",
		worklog: { searches: 9 },
		preview: "Searching for “reply_feedback”",
		queue: 0,
	},
	{
		id: "s-atlassian",
		title: "Atlassian MCP read-only",
		status: "needs_input",
		mode: "agent",
		model,
		kind: "Run",
		startedAt: ago(3 * minute),
		ask: "Asked: Search the PROJ space or the whole site?",
		question: {
			runId: "run-atlassian",
			requestId: "question-1",
			text: "Search the PROJ space or the whole site?",
			options: ["PROJ", "Whole site"],
			count: 1,
		},
		queue: 0,
	},
	{
		id: "s-release",
		title: "Release verification",
		status: "completed",
		mode: "agent",
		model,
		kind: "Run",
		startedAt: ago(40 * minute),
		preview:
			"All 214 checks passed on `release/2.8`. Tagged `v2.8.0-rc1` and drafted the notes.",
		changes: { added: 18, deleted: 9, files: 3 },
		exchange: {
			user: "Verify the release branch and tag the candidate",
			assistant:
				"All **214 checks** passed on `release/2.8`.\n\n- Tagged `v2.8.0-rc1`\n- Drafted the release notes in `docs/releases/2.8.md`\n- No open blockers on the milestone\n\nWant me to open the release MR?",
		},
		queue: 0,
	},
	{
		id: "s-chips",
		title: "Quick Replies Fine-Tuning Based on Clicks",
		status: "completed",
		mode: "agent",
		model,
		kind: "Run",
		startedAt: ago(9 * minute),
		preview:
			"Should I go ahead and implement it in one session with that approach?",
		exchange: {
			user: "Plan the Quick Replies fine-tuning ticket. Read the repo guidance first, then tell me what you would build and what to confirm before starting.",
			assistant:
				"## Plan\n\n1. **Click log.** Add a `chip_clicks` table keyed by user and chip, written once per verified click.\n2. **Counts.** Click-count queries over a 30-day window.\n3. **Ranking.** High-CTR chips are promoted; one click on a rarely served chip does not beat an established chip.\n\n```python\ndef rank(chips, clicks):\n    return sorted(chips, key=lambda c: ctr(c, clicks), reverse=True)\n```\n\n| Namespace | Requested | Capacity |\n|---|---|---|\n| acme-vector-search | 50Gi | 50Gi |\n| acme-external-vector-search | 50Gi | 50Gi |\n\n### Things to confirm before starting\n\n- **Base branch.** `!3021` looks like `origin/jdoe-PROJ-1653-opener-attribution-reset`. The current checkout has no attribution code, so branch from the `!3021` head.\n- **Ticket attachment.** I couldn't open it, so it may settle the foreign key, retention and exact columns.\n- **Exploration slots.** I'm reading \"at least 2 of 5\" as the first 3 slots going to CTR-ranked chips and the rest to rotation.\n\nFrontend check: checking that `web-app` is unaffected needs that repo. I'll search for it, or the MR will say it wasn't checked.\n\nShould I go ahead and implement it in one session with that approach?",
		},
		changes: { added: 0, deleted: 0, files: 0 },
		queue: 0,
	},
];

const leaf = (id) => ({ type: "leaf", id });
const uneven = {
	type: "split",
	dir: "row",
	sizes: [0.42, 0.58],
	children: [
		leaf("d-sticky"),
		{
			type: "split",
			dir: "col",
			sizes: [0.56, 0.44],
			children: [leaf("s-opener"), leaf("s-atlassian")],
		},
	],
};
const docked = {
	type: "split",
	dir: "col",
	sizes: [0.7, 0.3],
	children: [uneven, leaf("s-feedback")],
};
const settled = {
	type: "split",
	dir: "row",
	sizes: [0.5, 0.5],
	children: [leaf("s-chips"), leaf("s-release")],
};
const layouts = { uneven, docked, settled };

const grid = {
	type: "split",
	dir: "col",
	sizes: [0.5, 0.5],
	children: [
		{
			type: "split",
			dir: "row",
			sizes: [0.5, 0.5],
			children: [
				{ type: "leaf", id: "d-sticky" },
				{ type: "leaf", id: "s-opener" },
			],
		},
		{
			type: "split",
			dir: "row",
			sizes: [0.5, 0.5],
			children: [
				{ type: "leaf", id: "s-feedback" },
				{ type: "leaf", id: "s-atlassian" },
			],
		},
	],
};

/** `count` user chats in folders and Recent, plus background runs. */
function pickerChats(count) {
	const folders = [
		{ id: "f-pay", name: "Payments API", kind: "folder" },
		{ id: "f-web", name: "Website refresh", kind: "folder" },
		{ id: "f-ops", name: "Ops on-call", kind: "folder" },
		{ id: "f-orch2", name: "Ship checkout v2", kind: "orchestration" },
	];
	const verbs = ["Fix", "Refactor", "Review", "Add tests for", "Document"];
	const nouns = [
		"retry backoff",
		"query tuning",
		"login redirect",
		"usage chart",
		"CSV export",
		"cache eviction",
		"flaky e2e",
		"pricing table",
	];
	const chats = Array.from({ length: count }, (_, index) => ({
		id: `pick-${index}`,
		title: `${verbs[index % verbs.length]} ${nouns[index % nouns.length]} #${index + 1}`,
		status:
			index < 4 ? "running" : index < 7 ? "waiting_approval" : "completed",
		needsAction: index >= 4 && index < 7,
		folderId: index % 5 === 0 ? folders[(index / 5) % 4].id : undefined,
		orchestrationChild: index % 5 === 0 && (index / 5) % 4 === 3,
		updatedAt: ago(index * 45 * minute),
		mode: "agent",
		model,
		kind: "Run",
		queue: 0,
	}));
	const background = [
		{ subagent: true, title: "Explore: find call sites" },
		{ background: true, title: "Follow-up router" },
		{ backgroundTask: true, title: "Background task" },
	].map((flags, index) => ({
		id: `bg-${index}`,
		status: "running",
		updatedAt: ago(minute),
		...flags,
	}));
	return { folders, chats: [...chats, ...background] };
}

if (params.get("picker")) {
	const { folders, chats } = pickerChats(Number(params.get("picker")) || 200);
	window.hitchquillPreview.emit({
		type: "snapshot",
		sessionsLoaded: true,
		folders,
		orchestrations: [],
		items: [...items, ...chats],
		workspaceState: { draftIds: items.map((item) => item.id), tile: grid },
	});
	window.hitchquillPreview.emit({ type: "gridCommand", command: "addChats" });
	if (params.get("q"))
		setTimeout(() => {
			const search = document.getElementById("pickerSearch");
			search.value = params.get("q");
			search.dispatchEvent(new Event("input"));
		}, 50);
} else if (params.get("orch")) {
	const shared = snapshotMessage();
	window.hitchquillPreview.emit({
		...shared,
		workspaceState: { draftIds: [] },
	});
	window.hitchquillPreview.emit({ type: "selectOrchestration", id: "f-orch" });
} else {
	window.hitchquillPreview.emit({
		type: "snapshot",
		folders: [],
		orchestrations: [],
		items,
		workspaceState: params.get("empty")
			? { draftIds: [] }
			: {
					draftIds: items.map((item) => item.id),
					tile: layouts[params.get("layout")] || grid,
					maximizedId: params.get("max") ? "d-sticky" : undefined,
				},
	});
}
if (params.get("menu"))
	document.querySelector(".tile.f .card-menu")?.setAttribute("open", "");

const drag = params.get("drag");
if (drag) {
	const [zone, tileId] = drag.split(":");
	requestAnimationFrame(() => {
		const gridEl = document.getElementById("grid");
		const target = tileId
			? document.querySelector(`.tile-leaf[data-session-id="${tileId}"]`)
			: gridEl;
		const rect = target.getBoundingClientRect();
		const inset = tileId ? 0.2 : 0.01;
		const x =
			zone === "left"
				? rect.left + rect.width * inset
				: zone === "right"
					? rect.right - rect.width * inset
					: rect.left + rect.width / 2;
		const y =
			zone === "top"
				? rect.top + rect.height * inset + (tileId ? 0 : 8)
				: zone === "bottom"
					? rect.bottom - rect.height * inset - (tileId ? 0 : 8)
					: rect.top + rect.height / 2;
		const dataTransfer = new DataTransfer();
		dataTransfer.setData("application/x-hitchquill-chat", "s-release");
		const send = (type) =>
			document.elementFromPoint(x, y)?.dispatchEvent(
				new DragEvent(type, {
					bubbles: true,
					cancelable: true,
					clientX: x,
					clientY: y,
					dataTransfer,
				}),
			);
		send("dragenter");
		// A real drag repeats dragover; the grid clears a preview that stops.
		send("dragover");
		setInterval(() => send("dragover"), 100);
	});
}
