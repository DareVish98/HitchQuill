/**
 * Turns a cloud task's activity log into a timeline, for the task detail tab.
 *
 * The log is plain text the worker writes (apps/cloud-worker/src/log-writer.ts is
 * the source of truth for the grammar):
 *
 *   ▶ $ <command line>          a command starts
 *   ▶ <tool> <path or query>    any other step starts
 *   <lines>                     what the step printed, until
 *   ◀ done in 2.5s              it ends, or
 *   ◀ <result preview> in 2.5s  (a preview may go on over lines indented by two spaces)
 *   ? asked for approval: …     a request for approval
 *   ! error: …                  an error
 *   · refused: …                a note from the worker
 *   anything else, outside a step, is the agent's own words.
 *
 * Text is fed in chunk by chunk and only ever added to: each call returns the
 * rows that are new and the rows that changed, so a page can add to what it
 * shows and never redraw it. Pure and DOM-free so it can be tested.
 */
import { activityBucket, activitySummary, formatDuration } from "./chat-ui.mjs";

/** Lines of one step's output kept; older ones are dropped and counted. */
export const MAX_OUTPUT_LINES = 5_000;
/** Lines of output shown before the rest folds behind "Show all". */
export const OUTPUT_SHOWN_LINES = 40;
/** Rows kept in the timeline; older ones are dropped from the top. */
export const MAX_ROWS = 2_000;

export function newTimeline() {
	return {
		/** Every row still kept, oldest first. */
		rows: [],
		/** Steps started and not yet ended, oldest first. */
		open: [],
		/** The agent's text row that new text goes on, if the last row is one. */
		text: undefined,
		/** A line not finished yet (a chunk that did not end with a newline). */
		partial: "",
		partialAt: "",
		partialSeq: 0,
		nextId: 1,
		/** Rows dropped from the top to stay within MAX_ROWS. */
		dropped: 0,
	};
}

const SEPARATOR = /\r?\n/;

/** " in 2.5s" at the end of a result; the time the step took. */
const DURATION_AT_END = /\s+in (\d+(?:\.\d+)?)s$/;

/** Whether a step's result text says it did not work. */
export function looksFailed(result) {
	const first =
		String(result ?? "")
			.split("\n", 1)[0]
			?.trim() ?? "";
	if (!first) return false;
	if (/^(tool failed|failed|error|denied|refused)\b/i.test(first)) return true;
	const exit = first.match(/exited with (-?\d+)/i);
	return Boolean(exit && Number(exit[1]) !== 0);
}

/**
 * Feeds one chunk (`{ seq, at, text }`) of the activity log. Returns the changes:
 * `{ op: "add", row }`, `{ op: "update", row }` and `{ op: "drop", id }`, in the
 * order a page should apply them. A row added and changed in the same call is
 * reported once, as an add, in its final state.
 */
export function feedChunk(timeline, chunk) {
	const touched = new Map();
	const touch = (row, added = false) => {
		const known = touched.get(row.id);
		touched.set(row.id, { row, added: added || known?.added === true });
	};
	const text = `${timeline.partial}${chunk.text ?? ""}`;
	const lines = text.split(SEPARATOR);
	// The last piece is a line not finished yet unless the text ended with one.
	const rest = lines.pop() ?? "";
	const startAt = timeline.partial ? timeline.partialAt : chunk.at;
	const startSeq = timeline.partial ? timeline.partialSeq : chunk.seq;
	let first = true;
	let closing;
	const finishClosing = () => {
		if (!closing) return;
		const done = closing;
		closing = undefined;
		endStep(timeline, done, touch);
	};
	for (const line of lines) {
		const at = first ? startAt : chunk.at;
		const seq = first ? startSeq : chunk.seq;
		first = false;
		// A result preview goes on over lines indented by two spaces.
		if (closing && line.startsWith("  ")) {
			closing.lines.push(line.slice(2));
			continue;
		}
		finishClosing();
		if (line === "∴" || line.startsWith("∴ ")) {
			addThinking(timeline, line.slice(2), at, seq, touch);
		} else if (line.startsWith("▷ sub-agent: ")) {
			startSubAgent(
				timeline,
				line.slice("▷ sub-agent: ".length),
				at,
				seq,
				touch,
			);
		} else if (line.startsWith("↳∴ ")) {
			subAgentChild(timeline, "thinking", line.slice(3), at, touch);
		} else if (line.startsWith("↳▶ ")) {
			subAgentChild(timeline, "start", line.slice(3), at, touch);
		} else if (line.startsWith("↳◀ ")) {
			subAgentChild(timeline, "end", line.slice(3), at, touch);
		} else if (line.startsWith("↳ ")) {
			progressSubAgent(timeline, line.slice(2), touch);
		} else if (line.startsWith("◁ sub-agent ")) {
			endSubAgent(timeline, line.slice("◁ sub-agent ".length), at, touch);
		} else if (line.startsWith("▶ ")) {
			startStep(timeline, line.slice(2), at, seq, touch);
		} else if (line.startsWith("◀ ")) {
			closing = {
				step: timeline.open.shift(),
				lines: [line.slice(2)],
				at,
				seq,
			};
		} else if (/^[?!·] /.test(line)) {
			timeline.text = undefined;
			const row = {
				id: timeline.nextId++,
				kind: line[0] === "?" ? "approval" : line[0] === "!" ? "error" : "note",
				at,
				seq,
				text: line.slice(2),
			};
			timeline.rows.push(row);
			touch(row, true);
		} else if (timeline.open.length > 0) {
			// What the newest running step printed.
			const step = timeline.open[timeline.open.length - 1];
			step.output.push(line);
			if (step.output.length > MAX_OUTPUT_LINES) {
				step.output.shift();
				step.outputDropped++;
			}
			touch(step);
		} else {
			addText(timeline, line, at, seq, touch);
		}
	}
	finishClosing();
	timeline.partial = rest;
	timeline.partialAt = rest ? (first ? startAt : chunk.at) : "";
	timeline.partialSeq = rest ? (first ? startSeq : chunk.seq) : 0;
	const ops = [];
	for (const { row, added } of touched.values())
		ops.push({ op: added ? "add" : "update", row });
	// Added rows keep arrival order; updates follow.
	ops.sort((left, right) => rank(left) - rank(right));
	for (const op of trim(timeline)) ops.push(op);
	return ops;
}

const rank = (op) => (op.op === "add" ? 0 : 1);

/** The model's thinking (`∴ <line>`): one row per thought, its lines kept
 * together. */
function addThinking(timeline, line, at, seq, touch) {
	timeline.text = undefined;
	const last = timeline.rows[timeline.rows.length - 1];
	if (last?.kind === "thinking") {
		last.lines.push(line);
		touch(last);
		return;
	}
	const row = {
		id: timeline.nextId++,
		kind: "thinking",
		at,
		seq,
		lines: [line],
	};
	timeline.rows.push(row);
	touch(row, true);
}

function addText(timeline, line, at, seq, touch) {
	const last = timeline.rows[timeline.rows.length - 1];
	if (timeline.text && last === timeline.text) {
		timeline.text.lines.push(line);
		touch(timeline.text);
		return;
	}
	// Blank lines between steps are not a paragraph of their own.
	if (!line.trim()) return;
	const row = { id: timeline.nextId++, kind: "text", at, seq, lines: [line] };
	timeline.text = row;
	timeline.rows.push(row);
	touch(row, true);
}

/** A sub-agent the agent started (`▷ sub-agent: <title>`). */
function startSubAgent(timeline, title, at, seq, touch) {
	timeline.text = undefined;
	const row = {
		id: timeline.nextId++,
		kind: "subagent",
		at,
		seq,
		title,
		state: "running",
	};
	timeline.rows.push(row);
	touch(row, true);
}

/** The running sub-agent whose title starts `text` (the longest such title). */
function findSubAgent(timeline, text, separator) {
	let best;
	for (const row of timeline.rows) {
		if (row.kind !== "subagent" || row.state !== "running") continue;
		if (!text.startsWith(row.title + separator) && text !== row.title) continue;
		if (!best || row.title.length > best.title.length) best = row;
	}
	return best;
}

/** What a sub-agent is doing now (`↳ <title>: <message>`). */
function progressSubAgent(timeline, text, touch) {
	const row = findSubAgent(timeline, text, ": ");
	if (!row) return;
	row.latest = text.slice(row.title.length + 2);
	touch(row);
}

/** What a sub-agent thought or did (`↳∴ <title>: <thought>`, `↳▶ <title>:
 * <step>` when a step starts, `↳◀ <title>: <step>` when it is done), kept on its
 * row so the page can show it as a chat shows a sub-agent's work. */
function subAgentChild(timeline, kind, text, at, touch) {
	const row = findSubAgent(timeline, text, ": ");
	if (!row) return;
	const rest = text.slice(row.title.length + 2);
	row.children ??= [];
	if (kind === "thinking") {
		row.children.push({ kind: "thinking", at, text: rest });
	} else if (kind === "start") {
		row.children.push({ kind: "step", at, text: rest, state: "running" });
		row.latest = rest;
	} else {
		const open = [...row.children]
			.reverse()
			.find(
				(child) =>
					child.kind === "step" &&
					child.state === "running" &&
					child.text === rest,
			);
		if (open) {
			open.state = "done";
			open.endedAt = at;
		} else row.children.push({ kind: "step", at, text: rest, state: "done" });
	}
	touch(row);
}

/** How a sub-agent ended (`done: <title>` or `failed: <title>: <error>`). */
function endSubAgent(timeline, text, at, touch) {
	const failed = text.startsWith("failed: ");
	const rest = text.slice(failed ? "failed: ".length : "done: ".length);
	if (!failed && !text.startsWith("done: ")) return;
	const row = findSubAgent(timeline, rest, ": ");
	if (!row) return;
	row.state = failed ? "failed" : "done";
	row.endedAt = at;
	if (failed && rest.length > row.title.length + 2)
		row.error = rest.slice(row.title.length + 2);
	touch(row);
}

function startStep(timeline, title, at, seq, touch) {
	timeline.text = undefined;
	const isCommand = title.startsWith("$ ");
	const space = title.indexOf(" ");
	const tool = isCommand ? "run" : space > 0 ? title.slice(0, space) : title;
	const row = {
		id: timeline.nextId++,
		kind: "step",
		at,
		seq,
		tool,
		title,
		...(isCommand
			? { command: title.slice(2) }
			: space > 0
				? { target: title.slice(space + 1) }
				: {}),
		state: "running",
		output: [],
		outputDropped: 0,
	};
	timeline.rows.push(row);
	timeline.open.push(row);
	touch(row, true);
}

function endStep(timeline, closing, touch) {
	let step = closing.step;
	if (!step) {
		// The log starts part way (its beginning was dropped): a result with no
		// step before it.
		step = {
			id: timeline.nextId++,
			kind: "step",
			at: closing.at,
			seq: closing.seq,
			tool: "step",
			title: "A step that began earlier",
			orphan: true,
			state: "running",
			output: [],
			outputDropped: 0,
		};
		timeline.rows.push(step);
		touch(step, true);
	}
	let result = closing.lines.join("\n");
	const taken = result.match(DURATION_AT_END);
	if (taken) {
		step.durationMs = Math.round(Number(taken[1]) * 1_000);
		result = result.slice(0, taken.index);
	}
	step.endedAt = closing.at;
	// "done" says nothing more; a preview is what the step returned.
	if (result.trim() && result.trim() !== "done") step.result = result;
	step.state = looksFailed(result) ? "failed" : "done";
	touch(step);
}

/** Drops rows from the top past MAX_ROWS (never a step still running). */
function trim(timeline) {
	const ops = [];
	while (timeline.rows.length > MAX_ROWS) {
		const index = timeline.rows.findIndex(
			(row) => !timeline.open.includes(row),
		);
		if (index < 0) break;
		const [gone] = timeline.rows.splice(index, 1);
		if (timeline.text === gone) timeline.text = undefined;
		timeline.dropped++;
		ops.push({ op: "drop", id: gone.id });
	}
	return ops;
}

// ---------------------------------------------------------------- summaries

const READ_TOOLS = new Set([
	"readFile",
	"listDir",
	"glob",
	"gitInfo",
	"dataQuery",
	"readDocument",
	"readFolder",
	"chatHistory",
	"historySearch",
	"grepSearch",
	"semanticSearch",
	"webFetch",
	"webSearch",
	"browser",
	"mergeRequest",
	"screen",
]);
const EDIT_TOOLS = new Set([
	"applyPatch",
	"searchReplace",
	"editBatch",
	"writeDocument",
]);

/** The kind the chat's activity line files a tool under. */
export function kindOfTool(tool) {
	if (tool === "run") return "command";
	if (tool === "mcpTool") return "mcp";
	if (tool === "useSkill") return "skill";
	if (tool === "task") return "subagent";
	if (tool === "writeFile" || EDIT_TOOLS.has(tool)) return "edit";
	if (READ_TOOLS.has(tool)) return "read";
	return "tool";
}

/**
 * "Created 2 files, ran 4 commands, edited a file" for a run of steps, in the
 * order they were first done, with how many failed and are still running.
 */
export function summarizeSteps(steps) {
	const activity = {};
	const order = [];
	let failed = 0;
	let running = 0;
	let durationMs = 0;
	for (const step of steps) {
		const kind = kindOfTool(step.tool);
		const bucket =
			kind === "edit"
				? step.tool === "writeFile"
					? "created"
					: "edited"
				: activityBucket(kind, step.tool);
		if (bucket) {
			activity[bucket] = (activity[bucket] || 0) + 1;
			if (!order.includes(bucket)) order.push(bucket);
		}
		if (step.state === "failed") failed++;
		if (step.state === "running") running++;
		durationMs += step.durationMs ?? 0;
	}
	return {
		text: activitySummary(activity, order, failed) || "Steps",
		failed,
		running,
		durationMs,
	};
}

// ---------------------------------------------------------- what is happening

/** What a step is, in words: "$ pnpm test", "waiting for a sub-agent". */
export function describeStep(step) {
	if (step.tool === "waitFor")
		return `Waiting for a sub-agent to finish${step.target ? ` (${step.target.replace(/^task\s+/, "")})` : ""}`;
	if (step.tool === "task") return "Running a sub-agent";
	return step.title;
}

/**
 * For the compact row: what the task is doing now, what it has done so far, what
 * it last said and its last finished step, from a timeline fed with the
 * activity log. Pure; `nowMs` is the clock.
 */
export function nowSummary(timeline, nowMs = Date.now()) {
	const steps = timeline.rows.filter((row) => row.kind === "step");
	const running = timeline.open.filter((step) => step.state === "running");
	const newest = running[running.length - 1];
	const texts = timeline.rows.filter((row) => row.kind === "text");
	const said = texts[texts.length - 1];
	const finished = steps.filter((step) => step.state !== "running");
	const last = finished[finished.length - 1];
	const lastRow = timeline.rows[timeline.rows.length - 1];
	const lastAt = latestAt(
		lastRow?.endedAt,
		lastRow?.at,
		last?.endedAt,
		last?.at,
	);
	const since = (iso) => {
		const at = Date.parse(iso ?? "");
		return Number.isFinite(at) ? Math.max(0, nowMs - at) : undefined;
	};
	let now;
	if (newest)
		now = {
			text: describeStep(newest),
			code: newest.tool === "run",
			ms: since(newest.at),
			more: running.length - 1,
			verb: newest.tool === "waitFor" ? "waiting" : "running",
		};
	else if (lastRow)
		now = {
			text:
				lastRow.kind === "thinking"
					? "Thinking"
					: "Working out what to do next",
			ms: since(lastAt),
			more: 0,
			verb: "for",
		};
	const summary = steps.length ? summarizeSteps(steps) : undefined;
	const subs = timeline.rows.filter((row) => row.kind === "subagent");
	const subRunning = subs.filter((row) => row.state === "running").length;
	if (now && newest?.tool === "waitFor" && subRunning > 0)
		now.text = `Waiting for ${subRunning} sub-agent${subRunning === 1 ? "" : "s"} to finish`;
	const said_ = said ? said.lines.join(" ").replace(/\s+/g, " ").trim() : "";
	return {
		now,
		soFar: summary ? summary.text : "",
		subAgents: {
			started: subs.length,
			running: subRunning,
			failed: subs.filter((row) => row.state === "failed").length,
		},
		steps: steps.length,
		failed: summary?.failed ?? 0,
		lastSaid: said_.length > 160 ? `${said_.slice(0, 157)}…` : said_,
		lastStep: last
			? {
					text: describeStep(last),
					code: last.tool === "run",
					failed: last.state === "failed",
					at: last.endedAt || last.at,
				}
			: undefined,
	};
}

// -------------------------------------------------------------- raw lines

/**
 * The lines of one chunk of the pod's output, each with the time its chunk was
 * stored (shown once per run of lines in the same second by the page).
 */
export function rawLines(chunk) {
	const text = String(chunk.text ?? "");
	const lines = text.split(SEPARATOR);
	if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
	return lines.map((line, index) => ({
		at: chunk.at,
		seq: chunk.seq,
		first: index === 0,
		text: line,
	}));
}

// ----------------------------------------------------------------- display

/** HH:MM:SS in the person's time. */
export function clockSeconds(iso, locale) {
	const at = Date.parse(iso ?? "");
	return Number.isFinite(at)
		? new Date(at).toLocaleTimeString(locale, {
				hour: "2-digit",
				minute: "2-digit",
				second: "2-digit",
			})
		: "";
}

/** The most recent time in the activity chunks, as an ISO string, or "". */
export function latestAt(...times) {
	let best = 0;
	for (const time of times) {
		const at = Date.parse(time ?? "");
		if (Number.isFinite(at) && at > best) best = at;
	}
	return best ? new Date(best).toISOString() : "";
}

/** "Started 09:55 · ran for 38m" / "· running for 38m". */
export function elapsedLine(task, now = Date.now(), locale) {
	const start = Date.parse(task?.createdAt ?? "");
	if (!Number.isFinite(start)) return "";
	const endAt = task.live ? now : Date.parse(task.updatedAt ?? "");
	const end = Number.isFinite(endAt) ? endAt : now;
	const span = Math.max(0, end - start);
	const clock = new Date(start).toLocaleTimeString(locale, {
		hour: "2-digit",
		minute: "2-digit",
	});
	const length =
		span >= 60_000
			? formatDuration(span).replace(/ \d+s$/, "")
			: formatDuration(span);
	return `Started ${clock} · ${task.live ? "running" : "ran"} for ${length}`;
}

/** How a task's state reads in its pill. */
export function statusPill(task) {
	if (!task) return { text: "Not in your list", state: "stopped" };
	if (task.cancelling) return { text: "Cancelling…", state: "running" };
	if (task.approval && task.live)
		return { text: "Waiting for your approval", state: "waiting" };
	return { text: task.label || task.status, state: task.state || "running" };
}
