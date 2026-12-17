// How `hqai cloud logs`, `status` and `follow` word what a cloud task did.
// Pure, so it is tested without a server. The editor words the same things in
// apps/hitchquill-code/extension/media (cloud-quiet.mjs, cloud-task-parse.mjs); the
// CLI keeps its own small copy rather than importing across apps.

export type LogChunk = { seq?: number; at: string; text: string };

const pad = (value: number) => String(value).padStart(2, "0");

/** `HH:MM:SS` in the person's time, or dashes when the time is unusable. */
export function clockOf(iso: string): string {
	const at = new Date(iso);
	if (Number.isNaN(at.getTime())) return "--:--:--";
	return `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
}

/** The log as lines: each chunk's first line carries when it was stored, the
 * rest are indented to line up under it. */
export function formatChunks(chunks: readonly LogChunk[]): string[] {
	const lines: string[] = [];
	for (const chunk of chunks) {
		const body = chunk.text.endsWith("\n")
			? chunk.text.slice(0, -1)
			: chunk.text;
		const stamp = clockOf(chunk.at);
		body.split("\n").forEach((line, index) => {
			lines.push(`${index === 0 ? stamp : " ".repeat(stamp.length)}  ${line}`);
		});
	}
	return lines;
}

/** Search results: the matching lines, each with when its chunk was stored. */
export function formatMatches(
	matches: ReadonlyArray<{ at: string; line: string }>,
): string[] {
	return matches.map((match) => `${clockOf(match.at)}  ${match.line}`);
}

/** "1950s" as "32m 30s", for a person. */
export function spanText(seconds: number): string {
	const total = Math.max(0, Math.round(Number(seconds) || 0));
	if (total < 60) return `${total}s`;
	const minutes = Math.floor(total / 60);
	const rest = total % 60;
	if (minutes < 60) return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export type SubAgentCounts = {
	started: number;
	running: number;
	waiting: number;
};

/** The sub-agent counts a worker reports on a run, when it started any. */
export function subAgentCountsOf(source: unknown): SubAgentCounts | undefined {
	if (!source || typeof source !== "object") return undefined;
	const record = source as Record<string, unknown>;
	const count = (key: string) => {
		const value = record[key];
		return typeof value === "number" && Number.isFinite(value) && value >= 0
			? Math.floor(value)
			: 0;
	};
	const started = count("subAgentsStarted");
	if (started <= 0) return undefined;
	return {
		started,
		running: count("subAgentsRunning"),
		waiting: count("subAgentsWaiting"),
	};
}

/** "7 sub-agents · 5 waiting for approval · 2 running". */
export function subAgentLine(counts: SubAgentCounts | undefined): string {
	if (!counts || counts.started <= 0) return "";
	const waiting = Math.min(counts.running, counts.waiting);
	const parts = [
		`${counts.started} sub-agent${counts.started === 1 ? "" : "s"}`,
	];
	if (waiting > 0) parts.push(`${waiting} waiting for approval`);
	if (counts.running - waiting > 0)
		parts.push(`${counts.running - waiting} running`);
	if (counts.running === 0) parts.push("all finished");
	return parts.join(" · ");
}

/** What it means when sub-agents are waiting; nothing when none are. */
export function subAgentWaitingNote(
	counts: SubAgentCounts | undefined,
): string {
	if (!counts) return "";
	const waiting = Math.min(counts.running, counts.waiting);
	if (waiting <= 0) return "";
	return `${waiting === 1 ? "That one is" : "Those are"} waiting on an approval that nothing has answered. If it stays like this, cancel the task and start it again; what it saved to its branch is kept.`;
}

/**
 * What the task is doing now, from the newest part of its activity log (the
 * worker's grammar: `▶ ` starts a step, `◀ ` ends the oldest open one, other
 * marker lines are notes and sub-agent lines, anything else outside a step is
 * the agent's own words). A step still open is what it is doing; otherwise it is
 * working out what to do next, and the agent's last words are given.
 */
export function nowSummary(
	chunks: readonly LogChunk[],
	nowMs: number = Date.now(),
): { now: string; lastSaid?: string } | undefined {
	const open: Array<{ title: string; at: string }> = [];
	let lastSaid: string | undefined;
	let afterEnd = false;
	let any = false;
	for (const chunk of chunks) {
		for (const line of chunk.text.split("\n")) {
			if (!line.trim()) continue;
			any = true;
			if (line.startsWith("▶ ")) {
				open.push({ title: line.slice(2), at: chunk.at });
				afterEnd = false;
			} else if (line.startsWith("◀ ")) {
				open.shift();
				afterEnd = true;
			} else if (afterEnd && line.startsWith("  ")) {
				// The rest of a result preview.
			} else if (/^(\? |! |· |▷ |↳ |◁ )/.test(line)) {
				afterEnd = false;
			} else if (open.length === 0) {
				lastSaid = line.trim();
				afterEnd = false;
			}
		}
	}
	if (!any) return undefined;
	const newest = open[open.length - 1];
	if (newest) {
		const since = Date.parse(newest.at);
		const span = Number.isFinite(since)
			? spanText((nowMs - since) / 1000)
			: undefined;
		const waiting = /^waitFor\b/.test(newest.title);
		const what = waiting ? "waiting for a sub-agent to finish" : newest.title;
		const verb = waiting ? "waiting" : "running";
		return { now: span ? `${what} (${verb} ${span})` : what };
	}
	return {
		now: "working out what to do next",
		...(lastSaid
			? {
					lastSaid:
						lastSaid.length > 160 ? `${lastSaid.slice(0, 157)}…` : lastSaid,
				}
			: {}),
	};
}
