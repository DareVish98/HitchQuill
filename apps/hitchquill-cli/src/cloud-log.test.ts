import { describe, expect, it } from "vitest";
import {
	clockOf,
	formatChunks,
	formatMatches,
	nowSummary,
	spanText,
	subAgentCountsOf,
	subAgentLine,
	subAgentWaitingNote,
} from "./cloud-log.js";

const at = "2026-11-22T09:55:07Z";
// The person's time, whatever zone the tests run in.
const stamp = (() => {
	const date = new Date(at);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
})();

describe("how a log is printed", () => {
	it("stamps each chunk's first line in local time and lines the rest up under it", () => {
		expect(clockOf(at)).toBe(stamp);
		expect(clockOf("not a time")).toBe("--:--:--");
		expect(
			formatChunks([
				{ at, text: "▶ $ git status\nOn branch main\n" },
				{ at, text: "◀ done in 0.1s" },
			]),
		).toEqual([
			`${stamp}  ▶ $ git status`,
			`${" ".repeat(stamp.length)}  On branch main`,
			`${stamp}  ◀ done in 0.1s`,
		]);
	});

	it("prints matches as time, two spaces, the line", () => {
		expect(formatMatches([{ at, line: "FAIL parser" }])).toEqual([
			`${stamp}  FAIL parser`,
		]);
	});

	it("says a duration like a person would", () => {
		expect(spanText(30)).toBe("30s");
		expect(spanText(60)).toBe("1m");
		expect(spanText(1950)).toBe("32m 30s");
		expect(spanText(3_900)).toBe("1h 5m");
		expect(spanText(-3)).toBe("0s");
	});
});

describe("sub-agent counts", () => {
	it("reads them off a run only when it started some, as plain numbers", () => {
		expect(subAgentCountsOf({})).toBeUndefined();
		expect(subAgentCountsOf({ subAgentsStarted: 0 })).toBeUndefined();
		expect(subAgentCountsOf(undefined)).toBeUndefined();
		expect(
			subAgentCountsOf({
				subAgentsStarted: 7,
				subAgentsRunning: 7,
				subAgentsWaiting: 5,
			}),
		).toEqual({ started: 7, running: 7, waiting: 5 });
		expect(
			subAgentCountsOf({ subAgentsStarted: "7", subAgentsRunning: -1 }),
		).toBeUndefined();
	});

	it("words them as the editor does", () => {
		expect(subAgentLine({ started: 7, running: 7, waiting: 5 })).toBe(
			"7 sub-agents · 5 waiting for approval · 2 running",
		);
		expect(subAgentLine({ started: 1, running: 0, waiting: 0 })).toBe(
			"1 sub-agent · all finished",
		);
		// More waiting than running cannot be: it is clamped.
		expect(subAgentLine({ started: 2, running: 1, waiting: 9 })).toBe(
			"2 sub-agents · 1 waiting for approval",
		);
		expect(subAgentLine(undefined)).toBe("");
	});

	it("says what waiting means, only when something waits", () => {
		expect(subAgentWaitingNote({ started: 3, running: 3, waiting: 0 })).toBe(
			"",
		);
		expect(subAgentWaitingNote(undefined)).toBe("");
		expect(subAgentWaitingNote({ started: 3, running: 3, waiting: 1 })).toMatch(
			/^That one is waiting on an approval that nothing has answered/,
		);
		expect(subAgentWaitingNote({ started: 3, running: 3, waiting: 2 })).toMatch(
			/^Those are waiting on an approval/,
		);
	});
});

describe("what the task is doing now", () => {
	const t = (minutesAgo: number) =>
		new Date(
			Date.parse("2026-11-22T10:30:00Z") - minutesAgo * 60_000,
		).toISOString();
	const now = Date.parse("2026-11-22T10:30:00Z");

	it("says the step that is running, and for how long", () => {
		expect(
			nowSummary(
				[
					{ at: t(9), text: "▶ $ git status\n◀ done in 0.1s\n" },
					{
						at: t(3),
						text: "Running the suite.\n▶ $ pnpm test\nsome output\n",
					},
				],
				now,
			),
		).toEqual({ now: "$ pnpm test (running 3m)" });
	});

	it("calls a wait on a sub-agent that, and names the newest of several running steps (an end closes the oldest)", () => {
		expect(
			nowSummary([{ at: t(29), text: "▶ waitFor task task-673\n" }], now),
		).toEqual({ now: "waiting for a sub-agent to finish (waiting 29m)" });
		expect(
			nowSummary(
				[{ at: t(5), text: "▶ $ one\n▶ $ two\n◀ done in 1s\n▶ $ three\n" }],
				now,
			)?.now,
		).toBe("$ three (running 5m)");
	});

	it("when nothing runs, says it is working out what to do next, and what it last said", () => {
		expect(
			nowSummary(
				[
					{
						at: t(2),
						text: "Tests pass.\n▶ readFile a.ts\n◀ the file text\n  more of the preview\n· note\nNow editing the parser.\n",
					},
				],
				now,
			),
		).toEqual({
			now: "working out what to do next",
			lastSaid: "Now editing the parser.",
		});
	});

	it("does not take a step's output or a result preview for the agent's words", () => {
		const view = nowSummary(
			[
				{
					at: t(2),
					text: "Agent said this.\n▶ $ ls\nfile one\nfile two\n◀ done in 0s\n",
				},
			],
			now,
		);
		expect(view?.lastSaid).toBe("Agent said this.");
	});

	it("copes with a window that starts part way through a step, and with no log", () => {
		expect(
			nowSummary(
				[{ at: t(2), text: "tail of some output\n◀ done in 2s\n" }],
				now,
			)?.now,
		).toBe("working out what to do next");
		expect(nowSummary([], now)).toBeUndefined();
		expect(nowSummary([{ at: t(1), text: "\n\n" }], now)).toBeUndefined();
	});

	it("cuts a long last sentence", () => {
		const view = nowSummary(
			[{ at: t(1), text: `${"word ".repeat(80)}\n` }],
			now,
		);
		expect(view?.lastSaid?.length).toBeLessThanOrEqual(160);
		expect(view?.lastSaid?.endsWith("…")).toBe(true);
	});
});
