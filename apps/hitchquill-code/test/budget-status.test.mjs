import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { transformSync } from "esbuild";

const read = (path) =>
	readFile(new URL(`../extension/${path}`, import.meta.url), "utf8");
const [
	budgetTs,
	chatTs,
	chatJs,
	chatCss,
	libraryTs,
	libraryJs,
	extensionTs,
	serviceTs,
] = await Promise.all([
	read("src/budget.ts"),
	read("src/chat.ts"),
	read("media/chat.js"),
	read("media/chat.css"),
	read("src/library.ts"),
	read("media/library.js"),
	read("src/extension.ts"),
	read("src/budgetService.ts"),
]);
const previewChat = await readFile(
	new URL("../preview/chat.html", import.meta.url),
	"utf8",
);

const mod = { exports: {} };
new Function(
	"module",
	"exports",
	transformSync(budgetTs, {
		loader: "ts",
		format: "cjs",
		target: "node20",
	}).code,
)(mod, mod.exports);
const {
	parseBudgetStatus,
	shouldRefresh,
	BUDGET_REFRESH,
	msUntilReset,
	RESET_GRACE_MS,
	RESET_RETRY_MS,
	MAX_TIMER_MS,
} = mod.exports;

const good = {
	enabled: true,
	edition: "business",
	limitMicros: "200000000",
	startingLimitMicros: "200000000",
	usedMicros: "170000000",
	usedPercent: 85,
	level: 85,
	dismissed: false,
	periodStart: "2026-11-01T00:00:00.000Z",
	resetsAt: "2026-12-01T00:00:00.000Z",
	showRequestAction: true,
	minRequestPercent: 40,
	pendingRequest: null,
	amounts: [
		{ amountMicros: "50000000", newLimitMicros: "250000000", instant: true },
		{ amountMicros: "100000000", newLimitMicros: "300000000", instant: true },
	],
};

test("reads the server's status and keeps only what is expected", () => {
	const status = parseBudgetStatus(good);
	assert.equal(status.enabled, true);
	assert.equal(status.edition, "business");
	assert.equal(status.level, 85);
	assert.equal(status.amounts.length, 2);
	assert.equal(status.amounts[0].instant, true);
	assert.equal(status.pendingRequest, null);
	// Extra fields are dropped, so a newer server cannot push surprises into the page.
	assert.equal(
		parseBudgetStatus({ ...good, surprise: "<img src=x>" }).surprise,
		undefined,
	);
});

test("limits off, an older server and a proxy page all mean show nothing", () => {
	assert.equal(
		parseBudgetStatus({ enabled: false, edition: "developer" }),
		undefined,
	);
	assert.equal(parseBudgetStatus(undefined), undefined);
	assert.equal(parseBudgetStatus(null), undefined);
	assert.equal(parseBudgetStatus("<html>502</html>"), undefined);
	assert.equal(parseBudgetStatus([]), undefined);
	assert.equal(parseBudgetStatus({ error: "not found" }), undefined);
});

test("a malformed status is refused rather than half drawn", () => {
	for (const broken of [
		{ ...good, limitMicros: "400.50" },
		{ ...good, limitMicros: 400 },
		{ ...good, usedMicros: "-1" },
		{ ...good, usedPercent: "85" },
		{ ...good, periodStart: 123 },
		{ ...good, amounts: "none" },
		{
			...good,
			amounts: [{ amountMicros: "x", newLimitMicros: "1", instant: true }],
		},
		{
			...good,
			amounts: [{ amountMicros: "1", newLimitMicros: "2.5", instant: true }],
		},
	])
		assert.equal(
			parseBudgetStatus(broken),
			undefined,
			JSON.stringify(broken).slice(0, 80),
		);
});

test("defaults are safe: no level, not dismissed, the button on, developer", () => {
	const status = parseBudgetStatus({
		enabled: true,
		limitMicros: "400000000",
		usedMicros: "0",
		usedPercent: 0,
		periodStart: "a",
		resetsAt: "b",
		amounts: [],
	});
	assert.equal(status.level, null);
	assert.equal(status.dismissed, false);
	assert.equal(status.showRequestAction, true);
	assert.equal(status.edition, "developer");
	assert.equal(status.startingLimitMicros, "400000000");
	assert.equal(status.pendingRequest, null);
});

test("a pending request is read, or dropped if it is incomplete", () => {
	const pending = {
		id: "r1",
		amountMicros: "100000000",
		newLimitMicros: "900000000",
		createdAt: "2026-11-17T10:00:00.000Z",
		version: 2,
	};
	assert.deepEqual(
		parseBudgetStatus({ ...good, pendingRequest: pending }).pendingRequest,
		pending,
	);
	assert.equal(
		parseBudgetStatus({ ...good, pendingRequest: { id: "r1" } }).pendingRequest,
		null,
	);
	assert.equal(
		parseBudgetStatus({ ...good, pendingRequest: { ...pending, version: "2" } })
			.pendingRequest,
		null,
	);
});

test("status is read at start-up and when forced, never closer than the minimum gap", () => {
	const now = 1_000_000;
	assert.equal(shouldRefresh(now, undefined, "start"), true);
	assert.equal(shouldRefresh(now, now - 1, "start"), true);
	assert.equal(shouldRefresh(now, now - 1, "forced"), true);
	// Never asked yet: any reason may.
	assert.equal(shouldRefresh(now, undefined, "timer"), true);
	assert.equal(shouldRefresh(now, undefined, "focus"), true);
	// Too soon after the last ask.
	assert.equal(shouldRefresh(now, now - 1_000, "run-finished"), false);
	assert.equal(
		shouldRefresh(now, now - (BUDGET_REFRESH.minGapMs - 1), "timer"),
		false,
	);
	// After a run, once the gap has passed.
	assert.equal(
		shouldRefresh(now, now - BUDGET_REFRESH.minGapMs, "run-finished"),
		true,
	);
	// Coming back to the window: only if it has been a while.
	assert.equal(shouldRefresh(now, now - 30_000, "focus"), false);
	assert.equal(
		shouldRefresh(now, now - BUDGET_REFRESH.focusAfterMs, "focus"),
		true,
	);
});

test("the chat page has the banner strip, its styles, and the preview matches", () => {
	const strip =
		'<div id="budget-banner" class="action-banner budget-banner" role="status" hidden><span id="budget-banner-text" class="budget-banner-text"></span><div id="budget-banner-actions" class="action-banner-actions"></div></div>';
	assert.ok(chatTs.includes(strip), "chat.ts renders the banner strip");
	assert.ok(previewChat.includes(strip), "preview/chat.html mirrors it");
	// It sits directly above the strip for Plan-mode suggestions, above the text box.
	assert.ok(
		chatTs.indexOf(strip) < chatTs.indexOf('<div id="action-banner"'),
		"the usage strip comes before the action strip",
	);
	assert.match(chatTs, /media", "budget\.css"/);
	assert.match(chatTs, /<link rel="stylesheet" href="\$\{budgetStyleUri\}">/);
	assert.match(libraryTs, /media\("budget\.css"\)/);
});

test("the chat and the Library are wired to the one budget service", () => {
	// Host: read at start-up, forwarded to every chat and the Library, refreshed after a run.
	assert.match(extensionTs, /new BudgetService\(daemon, output\)/);
	assert.match(extensionTs, /setBudgetService\(budget\)/);
	assert.match(extensionTs, /budget\.start\(\)/);
	assert.match(chatTs, /budget\.onDidChange\(\(\) => this\.postBudget\(\)\)/);
	assert.match(chatTs, /type: "budgetStatus"/);
	assert.match(chatTs, /budgetService\(\)\?\.noteRunFinished\(\)/);
	assert.match(chatTs, /message\.type === "budgetRequest"/);
	assert.match(chatTs, /message\.type === "budgetDismiss"/);
	assert.match(
		libraryTs,
		/message\.type === "budgetRequest" \|\| message\.type === "budgetCancel"/,
	);
	assert.match(libraryTs, /type: "budgetStatus"/);
	// Webviews: draw it, send the person's actions back, and answer from the host.
	assert.match(
		chatJs,
		/import \{ openBudgetDialog \} from "\.\/budget-dialog\.mjs"/,
	);
	assert.match(chatJs, /data\.type === "budgetStatus"/);
	assert.match(chatJs, /data\.type === "budgetRequestResult"/);
	assert.match(chatJs, /type: "budgetDismiss"/);
	assert.match(libraryJs, /message\.type === "budgetStatus"/);
	assert.match(libraryJs, /usage: \(usage\) => \[budgetCard\(\), /);
	assert.match(libraryJs, /type: "budgetCancel"/);
});

test("the banner and the card are quiet by default and use only theme tokens", async () => {
	const css = await read("media/budget.css");
	// No literal colours: everything follows the theme.
	assert.equal(
		/#[0-9a-fA-F]{3,8}\b/.test(css.replace(/rgb\(0 0 0 \/ 0\.5\)/g, "")),
		false,
	);
	assert.match(css, /\.budget-banner\[hidden\]/);
	assert.match(css, /\.budget-banner\[data-tone="limit"\]/);
	// The chat itself never prints a meter or a running total: the status is only
	// read to decide whether to warn, and the only dollar amounts are in the
	// warning text and the dialog.
	assert.equal(
		/budget-ring|budget-meter|spend-chip/.test(chatJs + chatTs + chatCss),
		false,
	);
});

test("the service reads with the signed-in token and never throws into the UI", () => {
	assert.match(serviceTs, /\/v1\/budget\/status/);
	assert.match(serviceTs, /authorization: `Bearer \$\{token\}`/);
	assert.match(serviceTs, /redirect: "manual"/);
	assert.match(serviceTs, /AbortSignal\.timeout/);
	// A failed read keeps what was shown; a missing sign-in shows nothing.
	assert.match(serviceTs, /Keep what we had/);
	assert.match(serviceTs, /if \(!token\) return this\.set\(undefined\)/);
});

test("a run stopped at the limit reaches the chat as the limit banner", () => {
	// Host: the run's error event carries a code; the chat is told and the status is read again.
	assert.match(
		chatTs,
		/event\.type === "error" && event\.code === "budget_exhausted"/,
	);
	assert.match(chatTs, /this\.post\(\{ type: "budgetRefused" \}\)/);
	// Webview: it keeps the stop until the person's limit or month changes, never an arbitrary percent.
	assert.match(chatJs, /data\.type === "budgetRefused"/);
	assert.match(
		chatJs,
		/bannerFor\(budgetStatus, \{ refused: budgetRefused \}\)/,
	);
	assert.match(chatJs, /budgetLimitKey\(budgetStatus\) !== budgetRefusedFor/);
	assert.match(chatJs, /status\.limitMicros\}\|\$\{status\.periodStart\}/);
});

test("the app asks again the moment the month turns over, so a limit banner does not outlive it", () => {
	const end = Date.parse("2026-12-01T00:00:00.000Z");
	// A window left open at 23:50: wait for midnight plus a short grace.
	assert.equal(
		msUntilReset(good.resetsAt, end - 10 * 60_000),
		10 * 60_000 + RESET_GRACE_MS,
	);
	// Right at midnight the server has turned over after the grace.
	assert.equal(msUntilReset(good.resetsAt, end), RESET_GRACE_MS);
	// Past it and still the old answer (offline, say): try again soon.
	assert.equal(msUntilReset(good.resetsAt, end + 5_000), RESET_RETRY_MS);
	// A reset more than a timer can wait is reached in steps.
	assert.equal(
		msUntilReset(good.resetsAt, end - 40 * 86_400_000),
		MAX_TIMER_MS,
	);
	// No usable time, no timer.
	assert.equal(msUntilReset(undefined, end), undefined);
	assert.equal(msUntilReset("soon", end), undefined);
});

test("the service schedules that check from every answer and clears it on dispose", () => {
	assert.match(serviceTs, /scheduleReset\(\)/);
	assert.match(serviceTs, /msUntilReset\(this\.current\?\.resetsAt/);
	assert.match(serviceTs, /clearTimeout\(this\.resetTimer\)/);
});

test("the chat gives the at-limit banner no Dismiss button", () => {
	assert.match(chatJs, /if \(model\.dismissible\)/);
});
