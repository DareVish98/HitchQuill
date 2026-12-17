/**
 * The ledger of one chat's run: what the user said and decided, and what the
 * agent has already done and learned. Written by the harness as things happen
 * (no model decides what is worth remembering), and replayed whenever the
 * conversation is rebuilt (an 80-call restart, a compaction), so those steps
 * can drop old tool output and still not forget a plan, an answer, or work
 * that was already done.
 */

export type LedgerWork = {
	key: string;
	kind: "read" | "search" | "edit" | "run";
	/** What was done, as a person would say it: "read docs/a.md". */
	label: string;
	/** The file or command this concerns (paths are what an edit invalidates). */
	target: string;
	ok: boolean;
	/** What came of it, written by the harness from the result. */
	digest: string;
	/** A better one-liner written by a small model at a restart, when it ran. */
	note?: string;
	/** The whole result, when it is small enough to keep word for word: then
	 * nothing needs guessing from a note and nothing needs reading again. */
	full?: string;
	/** A file this entry read was changed by the agent afterwards. */
	stale?: boolean;
	seq: number;
};

type Row =
	| { r: "u"; t: string; b?: string }
	| { r: "q"; q: string; a: string }
	| { r: "p"; p: string; o: string }
	| { r: "s"; t: string }
	| ({ r: "w" } & LedgerWork);

const MAX_USER = 40;
const MAX_QA = 8;
const MAX_WORK = 60;
const MAX_SAID = 30;
const MAX_PLAN_CHARS = 5_000;
/** A read or search result up to this size is kept whole; bigger ones are not. */
const FULL_READ_CHARS = 6_000;
const FULL_SEARCH_CHARS = 2_000;
/** All the verbatim results one render carries: the largest first, since those cost most to fetch again. */
const FULL_BUDGET_CHARS = 40_000;

export function oneLine(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** `readFile` and `read_file` are the same tool. */
export function toolKey(name: string): string {
	return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

const READS = new Set(["read_file"]);
const SEARCHES = new Set([
	"grep_search",
	"grep",
	"glob",
	"semantic_search",
	"list_dir",
	"search",
	"web_search",
	"web_fetch",
	"history_search",
	"chat_history",
]);
const EDITS = new Set([
	"edit_file",
	"write_file",
	"apply_patch",
	"search_replace",
	"edit_batch",
]);

function stringArg(args: Record<string, unknown>, ...names: string[]): string {
	for (const name of names) {
		const value = args[name];
		if (typeof value === "string" && value.trim()) return value.trim();
		if (typeof value === "number") return String(value);
	}
	return "";
}

export type LedgerCall = { name: string; args: Record<string, unknown> };

type Described = {
	kind: LedgerWork["kind"];
	key: string;
	target: string;
	label: string;
};

function describe(call: LedgerCall): Described | undefined {
	const name = toolKey(call.name);
	const args = call.args;
	let kind: LedgerWork["kind"];
	if (READS.has(name)) kind = "read";
	else if (SEARCHES.has(name)) kind = "search";
	else if (EDITS.has(name)) kind = "edit";
	else if (name === "run") kind = "run";
	else return undefined;
	let target: string;
	const many =
		kind === "read" && Array.isArray(args.paths)
			? args.paths.filter((x): x is string => typeof x === "string" && !!x)
			: [];
	if (many.length) target = many.join(", ");
	else if (kind === "read" || kind === "edit")
		target = stringArg(args, "path", "file", "file_path") || "(several files)";
	else if (kind === "run") target = oneLine(stringArg(args, "command"), 140);
	else
		target = oneLine(
			stringArg(args, "pattern", "query", "url", "glob", "path") ||
				JSON.stringify(args),
			120,
		);
	if (!target) return undefined;
	const offset = stringArg(args, "offset");
	const limit = stringArg(args, "limit");
	const range =
		kind === "read"
			? `${offset ? `:${offset}` : ""}${limit ? `+${limit}` : ""}`
			: "";
	const label =
		kind === "read"
			? `read ${target}${range}`
			: kind === "edit"
				? `changed ${target}`
				: kind === "run"
					? `ran \`${target}\``
					: `${name.replace(/_/g, " ")} ${target}`;
	return { kind, key: `${kind}:${name}:${target}${range}`, target, label };
}

export class RunLedger {
	private users: Array<{ t: string; b?: string }> = [];
	private qas: Array<{ q: string; a: string }> = [];
	private plan: { p: string; o: string } | undefined;
	private said: string[] = [];
	private work = new Map<string, LedgerWork>();
	/** Output kept until a model digest is written for it (or it is dropped). */
	private raw = new Map<string, string>();
	private seq = 0;

	// ----- decisions -----

	/** A message from the user; `before` is the agent text it answered. */
	noteUser(text: string, before?: string): void {
		const flat = text.replace(/\s+/g, " ").trim();
		if (!flat) return;
		const entry: { t: string; b?: string } = { t: oneLine(flat, 1_500) };
		if (before?.trim()) entry.b = oneLine(before, 500);
		this.users.push(entry);
		if (this.users.length > MAX_USER) this.users.shift();
	}

	noteQuestion(question: string, answer: string): void {
		this.qas.push({ q: oneLine(question, 600), a: oneLine(answer, 1_500) });
		if (this.qas.length > MAX_QA) this.qas.shift();
	}

	/** The plan the user was shown; a newer plan replaces it. */
	notePlan(plan: string, outcome: string): void {
		const text = plan.trim();
		this.plan = {
			p:
				text.length > MAX_PLAN_CHARS
					? `${text.slice(0, MAX_PLAN_CHARS)}\n[…]`
					: text,
			o: oneLine(outcome, 600),
		};
	}

	noteSaid(text: string): void {
		const flat = text.replace(/\s+/g, " ").trim();
		if (!flat) return;
		this.said.push(oneLine(flat, 300));
		if (this.said.length > MAX_SAID) this.said.shift();
	}

	// ----- work -----

	/** One finished tool call. Returns the entry when it is worth logging. */
	noteWork(
		call: LedgerCall,
		output: string,
		failed: boolean,
	): LedgerWork | undefined {
		const d = describe(call);
		if (!d) return undefined;
		const rejected =
			failed ||
			/^Invalid arguments for /.test(output) ||
			/^Schema for /.test(output) ||
			/^Tool failed:/.test(output);
		const entry: LedgerWork = {
			key: d.key,
			kind: d.kind,
			label: d.label,
			target: d.target,
			ok: !rejected,
			digest: digestOf(d.kind, output, rejected),
			seq: ++this.seq,
		};
		const files = d.kind === "read" ? d.target.split(", ").length : 1;
		const limit =
			d.kind === "read"
				? FULL_READ_CHARS * Math.min(files, 6)
				: FULL_SEARCH_CHARS;
		if (!rejected && (d.kind === "read" || d.kind === "search")) {
			const text = output.trim();
			if (text && text.length <= limit) entry.full = text;
		}
		if (d.kind === "edit" && !rejected)
			for (const other of this.work.values())
				if (
					other.kind === "read" &&
					other.target.split(", ").includes(d.target)
				)
					other.stale = true;
		this.work.delete(d.key);
		this.work.set(d.key, entry);
		if (d.kind === "read" || d.kind === "search")
			this.raw.set(d.key, output.slice(0, 6_000));
		else this.raw.delete(d.key);
		while (this.work.size > MAX_WORK) {
			const victim = this.evictable();
			this.work.delete(victim);
			this.raw.delete(victim);
		}
		return entry;
	}

	/** Whether this call repeats a read or search already logged and still valid. */
	isRepeat(call: LedgerCall): boolean {
		const d = describe(call);
		if (!d || (d.kind !== "read" && d.kind !== "search")) return false;
		const existing = this.work.get(d.key);
		return Boolean(existing?.ok && !existing.stale);
	}

	/** Reads and searches that still have no model-written one-liner, newest first. */
	pendingNotes(
		limit: number,
	): Array<{ key: string; label: string; text: string }> {
		const out: Array<{ key: string; label: string; text: string }> = [];
		for (const entry of [...this.work.values()].reverse()) {
			if (out.length >= limit) break;
			if (entry.note || entry.full || !entry.ok || entry.stale) continue;
			const text = this.raw.get(entry.key);
			if (!text || text.length < 120) continue;
			out.push({ key: entry.key, label: entry.label, text });
		}
		return out;
	}

	setNote(key: string, note: string): void {
		const entry = this.work.get(key);
		if (!entry) return;
		entry.note = oneLine(note, 260);
		this.raw.delete(key);
	}

	get size(): number {
		return this.work.size;
	}

	// ----- reading it back -----

	/** The ledger as the model should read it after its conversation was cleared. */
	render(budgetChars = 64_000): string {
		const parts: string[] = [];
		if (this.users.length)
			parts.push(
				`Messages that reached you while you worked (they still apply; they were cleared with the conversation, so do not ask again):\n${this.users
					.map((e) => (e.b ? `- ${e.t}  (answering: "${e.b}")` : `- ${e.t}`))
					.join("\n")}`,
			);
		const decisions: string[] = [];
		for (const e of this.qas)
			decisions.push(`Asked the user: ${e.q}\nThe user answered: ${e.a}`);
		if (this.plan)
			decisions.push(
				`Showed the user this plan:\n${this.plan.p}\nWhat came back: ${this.plan.o}`,
			);
		if (decisions.length)
			parts.push(
				`What the user decided with you earlier in this run, in full (settled; the plan they approved is here, do not ask again or search for it):\n${decisions.join("\n---\n")}`,
			);
		const workLines = this.workLines();
		const build = (w: string[], s: string[]) => {
			const out = [...parts];
			if (s.length)
				out.push(
					`What you said and found so far, oldest first (facts here are settled; do not re-investigate them):\n${s.map((x) => `- ${x}`).join("\n")}`,
				);
			if (w.length)
				out.push(
					`Work already done in this run, oldest first. Results shown whole are complete: use them, no need to read those again. A line marked as a short note is only a pointer: if you need an exact value, rule, list or mapping from it, read it again rather than guessing:\n${w.join("\n")}`,
				);
			return out.join("\n");
		};
		let room = FULL_BUDGET_CHARS;
		let w = workLines;
		let s = this.said;
		let text = build(w, s);
		// Over budget: whole results shrink to pointers first, then the oldest log
		// lines go, then the oldest narration.
		while (text.length > budgetChars && room > 0) {
			room = room < 1_000 ? 0 : Math.floor(room * 0.75);
			w = this.workLines(room);
			text = build(w, s);
		}
		while (text.length > budgetChars && w.length > 8) {
			w = w.slice(Math.ceil(w.length / 4));
			text = build(w, s);
		}
		while (text.length > budgetChars && s.length > 6) {
			s = s.slice(Math.ceil(s.length / 4));
			text = build(w, s);
		}
		return text;
	}

	/** What goes first when the log is full: the oldest entry that is cheap to
	 * fetch again, so a big result read at the start (the rules, the spec)
	 * outlives the small ones read since. */
	private evictable(): string {
		for (const [key, e] of this.work)
			if (!e.full || e.full.length < 2_000) return key;
		return this.work.keys().next().value as string;
	}

	/** One line per piece of work; small results follow word for word, newest first within a budget. */
	private workLines(room = FULL_BUDGET_CHARS): string[] {
		const entries = [...this.work.values()];
		const whole = new Set<string>();
		for (const e of [...entries].sort(
			(a, b) => (b.full?.length ?? 0) - (a.full?.length ?? 0) || b.seq - a.seq,
		)) {
			if (!e.full || e.stale || e.full.length > room) continue;
			room -= e.full.length;
			whole.add(e.key);
		}
		return entries.map((e) => {
			const head = `- ${e.label}${e.ok ? "" : " (failed)"}${e.stale ? " (you changed it afterwards, so read it again before relying on it)" : ""}`;
			if (whole.has(e.key))
				return `${head}, the whole result:\n${(e.full as string).replace(/^/gm, "    ")}`;
			return `${head}: ${e.note ?? e.digest}${e.ok && !e.stale && e.kind !== "edit" && e.kind !== "run" ? " (a short note, not the content: read it again for an exact value)" : ""}`;
		});
	}

	/** Only the work log (the caller carries decisions and messages itself). */
	renderWork(budgetChars = 64_000): string {
		let room = FULL_BUDGET_CHARS;
		let lines = this.workLines(room);
		if (!lines.length) return "";
		const build = () =>
			`Work already done in this run, oldest first. Results shown whole are complete: use them, no need to read those again. A line marked as a short note is only a pointer: if you need an exact value, rule, list or mapping from it, read it again rather than guessing:\n${lines.join("\n")}`;
		let text = build();
		// Over budget: whole results shrink first (oldest to a pointer), then the oldest lines go.
		while (text.length > budgetChars && room > 0) {
			room = room < 1_000 ? 0 : Math.floor(room * 0.75);
			lines = this.workLines(room);
			text = build();
		}
		while (text.length > budgetChars && lines.length > 8) {
			lines = lines.slice(Math.ceil(lines.length / 4));
			text = build();
		}
		return text;
	}

	/** What the log says of an earlier identical read or search, if still valid. */
	earlier(call: LedgerCall): LedgerWork | undefined {
		const d = describe(call);
		if (!d || (d.kind !== "read" && d.kind !== "search")) return undefined;
		const existing = this.work.get(d.key);
		return existing?.ok && !existing.stale ? existing : undefined;
	}

	/** The same ledger as JSON lines, for a compaction record to carry forward. */
	toBlock(maxChars = Number.POSITIVE_INFINITY): string {
		const rows: Row[] = [];
		for (const e of this.users)
			rows.push({ r: "u", t: e.t, ...(e.b ? { b: e.b } : {}) });
		for (const e of this.qas) rows.push({ r: "q", q: e.q, a: e.a });
		if (this.plan) rows.push({ r: "p", p: this.plan.p, o: this.plan.o });
		for (const t of this.said) rows.push({ r: "s", t });
		for (const e of this.work.values()) rows.push({ r: "w", ...e });
		const lines = rows.map((row) => JSON.stringify(row));
		// Over budget: the oldest work rows go first, then the oldest narration,
		// then the oldest user messages. Plan and answers go last.
		let total = lines.reduce((sum, line) => sum + line.length + 1, 0);
		// Over budget: the whole results go first (oldest first), keeping the notes.
		for (let i = 0; i < rows.length && total > maxChars; i++) {
			const row = rows[i];
			if (row?.r !== "w" || !row.full) continue;
			const { full: _full, ...rest } = row;
			const line = JSON.stringify(rest);
			total -= (lines[i] as string).length - line.length;
			lines[i] = line;
		}
		for (const kind of ["w", "s", "u"]) {
			for (let i = 0; i < rows.length && total > maxChars; i++) {
				if (rows[i]?.r !== kind) continue;
				total -= (lines[i] as string).length + 1;
				lines[i] = "";
			}
		}
		return lines.filter(Boolean).join("\n");
	}

	/** Fold an older block (from `toBlock`) under this ledger: newer entries win. */
	merge(block: string): void {
		const older = RunLedger.fromBlock(block);
		const mine = new Map(this.work);
		// The compacted messages usually include ones the older block already
		// holds: an entry in both is kept once, at its newer place.
		const fresh = <T>(oldList: T[], newList: T[], key: (x: T) => string) => {
			const seen = new Set(newList.map(key));
			return [...oldList.filter((x) => !seen.has(key(x))), ...newList];
		};
		this.users = fresh(
			older.users,
			this.users,
			(x) => `${x.t}\u0000${x.b ?? ""}`,
		).slice(-MAX_USER);
		this.qas = fresh(older.qas, this.qas, (x) => `${x.q}\u0000${x.a}`).slice(
			-MAX_QA,
		);
		this.plan = this.plan ?? older.plan;
		this.said = fresh(older.said, this.said, (x) => x).slice(-MAX_SAID);
		const merged = new Map<string, LedgerWork>();
		for (const [k, v] of older.work) merged.set(k, { ...v, seq: ++this.seq });
		for (const [k, v] of mine) {
			merged.delete(k);
			merged.set(k, { ...v, seq: ++this.seq });
		}
		for (const v of merged.values())
			if (v.kind === "edit" && v.ok)
				for (const o of merged.values())
					if (
						o.kind === "read" &&
						o.target.split(", ").includes(v.target) &&
						o.seq < v.seq
					)
						o.stale = true;
		while (merged.size > MAX_WORK) {
			const cheap = [...merged].find(
				([, e]) => !e.full || e.full.length < 2_000,
			);
			merged.delete(cheap ? cheap[0] : (merged.keys().next().value as string));
		}
		this.work = merged;
	}

	static fromBlock(block: string): RunLedger {
		const ledger = new RunLedger();
		for (const line of block.split("\n")) {
			if (!line.startsWith("{")) continue;
			let row: Row;
			try {
				row = JSON.parse(line) as Row;
			} catch {
				continue;
			}
			if (row.r === "u")
				ledger.users.push({ t: row.t, ...(row.b ? { b: row.b } : {}) });
			else if (row.r === "q") ledger.qas.push({ q: row.q, a: row.a });
			else if (row.r === "p") ledger.plan = { p: row.p, o: row.o };
			else if (row.r === "s") ledger.said.push(row.t);
			else if (row.r === "w") {
				const { r: _r, ...entry } = row;
				ledger.work.set(entry.key, { ...entry, seq: ++ledger.seq });
			}
		}
		return ledger;
	}
}

/** What the harness can say of a result without a model. */
function digestOf(
	kind: LedgerWork["kind"],
	output: string,
	rejected: boolean,
): string {
	if (rejected) return oneLine(output, 160);
	const text = output.trim();
	const lines = text ? text.split("\n").length : 0;
	if (kind === "edit") return oneLine(text, 100) || "done";
	if (kind === "run") {
		const exit = /exit(?:ed)?(?: with)?(?: code)? (\d+)/i.exec(text);
		const tail = text
			.split("\n")
			.filter((l) => l.trim())
			.slice(-2)
			.join(" ");
		return `${exit ? `exit ${exit[1]}; ` : ""}${oneLine(tail, 200)}`;
	}
	if (kind === "read")
		return `${lines} lines, ${text.length} characters; starts: ${oneLine(text, 120)}`;
	return `${lines} result lines; first: ${oneLine(text, 160)}`;
}

export const LEDGER_BEGIN = "[Ledger: JSON lines, newest last]";
export const LEDGER_END = "[End of ledger]";

export function wrapLedgerBlock(block: string): string {
	return block ? `${LEDGER_BEGIN}\n${block}\n${LEDGER_END}` : "";
}

export function extractLedgerBlock(content: string): string | undefined {
	const start = content.indexOf(LEDGER_BEGIN);
	if (start < 0) return undefined;
	const from = start + LEDGER_BEGIN.length;
	const end = content.indexOf(LEDGER_END, from);
	return content.slice(from, end < 0 ? undefined : end).trim();
}

export type LedgerMessage = {
	role: "user" | "assistant" | "system" | "tool";
	content: string;
	toolCallId?: string;
	toolRequest?: {
		id: string;
		tool: string;
		arguments: Record<string, unknown>;
	};
	metadata?: Record<string, unknown>;
};

/**
 * Builds a ledger from saved chat messages: the user's words (each with the
 * assistant message it answered), the questions they answered, the plan they
 * were shown, and every read, search, change and command with what came of it.
 * This is how a compaction learns what the run did after the run is over.
 */
export function ledgerFromMessages(messages: LedgerMessage[]): RunLedger {
	const ledger = new RunLedger();
	const results = new Map<string, string>();
	for (const message of messages)
		if (message.role === "tool" && message.toolCallId)
			results.set(message.toolCallId, message.content);
	let lastAssistant = "";
	for (const message of messages) {
		if (message.role === "user") {
			ledger.noteUser(message.content, lastAssistant);
			lastAssistant = "";
		} else if (message.role === "assistant") {
			const request = message.toolRequest;
			if (!request) {
				if (!message.metadata?.reasoning && message.content.trim())
					lastAssistant = message.content;
				continue;
			}
			const output = results.get(request.id) ?? "";
			const args = request.arguments ?? {};
			if (request.tool === "askUser") {
				const questions = Array.isArray(args.questions)
					? args.questions
							.map((q) =>
								typeof q === "string"
									? q
									: String((q as { question?: unknown })?.question ?? ""),
							)
							.join(" | ")
					: String(args.question ?? "");
				if (output) ledger.noteQuestion(questions, output);
			} else if (request.tool === "proposePlan") {
				const plan = typeof args.plan === "string" ? args.plan : "";
				if (plan) ledger.notePlan(plan, output);
			} else {
				const failed = /^Tool failed:|^Invalid arguments for /.test(output);
				ledger.noteWork({ name: request.tool, args }, output, failed);
			}
		}
	}
	return ledger;
}
