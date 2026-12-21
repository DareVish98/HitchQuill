// Made-up data for the review pane's requests (src/host/review.ts answers
// them in the app): a release chat with a merge request whose pipeline is
// running (a failed child pipeline, manual jobs), two Jira tickets, changed
// files with diffs in every scope, sub-agents, background processes, a dev
// server and files made for the user; a flaky-test chat whose pipeline
// failed; an onboarding chat with a plan waiting to be decided.
import { emit, wait } from "./bus.js";
import { chats as chatList } from "./chat.js";

const HOME = "/Users/you";
const GIT = "https://git.example.com";
const JIRA = "https://example.atlassian.net";
const started = Date.now();
const minutes = (count) => started - count * 60_000;

const DIFF_CART = `--- a/src/cart/summary.ts
+++ b/src/cart/summary.ts
@@ -8,14 +8,19 @@ import { formatPrice } from "../money";
 export function cartSummary(cart: Cart): Summary {
 	const items = cart.lines.filter((line) => line.quantity > 0);
-	const subtotal = items.reduce((sum, line) => sum + line.price, 0);
+	const subtotal = items.reduce(
+		(sum, line) => sum + line.price * line.quantity,
+		0,
+	);
 	const shipping = subtotal >= FREE_SHIPPING ? 0 : SHIPPING;
 	return {
 		count: items.length,
-		subtotal: formatPrice(subtotal),
+		subtotal: formatPrice(subtotal, cart.currency),
 		shipping: formatPrice(shipping, cart.currency),
+		total: formatPrice(subtotal + shipping, cart.currency),
 	};
 }
`;
const DIFF_NOTES = `--- a/docs/release-notes.md
+++ b/docs/release-notes.md
@@ -1,6 +1,14 @@
 # Release notes

+## 4.2.0
+
+- The cart shows the right subtotal when a line has more than one item.
+- Prices show in the shopper's own currency on every page.
+- Checkout keeps the chosen delivery slot after a payment retry.
+
 ## 4.1.3

 - Fixed the search box losing focus on slow networks.
`;
const DIFF_TEST = `--- /dev/null
+++ b/src/cart/summary.test.ts
@@ -0,0 +1,18 @@
+import { describe, expect, it } from "vitest";
+import { cartSummary } from "./summary";
+
+describe("cartSummary", () => {
+	it("counts every item on a line", () => {
+		const summary = cartSummary({
+			currency: "EUR",
+			lines: [{ id: "a", price: 4, quantity: 3 }],
+		});
+		expect(summary.subtotal).toBe("€12.00");
+	});
+
+	it("adds shipping below the free threshold", () => {
+		const summary = cartSummary({ currency: "EUR", lines: [] });
+		expect(summary.total).toBe("€4.95");
+	});
+});
`;
const DIFF_LOGIN = `--- a/tests/e2e/login.spec.ts
+++ b/tests/e2e/login.spec.ts
@@ -21,9 +21,10 @@ test("signs in with a saved account", async ({ page }) => {
 	await page.getByLabel("Email").fill(account.email);
 	await page.getByLabel("Password").fill(account.password);
 	await page.getByRole("button", { name: "Sign in" }).click();
-	await page.waitForTimeout(500);
-	expect(await page.title()).toBe("Your account");
+	await expect(page).toHaveTitle("Your account", { timeout: 10_000 });
+	await expect(page.getByRole("heading", { name: "Orders" })).toBeVisible();
 });
`;
const DIFF_LEGACY = `--- a/src/cart/legacy-total.ts
+++ /dev/null
@@ -1,4 +0,0 @@
-// Totals the cart the old way.
-export function legacyTotal(cart) {
-	return cart.lines.reduce((sum, line) => sum + line.price, 0);
-}
`;

/** A job in a pipeline graph. */
const job = (id, name, status, seconds, extra = {}) => ({
	id,
	name,
	status,
	...(seconds ? { seconds } : {}),
	url: `${GIT}/shop/storefront/-/jobs/${id}`,
	...extra,
});

function releasePipeline() {
	return {
		status: "running",
		pipelineId: 88412,
		pipelineUrl: `${GIT}/shop/storefront/-/pipelines/88412`,
		approved: false,
		jobs: [],
		moreJobs: 0,
		unfinished: 5,
		total: 11,
		stages: [
			{
				name: "validate",
				status: "passed",
				passed: 3,
				total: 3,
				jobs: [
					job(501, "format", "passed", 12),
					job(502, "lint", "passed", 41),
					job(503, "typecheck", "passed", 58),
				],
			},
			{
				name: "test",
				status: "running",
				passed: 1,
				total: 4,
				jobs: [
					job(511, "unit-tests", "passed", 96),
					job(512, "e2e-chrome", "running", 140),
					job(513, "e2e-safari", "pending"),
					job(514, "visual-diff", "failed", 210, {
						url: `${GIT}/shop/storefront/-/pipelines/88420`,
						downstream: {
							id: 88420,
							projectId: 7,
							status: "failed",
							url: `${GIT}/shop/storefront/-/pipelines/88420`,
							stages: [
								{
									name: "compare",
									status: "failed",
									passed: 1,
									total: 3,
									jobs: [
										job(521, "capture-pages", "passed", 84),
										job(522, "compare-snapshots", "failed", 33),
										job(523, "accept-snapshots", "manual"),
									],
								},
							],
						},
					}),
				],
			},
			{
				name: "build",
				status: "created",
				passed: 0,
				total: 2,
				jobs: [
					job(531, "build-image", "created"),
					job(532, "build-docs", "skipped"),
				],
			},
			{
				name: "deploy",
				status: "manual",
				passed: 0,
				total: 2,
				jobs: [
					job(541, "deploy-preview", "manual"),
					job(542, "deploy-production", "canceled"),
				],
			},
		],
	};
}

function flakyPipeline() {
	return {
		status: "failed",
		pipelineId: 88377,
		pipelineUrl: `${GIT}/shop/storefront/-/pipelines/88377`,
		approved: true,
		jobs: [],
		moreJobs: 0,
		unfinished: 0,
		total: 5,
		stages: [
			{
				name: "validate",
				status: "passed",
				passed: 2,
				total: 2,
				jobs: [
					job(601, "lint", "passed", 38),
					job(602, "typecheck", "passed", 51),
				],
			},
			{
				name: "test",
				status: "failed",
				passed: 1,
				total: 3,
				jobs: [
					job(611, "unit-tests", "passed", 90),
					job(612, "e2e-chrome", "failed", 312),
					job(613, "e2e-safari", "failed", 298),
				],
			},
		],
	};
}

const files = {
	cart: {
		path: "src/cart/summary.ts",
		added: 8,
		deleted: 3,
		status: "M",
		unified: DIFF_CART,
	},
	notes: {
		path: "docs/release-notes.md",
		added: 6,
		deleted: 0,
		status: "M",
		unified: DIFF_NOTES,
	},
	test: {
		path: "src/cart/summary.test.ts",
		added: 18,
		deleted: 0,
		status: "A",
		unified: DIFF_TEST,
	},
	// No diff with the snapshot: the pane asks for it, the way a big one is.
	legacy: {
		path: "src/cart/legacy-total.ts",
		added: 0,
		deleted: 4,
		status: "D",
	},
	login: {
		path: "tests/e2e/login.spec.ts",
		added: 2,
		deleted: 2,
		status: "M",
		unified: DIFF_LOGIN,
	},
};
const LATER_DIFFS = { "src/cart/legacy-total.ts": DIFF_LEGACY };

/** Each chat's review, which the pane's buttons change. */
const chats = new Map([
	[
		"chat-release",
		{
			title: "Draft the release notes",
			folder: `${HOME}/src/storefront`,
			branch: "release-notes-4-2",
			worktree: `${HOME}/src/storefront/.hitchquill/worktrees/release-notes-4-2`,
			repoRoot: `${HOME}/src/storefront`,
			state: "running",
			unpushed: 2,
			uncommitted: 3,
			scopes: {
				"last turn": [files.notes],
				"this chat": [files.cart, files.notes, files.test],
				"working tree": [files.cart, files.notes, files.test, files.legacy],
			},
			mergeRequests: [
				{
					url: `${GIT}/shop/storefront/-/merge_requests/318`,
					iid: 318,
					label: "storefront !318",
					host: "git.example.com",
					project: "shop/storefront",
					title: "Cart subtotal counts every item; 4.2 release notes",
					state: "open",
					ci: releasePipeline(),
				},
				{
					url: `${GIT}/shop/storefront/-/merge_requests/309`,
					iid: 309,
					label: "storefront !309",
					host: "git.example.com",
					project: "shop/storefront",
					title: "Prices in the shopper's currency",
					state: "merged",
				},
			],
			jiraTickets: [
				{
					key: "SHOP-142",
					url: `${JIRA}/browse/SHOP-142`,
					title: "Cart subtotal ignores quantity",
					status: "In Progress",
					statusCategory: "inprogress",
					type: "Bug",
					assignee: "Robin Park",
					sprint: "Shop Sprint 21",
					priority: "P1",
					reporter: "Lee Moreau",
					description:
						"A cart line with three of the same item shows the price of one in the subtotal.\n\nSteps:\n* Add one item, set the quantity to 3\n* Open the cart: the subtotal shows one item's price",
					read: true,
				},
				{
					key: "SHOP-150",
					url: `${JIRA}/browse/SHOP-150`,
					title: "Release notes for 4.2",
					status: "To Do",
					statusCategory: "todo",
					type: "Task",
					assignee: null,
					read: true,
				},
			],
			workers: [
				{
					id: "agent-1",
					kind: "agent",
					title: "Check every price shows the shopper's currency",
					meta: "Sonnet 5.5 · 6m · 41 steps",
					status: "running",
					steps: [
						"Read src/money/format.ts",
						'Ran grep -rn "formatPrice(" src',
						"Thought for 3s",
					],
				},
				{
					id: "agent-3",
					kind: "agent",
					title: "Write tests for the delivery slot after a retry",
					meta: "Sonnet 5.5 · 3m · 18 steps",
					status: "running",
					steps: ["Read src/checkout/slot.ts", "Thought for 2s"],
				},
				{
					id: "agent-2",
					kind: "agent",
					title: "Review the release notes wording",
					meta: "Finished 2m ago",
					status: "done",
					steps: ["Finished: 2 suggestions, both applied"],
				},
				{
					id: "proc-dev",
					kind: "process",
					title: "npm run dev -- --port 5173",
					meta: "running 9m · pid 40211",
					status: "running",
					steps: ["ready on http://localhost:5173"],
				},
				{
					id: "proc-test",
					kind: "process",
					title: "npx vitest run src/cart",
					meta: "exited 1 · 1m ago",
					status: "failed",
					steps: ["FAIL src/cart/summary.test.ts > adds shipping"],
				},
			],
			processes: [
				{
					id: "proc-dev",
					label: "npm run dev -- --port 5173",
					status: "running 9m",
				},
				{ id: "req-31", label: "npx vitest run src/cart", status: "exit 1" },
				{ id: "req-30", label: "git log --oneline -12", status: "done" },
				{
					id: "req-29",
					label:
						"bash -c npm run build && du -sh dist && ls dist/assets | head",
					status: "done",
				},
			],
			files: [
				{ path: "src/cart/summary.ts", reason: "edited" },
				{ path: "docs/release-notes.md", reason: "edited" },
				{ path: "src/cart/summary.test.ts", reason: "created" },
				{ path: "src/money/format.ts", reason: "read" },
				{ path: "CHANGELOG.md", reason: "read" },
				{ path: "/tmp/release-draft.md", reason: "created" },
			],
			servers: [
				{
					url: "http://localhost:5173/",
					command: "npm run dev -- --port 5173",
					running: true,
				},
				{
					url: "http://localhost:6006/",
					command: "npm run storybook",
					running: false,
				},
			],
			deliverables: [
				{
					id: "d-notes",
					kind: "document",
					title: "Release notes 4.2",
					path: `${HOME}/HitchQuill/Release notes/release-notes-4-2.docx`,
					action: "created",
					at: minutes(4),
				},
				{
					id: "d-deck",
					kind: "presentation",
					title: "4.2 release walkthrough",
					path: `${HOME}/HitchQuill/Release notes/release-walkthrough.pptx`,
					action: "updated",
					at: minutes(18),
				},
				{
					id: "d-sheet",
					kind: "spreadsheet",
					title: "Fixed issues",
					path: `${HOME}/HitchQuill/Release notes/fixed-issues.xlsx`,
					shared: "https://artifacts.example.com/a/7kQ2",
					sharedAt: minutes(50),
					action: "updated",
					at: minutes(12),
				},
				{
					id: "d-page",
					kind: "page",
					title: "Release dashboard",
					url: "https://artifacts.example.com/a/R4x9",
					action: "created",
					at: minutes(35),
				},
			],
			model: "Opus 5.5",
			mode: "Agent",
			permission: "Ask before changes",
			context: {
				usedTokens: 61_400,
				limitTokens: 200_000,
				historyTokens: 52_100,
			},
		},
	],
	[
		"chat-flaky",
		{
			title: "Why is the login test flaky?",
			folder: `${HOME}/src/storefront`,
			branch: "fix-login-e2e-wait",
			repoRoot: `${HOME}/src/storefront`,
			state: "failed",
			unpushed: 0,
			uncommitted: 0,
			scopes: {
				"last turn": [files.login],
				"this chat": [files.login],
				"working tree": [],
			},
			mergeRequests: [
				{
					url: `${GIT}/shop/storefront/-/merge_requests/321`,
					iid: 321,
					label: "storefront !321",
					host: "git.example.com",
					project: "shop/storefront",
					title: "Login e2e waits for the account page",
					state: "open",
					ci: flakyPipeline(),
				},
			],
			jiraTickets: [
				{
					key: "SHOP-147",
					url: `${JIRA}/browse/SHOP-147`,
					title: "Login end-to-end test fails one run in five",
					status: "In Review",
					statusCategory: "inprogress",
					type: "Bug",
					assignee: "Robin Park",
					sprint: "Shop Sprint 21",
					priority: "P2",
					read: true,
				},
			],
			workers: [],
			processes: [
				{
					id: "req-12",
					label: "npx playwright test tests/e2e/login.spec.ts --repeat-each 20",
					status: "exit 1",
				},
				{ id: "req-11", label: "glab ci status", status: "done" },
			],
			files: [
				{ path: "tests/e2e/login.spec.ts", reason: "edited" },
				{ path: "playwright.config.ts", reason: "read" },
			],
			servers: [],
			deliverables: [],
			model: "Sonnet 5.5",
			mode: "Agent",
			permission: "Ask before changes",
			context: { usedTokens: 23_800, limitTokens: 200_000 },
		},
	],
	[
		"chat-onboarding",
		{
			title: "Plan the onboarding page",
			state: "waiting",
			scopes: { "last turn": [], "this chat": [], "working tree": [] },
			mergeRequests: [],
			jiraTickets: [],
			workers: [],
			processes: [],
			files: [
				{ path: `${HOME}/Documents/onboarding-notes.md`, reason: "read" },
			],
			servers: [],
			deliverables: [
				{
					id: "d-outline",
					kind: "document",
					title: "Onboarding page outline",
					path: `${HOME}/HitchQuill/Onboarding/outline.docx`,
					action: "created",
					at: minutes(7),
				},
			],
			plan: {
				text: "## Onboarding page for new teammates\n\nNew teammates ask the same questions in their first week, and the answers are spread across the help channel.\n\n## Steps\n\n1. Gather what people ask in their first week from the help channel.\n2. Write a short welcome with who to ask for what.\n3. Add a checklist.\n4. Link the three docs everyone reads first.\n5. Review it with two people who joined recently.\n\n## Verification\n\n- Both reviewers find what they need without asking.",
			},
			model: "Opus 5.5",
			mode: "Plan",
			permission: "Ask before changes",
			context: { usedTokens: 9_200, limitTokens: 200_000 },
		},
	],
]);

/** What a click can open: a command's whole output. */
const outputs = {
	"proc-dev":
		"> storefront@4.2.0 dev\n> vite --port 5173\n\n  VITE v6.2.0  ready in 412 ms\n\n  Local:   http://localhost:5173/\n  Network: use --host to expose",
	"proc-test":
		" FAIL  src/cart/summary.test.ts > cartSummary > adds shipping below the free threshold\nAssertionError: expected '€0.00' to be '€4.95'",
	"req-31":
		" FAIL  src/cart/summary.test.ts > cartSummary > adds shipping below the free threshold\nAssertionError: expected '€0.00' to be '€4.95'\n\n Test Files  1 failed (1)\n      Tests  1 failed | 1 passed (2)",
	"req-30":
		"a41c2e0 Cart subtotal counts every item\n9b0d7f1 Prices in the shopper's currency\n3e88a12 4.1.3",
	"req-29":
		"vite v6.2.0 building for production...\n214 modules transformed.\n1.9M\tdist\nindex-4f1a.js\nindex-9c2e.css",
	"req-12":
		"Running 20 tests using 4 workers\n  x 7 [chromium] login.spec.ts:18 signs in with a saved account (10.2s)\n  19 passed, 1 failed",
	"req-11": "Pipeline #88377 failed: e2e-chrome, e2e-safari",
};

const TRANSITIONS = [
	{ id: "11", to: "To Do", category: "new" },
	{ id: "21", to: "In Progress", category: "indeterminate" },
	{ id: "31", to: "In Review", category: "indeterminate" },
	{ id: "41", to: "Done", category: "done" },
	{ id: "51", to: "Blocked", category: "new" },
];
const PRIORITIES = [
	{ id: "1", name: "P0" },
	{ id: "2", name: "P1" },
	{ id: "3", name: "P2" },
	{ id: "4", name: "P3" },
];
const SPRINTS = [
	{ id: 2100, name: "Shop Backlog", state: "active" },
	{ id: 2101, name: "Shop Sprint 21", state: "active" },
	{ id: 2102, name: "Shop Sprint 22", state: "future" },
];
const people = [
	{ id: "p1", label: "Robin Park", sub: "robin.park@example.com" },
	{ id: "p2", label: "Lee Moreau", sub: "lee.moreau@example.com" },
	{ id: "p3", label: "Sam Okafor", sub: "sam.okafor@example.com" },
];
const epics = [
	{
		id: "SHOP-90",
		label: "Checkout you can trust",
		sub: "SHOP-90 · In Progress",
	},
	{
		id: "SHOP-75",
		label: "Faster product pages",
		sub: "SHOP-75 · In Progress",
	},
	{ id: "SHOP-60", label: "Gift cards", sub: "SHOP-60 · Open" },
];

/** The Jira editor's copy of each ticket, made from the card the first time. */
const editable = new Map();
function editableOf(key) {
	let ticket = editable.get(key);
	if (ticket) return ticket;
	const card = [...chats.values()]
		.flatMap((chat) => chat.jiraTickets)
		.find((item) => item.key === key);
	if (!card) throw new Error(`Couldn't read ${key}`);
	const person = people.find((item) => item.label === card.assignee);
	ticket = {
		key,
		url: card.url,
		projectKey: key.split("-")[0],
		title: card.title,
		description: card.description ?? "",
		assignee: person ? { accountId: person.id, name: person.label } : null,
		storyPoints: key === "SHOP-142" ? 3 : null,
		sprint: card.sprint
			? (SPRINTS.find((sprint) => sprint.name === card.sprint) ?? null)
			: null,
		status: {
			name: card.status,
			category:
				card.statusCategory === "todo"
					? "new"
					: card.statusCategory === "done"
						? "done"
						: "indeterminate",
		},
		priority: PRIORITIES.find((item) => item.name === card.priority) ?? null,
		parent:
			key === "SHOP-142"
				? { key: "SHOP-90", title: "Checkout you can trust" }
				: null,
		transitions: TRANSITIONS.filter((item) => item.to !== card.status),
		priorities: PRIORITIES,
	};
	editable.set(key, ticket);
	return ticket;
}

/** Tells the pane a chat's review changed, as the host does. */
function changed(sessionId) {
	emit({ topic: "review", sessionId });
}

function needChat(sessionId) {
	const chat = chats.get(sessionId);
	if (!chat) throw new Error("This chat has nothing to review");
	return chat;
}

/** A chat the preview has no review for, the way a new chat's looks. */
function plain(sessionId) {
	return {
		key: sessionId,
		sessionId,
		title: chatList.find((chat) => chat.id === sessionId)?.title ?? "New chat",
		state: "idle",
		changes: { scope: "last turn", added: 0, deleted: 0, files: [] },
		model: "Opus 5.5",
		mode: "Agent",
		permission: "Ask before changes",
		context: { usedTokens: 0, limitTokens: 200_000 },
	};
}

function snapshot({ sessionId, scope = "last turn" }) {
	const chat = chats.get(sessionId);
	if (!chat) return plain(sessionId);
	const list = chat.scopes[scope] ?? [];
	return {
		key: sessionId,
		sessionId,
		title: chat.title,
		...(chat.folder ? { folder: chat.folder } : {}),
		state: chat.state,
		...(chat.branch ? { branch: chat.branch } : {}),
		...(chat.worktree ? { worktree: chat.worktree } : {}),
		...(chat.repoRoot ? { repoRoot: chat.repoRoot } : {}),
		changes: {
			scope,
			added: list.reduce((sum, file) => sum + file.added, 0),
			deleted: list.reduce((sum, file) => sum + file.deleted, 0),
			files: list,
		},
		...(chat.unpushed !== undefined ? { unpushed: chat.unpushed } : {}),
		...(chat.uncommitted !== undefined
			? { uncommitted: chat.uncommitted }
			: {}),
		lastRunId: `run-${sessionId}`,
		mergeRequests: chat.mergeRequests,
		jiraTickets: chat.jiraTickets,
		model: chat.model,
		mode: chat.mode,
		permission: chat.permission,
		context: chat.context,
		workers: chat.workers,
		processes: chat.processes,
		files: chat.files,
		servers: chat.servers,
		deliverables: chat.deliverables,
		...(chat.plan ? { plan: chat.plan } : {}),
	};
}

function jobOf(chat, jobId) {
	const walk = (stages) => {
		for (const stage of stages ?? [])
			for (const entry of stage.jobs) {
				if (entry.id === jobId) return entry;
				const inner = walk(entry.downstream?.stages);
				if (inner) return inner;
			}
		return undefined;
	};
	for (const mr of chat.mergeRequests) {
		const found = walk(mr.ci?.stages);
		if (found) return found;
	}
	return undefined;
}

export const reviewHandlers = {
	"review.snapshot": snapshot,

	"review.diff": async ({ sessionId, path }) => {
		await wait(250);
		const chat = needChat(sessionId);
		const file = Object.values(chat.scopes)
			.flat()
			.find((entry) => entry.path === path);
		if (!file) throw new Error("That file is not in this chat's changes");
		return { unified: file.unified ?? LATER_DIFFS[path] ?? "" };
	},

	"review.openFile": ({ path, reveal }) => {
		console.info(`[preview] ${reveal ? "Show in folder" : "Open"} ${path}`);
		return { ok: true };
	},

	"review.processOutput": async ({ id }) => {
		await wait(200);
		if (!Object.hasOwn(outputs, id))
			throw new Error("That command's output is gone");
		return { output: outputs[id] };
	},

	"review.worker": async ({ sessionId, id, op, text }) => {
		const chat = needChat(sessionId);
		const worker = chat.workers.find((entry) => entry.id === id);
		if (!worker) throw new Error("That worker is not this chat's");
		if (op === "output") {
			await wait(200);
			return {
				lines:
					worker.kind === "process"
						? (outputs[id] ?? "").split("\n")
						: [
								"Read src/money/format.ts",
								'Ran grep -rn "formatPrice(" src (14 matches)',
								"Edited src/product/price-tag.tsx +3 -1",
								...(worker.steps ?? []),
							],
			};
		}
		if (op === "stop") {
			worker.status = worker.kind === "agent" ? "cancelled" : "failed";
			worker.meta = "Stopped just now";
		} else if (op === "dismiss")
			chat.workers = chat.workers.filter((entry) => entry !== worker);
		else if (op === "message")
			worker.steps = [`You: ${text}`, ...(worker.steps ?? [])].slice(0, 3);
		changed(sessionId);
		return { ok: true };
	},

	"review.workers": ({ sessionId, op, workerKind: kind }) => {
		const chat = needChat(sessionId);
		const mine = (worker) => !kind || worker.kind === kind;
		const going = (worker) =>
			worker.status === "running" || worker.status === "waiting";
		if (op === "stopAll")
			for (const worker of chat.workers)
				if (mine(worker) && going(worker)) {
					worker.status = worker.kind === "agent" ? "cancelled" : "failed";
					worker.meta = "Stopped just now";
				}
		if (op === "clearFinished")
			chat.workers = chat.workers.filter(
				(worker) => !mine(worker) || going(worker),
			);
		changed(sessionId);
		return { ok: true };
	},

	"review.removeMergeRequest": ({ sessionId, url }) => {
		const chat = needChat(sessionId);
		chat.mergeRequests = chat.mergeRequests.filter((mr) => mr.url !== url);
		changed(sessionId);
		return { ok: true };
	},

	"review.ciJob": async ({ sessionId, jobId, op }) => {
		const chat = needChat(sessionId);
		const found = jobOf(chat, jobId);
		if (!found) throw new Error("That job is not in this chat's pipelines");
		await wait(300);
		found.status = "running";
		found.seconds = 1;
		for (const mr of chat.mergeRequests)
			if (mr.ci && jobOf({ mergeRequests: [mr] }, jobId)) {
				mr.ci.status = "running";
				mr.ci.unfinished += 1;
			}
		console.info(`[preview] ${op} job ${jobId}`);
		changed(sessionId);
		return { ok: true };
	},

	"review.pipeline": ({ sessionId, url }) => {
		const chat = needChat(sessionId);
		const mr = chat.mergeRequests.find((entry) => entry.url === url);
		if (!mr) throw new Error("That merge request is not this chat's");
		return {
			label: mr.label,
			title: mr.title,
			host: mr.host,
			project: mr.project,
			url: mr.ci?.pipelineUrl ?? mr.url,
			ci: mr.ci,
		};
	},

	"review.openServer": ({ url }) => {
		window.open(url, "_blank", "noopener");
		return { ok: true };
	},

	"review.removeServer": ({ sessionId, url }) => {
		const chat = needChat(sessionId);
		chat.servers = chat.servers.filter((server) => server.url !== url);
		changed(sessionId);
		return { ok: true };
	},

	"review.deliverable": async ({ sessionId, id, op, visibility, page }) => {
		const chat = needChat(sessionId);
		const item = chat.deliverables.find((entry) => entry.id === id);
		if (!item) throw new Error("That file is not this chat's");
		if (op === "open" || op === "reveal") {
			console.info(`[preview] ${op} ${item.path ?? item.url}`);
			return { ok: true };
		}
		if (op === "openLink") {
			window.open(item.shared ?? item.url, "_blank", "noopener");
			return { ok: true };
		}
		if (op === "publish") {
			item.publishing = true;
			changed(sessionId);
			await wait(900);
			delete item.publishing;
			item.shared ??= `https://artifacts.example.com/a/${id.slice(2, 6)}`;
			item.sharedAt = Date.now();
			item.at = Date.now() - 1000;
			console.info(
				`[preview] published ${item.title} (${visibility ?? "as before"})`,
			);
			changed(sessionId);
			return { url: item.shared };
		}
		if (op === "delete") {
			console.info(`[preview] moved ${item.title} to the Trash (${page})`);
			chat.deliverables = chat.deliverables.filter((entry) => entry !== item);
			changed(sessionId);
			return { ok: true };
		}
		throw new Error("That is not something a file can do");
	},

	"review.jiraLoad": async ({ key }) => {
		await wait(300);
		return editableOf(key);
	},

	"review.jiraSprints": async () => {
		await wait(150);
		return { sprints: SPRINTS };
	},

	"review.jiraSearch": ({ list: kind, q }) => {
		const query = String(q ?? "").toLowerCase();
		const pool = kind === "assignee" ? people : epics;
		return {
			items: pool.filter(
				(item) =>
					!query ||
					item.label.toLowerCase().includes(query) ||
					item.id.toLowerCase().includes(query),
			),
		};
	},

	"review.jiraSave": async ({ key, changes }) => {
		await wait(400);
		const ticket = editableOf(key);
		const did = [];
		if (typeof changes.title === "string") {
			ticket.title = changes.title;
			did.push("title");
		}
		if (typeof changes.description === "string") {
			ticket.description = changes.description;
			did.push("description");
		}
		if ("storyPoints" in changes) {
			ticket.storyPoints = changes.storyPoints;
			did.push("story points");
		}
		if (changes.transitionId) {
			const to = TRANSITIONS.find((item) => item.id === changes.transitionId);
			if (to) {
				ticket.status = { name: to.to, category: to.category };
				ticket.transitions = TRANSITIONS.filter((item) => item !== to);
			}
			did.push("status");
		}
		if (changes.priorityId) {
			ticket.priority =
				PRIORITIES.find((item) => item.id === changes.priorityId) ??
				ticket.priority;
			did.push("priority");
		}
		if ("assignee" in changes) {
			const person = people.find((item) => item.id === changes.assignee);
			ticket.assignee = person
				? { accountId: person.id, name: person.label }
				: null;
			did.push("assignee");
		}
		if ("sprint" in changes) {
			ticket.sprint =
				changes.sprint === "backlog"
					? null
					: (SPRINTS.find((sprint) => sprint.id === changes.sprint) ?? null);
			did.push("sprint");
		}
		if ("parentKey" in changes) {
			const epic = epics.find((item) => item.id === changes.parentKey);
			ticket.parent = epic ? { key: epic.id, title: epic.label } : null;
			did.push("parent");
		}
		// The pane's card shows what was saved.
		for (const [sessionId, chat] of chats)
			for (const card of chat.jiraTickets)
				if (card.key === key) {
					card.title = ticket.title;
					card.status = ticket.status.name;
					card.assignee = ticket.assignee?.name ?? null;
					card.priority = ticket.priority?.name;
					card.sprint = ticket.sprint?.name;
					card.description = ticket.description;
					changed(sessionId);
				}
		return { did, ticket };
	},
};
