/**
 * The agent's read-only questions about the app's facts (usage_summary,
 * app_status, cloud_tasks, app_library, app_settings, scheduled_tasks), answered as compact text.
 * The numbers come from the same places the app's own views read (the Usage &
 * Spend view's snapshot, the cloud task service, the Library's lists, the
 * contributed settings): this file only shapes them for the model.
 *
 * Pure: the editor and the data come in through `AppDataSources`, so it is
 * tested without either. Never writes anything; never returns a secret, a
 * token or an email address.
 */
import { maskSecrets } from "./uiViewsCore";
import type { UsageRangeId, UsageSnapshot } from "./usage";

export const APP_DATA_NAMES = [
	"usage_summary",
	"app_status",
	"cloud_tasks",
	"app_library",
	"app_settings",
	"scheduled_tasks",
] as const;
export type AppDataName = (typeof APP_DATA_NAMES)[number];

export type AppDataRequest = {
	name: AppDataName;
	/** The chat the request came from: the session, never the model. */
	chatId: string;
	groupBy?: "workspace" | "model" | "day" | "chat" | "none";
	range?: "today" | "7d" | "30d" | "month" | "all";
	query?: string;
	limit?: number;
	scope?: "chat" | "mine";
	kind?: "skills" | "plugins" | "connectors" | "agents" | "all";
	/** scheduled_tasks: one task (id or name) in full, with its runs. */
	task?: string;
};

export type StatusFacts = {
	version: string;
	edition: string;
	daemon: {
		state: "connected" | "disconnected" | "reconnecting" | "unknown";
		uptimeMs?: number;
		pressure?: string;
		warnings?: string[];
		runningChats?: number;
	};
	/** Yes or no only: never who. */
	signedIn?: boolean;
	/** null: no usage limit is switched on. */
	budget?: {
		limitUsd: number;
		usedUsd: number;
		usedPercent: number;
		level: number | null;
		resetsAt?: string;
	} | null;
	model?: string;
	provider?: string;
	workspaceFolders: string[];
	openChats: number;
	runningCloudTasks?: number;
};

export type CloudFacts = {
	state: "ready" | "signed-out" | "unavailable" | "loading" | "business";
	message?: string;
	rows: Array<{
		title: string;
		status: string;
		label: string;
		live: boolean;
		branch: string;
		spend?: string;
		createdAt?: string;
		mergeRequestUrl?: string;
		fromChat?: string;
		hidden: boolean;
	}>;
};

/** One run of a scheduled task, newest first. */
export type ScheduledRunFact = {
	status: string;
	/** How it started: "scheduled", "catch-up", "manual", "retry" or "webhook". */
	kind: string;
	/** What it cost, in millionths of a dollar (cloud). */
	costMicros?: number;
	startedAt: string;
	finishedAt?: string;
	reason?: string;
	/** What it answered, when the tab has it (a cloud run's, or the latest run's). */
	result?: string;
	mergeRequestUrl?: string;
};

/** One scheduled task, as the Scheduled tab shows it. */
export type ScheduledFacts = {
	state: "ready" | "unavailable";
	message?: string;
	rows: Array<{
		id: string;
		name: string;
		when: string;
		place: "computer" | "cloud";
		enabled: boolean;
		permissions: "read-only" | "trusted";
		folderName: string;
		/** The project's path (or repository), empty for none. */
		folder?: string;
		timezone?: string;
		next?: string;
		lastStatus?: string;
		lastAt?: string;
		lastReason?: string;
		postMessages?: boolean;
		model?: string;
		effort?: string;
		chatMode?: "new" | "existing" | "none";
		chatId?: string;
		chatTitle?: string;
		filingFolderId?: string;
		notify?: string;
		spendCapUsd?: number;
		webhook?: boolean;
		webhookFilter?: string;
		pausedReason?: string;
		notice?: string;
		retryAt?: string;
		costMicros30d?: number;
		/** What each run is started with. */
		promptText: string;
		/** The last runs, newest first (at most 10). */
		runs?: ScheduledRunFact[];
	}>;
	/** The chat folders a task's new chats can be filed in, by project. */
	chatFolders?: Array<{
		project: string;
		folders: Array<{ id: string; label: string }>;
	}>;
};

export type LibraryEntry = {
	kind: "skill" | "plugin" | "connector" | "agent";
	name: string;
	description?: string;
	enabled?: boolean;
	detail?: string;
};

export type SettingFact = {
	key: string;
	description?: string;
	value: unknown;
	defaultValue: unknown;
	source: "default" | "user" | "workspace";
};

export interface AppDataSources {
	/** The Usage & Spend view's own snapshot (refreshed when it is not ready). */
	usage(): Promise<{ snapshot: UsageSnapshot; home?: string }>;
	status(): Promise<StatusFacts>;
	cloud(scope: "chat" | "mine", chatId: string): Promise<CloudFacts>;
	library(
		kind: "skills" | "plugins" | "connectors" | "agents" | "all",
	): Promise<{ entries: LibraryEntry[]; notes: string[] }>;
	settings(): SettingFact[];
	scheduled(): Promise<ScheduledFacts>;
}

const MAX_TEXT = 24_000;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;

/** Secrets and email addresses never leave. */
export function clean(text: string): string {
	return maskSecrets(text).replace(EMAIL, "***@***");
}

const contains = (
	query: string | undefined,
	...fields: Array<string | undefined>
) =>
	!query ||
	fields.some((field) =>
		(field ?? "").toLowerCase().includes(query.toLowerCase()),
	);

export function money(value: number): string {
	if (!Number.isFinite(value)) return "—";
	const text = value > 0 && value < 1 ? value.toFixed(3) : value.toFixed(2);
	return `$${text.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`;
}

export function compact(value: number): string {
	if (!Number.isFinite(value)) return "—";
	const abs = Math.abs(value);
	if (abs >= 1e9) return `${(value / 1e9).toFixed(1)}B`;
	if (abs >= 1e6) return `${(value / 1e6).toFixed(1)}M`;
	if (abs >= 1e3) return `${(value / 1e3).toFixed(1)}k`;
	return String(Math.round(value));
}

function ago(iso: string | undefined, now: number): string {
	const at = Date.parse(iso ?? "");
	if (!Number.isFinite(at)) return "";
	const minutes = Math.max(0, Math.round((now - at) / 60_000));
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.round(minutes / 60);
	return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

/** "~/src/hitchquill" for a path under the home folder. */
function shortPath(path: string, home?: string): string {
	return home && path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}

// ----------------------------------------------------------- usage_summary

type Row = {
	name: string;
	costUsd: number;
	tokens: number;
	runs?: number;
	calls?: number;
	chats?: number;
	note?: string;
	/** How the Usage view words the cost ("Unpriced", "~$1.20"), when it does. */
	cost?: string;
};

/** The Usage view's own rule for how a row's cost reads. */
function viewCost(entry: {
	amountUsd: number;
	priced: number;
	verified: number;
	runs: number;
}): string {
	if (!entry.priced && entry.runs) return "Unpriced";
	return `${entry.verified === entry.priced ? "" : "~"}${money(entry.amountUsd)}`;
}

const pct = (value: number | null | undefined): string =>
	value === null || value === undefined ? "n/a" : `${Math.round(value * 100)}%`;

/** Where the dollars went, in words: input read fresh, cache reads, cache
 * writes, output. Cache reads are billed at a fraction, so a large "tokens in"
 * is not a large cost on its own. */
function splitLine(split: {
	input: number;
	cacheRead: number;
	cacheWrite: number;
	output: number;
	other: number;
}): string {
	const total =
		split.input +
		split.cacheRead +
		split.cacheWrite +
		split.output +
		split.other;
	if (total <= 0) return "";
	const part = (label: string, value: number) =>
		value > 0 ? `${label} ${money(value)} (${pct(value / total)})` : undefined;
	return [
		part("fresh input", split.input),
		part("cache reads", split.cacheRead),
		part("cache writes", split.cacheWrite),
		part("output", split.output),
		part("unsplit", split.other),
	]
		.filter(Boolean)
		.join(" · ");
}

const RANGE_LABEL: Record<NonNullable<AppDataRequest["range"]>, string> = {
	today: "the last 24 hours",
	"7d": "the last 7 days",
	"30d": "the last 30 days",
	month: "this month",
	all: "all time",
};

const RANGE_ID: Partial<
	Record<NonNullable<AppDataRequest["range"]>, UsageRangeId>
> = {
	today: "24h",
	"7d": "7d",
	"30d": "30d",
};

function chatNote(
	c: {
		repository?: string;
		cacheHitRate: number | null;
		cacheBreaks: number;
		breakCostUsd: number;
	},
	home?: string,
): string {
	return [
		c.repository ? `in ${shortPath(c.repository, home)}` : undefined,
		`cache hit ${pct(c.cacheHitRate)}`,
		c.cacheBreaks > 0
			? `${c.cacheBreaks} cache rebuild${c.cacheBreaks === 1 ? "" : "s"} (~${money(c.breakCostUsd)} extra)`
			: undefined,
	]
		.filter(Boolean)
		.join(" · ");
}

export function renderUsage(
	snapshot: UsageSnapshot,
	request: AppDataRequest,
	home?: string,
): string {
	const groupBy = request.groupBy ?? "workspace";
	const range = request.range ?? "month";
	const limit = Math.min(200, Math.max(1, request.limit ?? 20));
	if (snapshot.state === "loading")
		return "The usage view is still loading its numbers. Try again in a moment.";
	if (snapshot.state === "error")
		return `The usage view could not load its numbers: ${snapshot.error ?? "an error"}.`;

	const notes: string[] = [];
	let totals: string;
	let rows: Row[] = [];
	let heading: string = RANGE_LABEL[range];
	const rangeId = RANGE_ID[range];

	if (rangeId) {
		const summary = snapshot.ranges?.[rangeId];
		if (!summary)
			return `The usage view has no ${RANGE_LABEL[range]} numbers yet. Try again in a moment.`;
		const t = summary.totals;
		const input = t.tokens.uncached + t.tokens.cacheRead + t.tokens.cacheWrite;
		totals = `cost ${money(t.costUsd)}${t.allVerified ? "" : " (some runs unpriced or estimated)"} · tokens in ${compact(input)} / out ${compact(t.tokens.output)} · runs ${t.runs} · calls ${t.calls} · chats ${t.chats}`;
		const where = t.split ? splitLine(t.split) : "";
		if (where) notes.push(`Cost by kind: ${where}.`);
		notes.push(
			`Of the ${compact(input)} input tokens, ${pct(t.cacheHitRate)} were read from the prompt cache, which is billed at a fraction of fresh input, so token counts alone say little about cost${t.cacheSavingsUsd > 0 ? `; the cache saved about ${money(t.cacheSavingsUsd)}` : ""}.`,
		);
		if (groupBy === "model")
			rows = summary.models.map((m) => ({
				name: m.model,
				costUsd: m.costUsd,
				tokens: m.tokens,
				calls: m.calls,
				note: [
					`${money(m.costUsd / Math.max(1, m.calls))} per call`,
					`cache hit ${pct(m.cacheHitRate)}`,
					m.split ? splitLine(m.split) : "",
				]
					.filter(Boolean)
					.join(" · "),
			}));
		else if (groupBy === "day")
			rows = summary.periods.map((p) => ({
				name: p.key,
				costUsd: p.cost.reduce((a, b) => a + b, 0),
				tokens: p.tokens.reduce((a, b) => a + b, 0),
			}));
		else if (groupBy === "chat" || groupBy === "workspace") {
			const chats = summary.chats;
			if (groupBy === "chat")
				rows = chats.map((c) => ({
					name: c.title || c.sessionId,
					costUsd: c.costUsd,
					tokens: 0,
					calls: c.calls,
					note: chatNote(c, home),
				}));
			else {
				const by = new Map<string, Row & { path: string }>();
				for (const c of chats) {
					const path = c.repository ?? "";
					const row =
						by.get(path) ??
						({
							name: path
								? path.split("/").filter(Boolean).pop() || path
								: "No repository",
							costUsd: 0,
							tokens: 0,
							calls: 0,
							chats: 0,
							path,
						} as Row & { path: string });
					row.costUsd += c.costUsd;
					row.calls = (row.calls ?? 0) + c.calls;
					row.chats = (row.chats ?? 0) + 1;
					by.set(path, row);
				}
				rows = [...by.values()].map((row) => ({
					...row,
					note: row.path
						? `repository folder ${shortPath(row.path, home)}`
						: "chats with no repository",
				}));
				notes.push(
					`For ${RANGE_LABEL[range]} the view lists only the costliest chats, so these workspace rows are built from those chats (this month's By workspace list is complete: use range month).`,
				);
			}
		}
	} else {
		const months =
			range === "all"
				? snapshot.months
				: snapshot.months.filter((m) => m.current).slice(0, 1);
		const chosen = months.length ? months : snapshot.months.slice(0, 1);
		if (chosen.length === 0)
			return "The usage view has no months of usage yet.";
		heading = range === "all" ? "all time" : `this month (${chosen[0].month})`;
		const sum = (pick: (m: (typeof chosen)[number]) => number) =>
			chosen.reduce((a, m) => a + pick(m), 0);
		const amount = sum((m) => m.amountUsd);
		const priced = sum((m) => m.priced);
		const verified = sum((m) => m.verified);
		const runs = sum((m) => m.runs);
		totals = `cost ${viewCost({ amountUsd: amount, priced, verified, runs })} · tokens in ${compact(sum((m) => m.inputTokens))} / out ${compact(sum((m) => m.outputTokens))} · runs ${runs} · calls ${sum((m) => m.models.reduce((a, x) => a + x.calls, 0))}`;
		notes.push(
			"This month's rows carry no cache split. For how much was read from the prompt cache and where the dollars went (fresh input, cache reads, output), ask again with range 30d. Do not infer cost from token counts: cache reads are cheap.",
		);
		if (groupBy === "workspace") {
			const by = new Map<string, Row & { path: string }>();
			for (const m of chosen)
				for (const r of m.repositories) {
					const key = r.path;
					const row =
						by.get(key) ??
						({
							name: r.name,
							costUsd: 0,
							tokens: 0,
							runs: 0,
							chats: 0,
							path: r.path,
						} as Row & { path: string });
					row.costUsd += r.amountUsd;
					row.tokens += r.tokens;
					row.runs = (row.runs ?? 0) + r.runs;
					row.chats = Math.max(row.chats ?? 0, r.chats);
					row.cost =
						chosen.length === 1
							? viewCost({
									amountUsd: r.amountUsd,
									priced: r.priced,
									verified: r.verified,
									runs: r.runs,
								})
							: undefined;
					by.set(key, row);
				}
			rows = [...by.values()].map((row) => ({
				...row,
				note: row.path.startsWith("Unknown repository")
					? "older audit records with no repository"
					: `repository folder ${shortPath(row.path, home)}`,
			}));
		} else if (groupBy === "model") {
			const by = new Map<string, Row>();
			for (const m of chosen)
				for (const x of m.models) {
					const row = by.get(x.model) ?? {
						name: x.model,
						costUsd: 0,
						tokens: 0,
						calls: 0,
					};
					row.costUsd += x.amountUsd;
					row.tokens += x.tokens;
					row.calls = (row.calls ?? 0) + x.calls;
					by.set(x.model, row);
				}
			rows = [...by.values()];
		} else if (groupBy === "day") {
			rows = chosen.flatMap((m) =>
				m.days.map((d) => ({
					name: d.day,
					costUsd: d.amountUsd,
					tokens: d.tokens,
					runs: d.runs,
					cost: viewCost(d),
				})),
			);
		} else if (groupBy === "chat") {
			const thirty = snapshot.ranges?.["30d"];
			notes.push(
				"The view lists chats only for the last 24 hours, 7 days and 30 days, not by month; these are the last 30 days.",
			);
			rows = (thirty?.chats ?? []).map((c) => ({
				name: c.title || c.sessionId,
				costUsd: c.costUsd,
				tokens: 0,
				calls: c.calls,
				note: chatNote(c, home),
			}));
		}
	}

	const lines = [
		`Usage & Spend · ${heading}${groupBy === "none" ? "" : ` · by ${groupBy}`}`,
		`Totals: ${totals}`,
	];
	if (groupBy !== "none") {
		const kept = rows
			.filter((row) => contains(request.query, row.name, row.note))
			.sort((a, b) => b.costUsd - a.costUsd);
		if (request.query) {
			lines.push(
				kept.length === 0
					? `No ${groupBy} row matches "${request.query}" in ${heading}: it is not in the view's list.`
					: `${kept.length} of ${rows.length} ${groupBy} rows match "${request.query}":`,
			);
		} else lines.push(`By ${groupBy} (${rows.length}):`);
		for (const row of kept.slice(0, limit)) {
			const parts = [
				row.cost ?? money(row.costUsd),
				row.tokens ? `${compact(row.tokens)} tokens` : undefined,
				row.runs !== undefined ? `${row.runs} runs` : undefined,
				row.calls !== undefined ? `${row.calls} calls` : undefined,
				row.chats !== undefined ? `${row.chats} chats` : undefined,
			].filter(Boolean);
			lines.push(
				`  ${row.name} — ${parts.join(" · ")}${row.note ? ` · ${row.note}` : ""}`,
			);
		}
		if (kept.length > limit)
			lines.push(
				`  … ${kept.length - limit} more (raise limit, or filter with query)`,
			);
	}
	for (const note of notes) lines.push(`Note: ${note}`);
	const drivers = rangeId
		? (snapshot.ranges?.[rangeId]?.killers?.prompts ?? [])
				.filter((k) => k.advice.length > 0)
				.slice(0, 3)
		: [];
	if (drivers.length > 0) {
		lines.push(
			"Costliest prompts and what the Usage view says would help (its own advice, computed from the calls):",
		);
		for (const k of drivers)
			lines.push(
				`  ${k.title} — ${money(k.costUsd)} · ${k.calls} calls · cache hit ${pct(k.cacheHitRate)} · ${k.advice.join(" ")}`,
			);
	}
	return lines.join("\n");
}

// -------------------------------------------------------------- app_status

export function renderStatus(facts: StatusFacts): string {
	const d = facts.daemon;
	const lines = [
		`HitchQuill ${facts.version || "(version unknown)"} · ${facts.edition} edition`,
		`Agent daemon: ${d.state}${d.uptimeMs !== undefined ? ` · up ${compactDuration(d.uptimeMs)}` : ""}${d.pressure ? ` · memory ${d.pressure}` : ""}${d.runningChats !== undefined ? ` · ${d.runningChats} chat${d.runningChats === 1 ? "" : "s"} running` : ""}`,
	];
	for (const warning of d.warnings ?? []) lines.push(`  warning: ${warning}`);
	lines.push(
		`Signed in: ${facts.signedIn === undefined ? "unknown" : facts.signedIn ? "yes" : "no"}`,
	);
	if (facts.budget === undefined) lines.push("Usage limit: unknown");
	else if (facts.budget === null) lines.push("Usage limit: not switched on");
	else {
		const b = facts.budget;
		lines.push(
			`Usage limit: ${money(b.usedUsd)} of ${money(b.limitUsd)} used (${Math.round(b.usedPercent)}%) · ${b.level === null ? "under every warning level" : `warning level ${b.level}% reached`}${b.resetsAt ? ` · resets ${b.resetsAt.slice(0, 10)}` : ""}`,
		);
	}
	lines.push(
		`Default model: ${facts.model || "(none set)"}${facts.provider ? ` · provider ${facts.provider}` : ""}`,
		`Workspace folders: ${facts.workspaceFolders.length ? facts.workspaceFolders.join(", ") : "none open"}`,
		`Chats open: ${facts.openChats}${facts.runningCloudTasks !== undefined ? ` · cloud tasks running: ${facts.runningCloudTasks}` : ""}`,
	);
	return lines.join("\n");
}

function compactDuration(ms: number): string {
	const minutes = Math.floor(ms / 60_000);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	return hours < 48
		? `${hours}h ${minutes % 60}m`
		: `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

// ------------------------------------------------------------- cloud_tasks

export function renderCloud(
	facts: CloudFacts,
	request: Pick<AppDataRequest, "scope" | "limit">,
	now: number,
): string {
	if (facts.state === "business")
		return "Cloud tasks are not available in this window.";
	if (facts.state === "signed-out")
		return "The person is not signed in to cloud tasks, so they cannot be listed. Ask them to sign in.";
	if (facts.state === "unavailable")
		return `Cloud tasks could not be reached${facts.message ? `: ${facts.message}` : ""}.`;
	if (facts.state === "loading")
		return "Cloud tasks are still loading. Try again in a moment.";
	const scope = request.scope ?? "chat";
	const limit = Math.min(200, Math.max(1, request.limit ?? 30));
	const rows = facts.rows.filter((row) => !row.hidden);
	if (rows.length === 0)
		return scope === "chat"
			? "No cloud tasks were started from this chat."
			: "The person has no cloud tasks.";
	const lines = [
		scope === "chat"
			? `Cloud tasks started from this chat (${rows.length}):`
			: `The person's cloud tasks (${rows.length}), status only:`,
	];
	for (const row of rows.slice(0, limit)) {
		const parts = [
			row.label || row.status,
			row.spend,
			row.branch ? `branch ${row.branch}` : undefined,
			ago(row.createdAt, now)
				? `started ${ago(row.createdAt, now)}`
				: undefined,
			row.mergeRequestUrl ? `MR ${row.mergeRequestUrl}` : undefined,
		].filter(Boolean);
		lines.push(`- ${row.title} · ${parts.join(" · ")}`);
	}
	if (rows.length > limit) lines.push(`… ${rows.length - limit} more`);
	if (scope === "chat")
		lines.push(
			"A task's log can be read with read_cloud_task_log (this chat's own tasks only).",
		);
	return lines.join("\n");
}

// ------------------------------------------------------------- app_library

export function renderLibrary(
	data: { entries: LibraryEntry[]; notes: string[] },
	request: Pick<AppDataRequest, "kind" | "query" | "limit">,
): string {
	const kind = request.kind ?? "all";
	const limit = Math.min(200, Math.max(1, request.limit ?? 60));
	const wanted = (entry: LibraryEntry) =>
		kind === "all" ||
		`${entry.kind}s` === kind ||
		(kind === "connectors" && entry.kind === "connector");
	const kept = data.entries
		.filter(wanted)
		.filter((entry) => contains(request.query, entry.name, entry.description));
	const lines = [
		`Library · ${kind}${request.query ? ` matching "${request.query}"` : ""}: ${kept.length} of ${data.entries.filter(wanted).length}`,
	];
	let shown = 0;
	for (const group of ["agent", "skill", "connector", "plugin"] as const) {
		const part = kept.filter((entry) => entry.kind === group);
		if (part.length === 0) continue;
		lines.push(`${group}s (${part.length}):`);
		for (const entry of part) {
			if (shown++ >= limit) break;
			lines.push(
				`  ${entry.name}${entry.enabled === undefined ? "" : entry.enabled ? " [on]" : " [off]"}${entry.detail ? ` · ${entry.detail}` : ""}${entry.description ? ` — ${entry.description.replace(/\s+/g, " ").slice(0, 140)}` : ""}`,
			);
		}
	}
	if (shown >= limit && kept.length > limit)
		lines.push(`  … ${kept.length - limit} more (filter with query)`);
	for (const note of data.notes) lines.push(`Note: ${note}`);
	return lines.join("\n");
}

// ------------------------------------------------------------ app_settings

/** A setting whose name says it holds a secret. (Not "auth": databricksAuth is a mode.) */
const SECRET_KEY =
	/token|secret|password|passwd|credential|apikey|api-key|private|cookie/i;

function show(value: unknown): string {
	if (value === undefined) return "(not set)";
	const text =
		typeof value === "string" ? JSON.stringify(value) : JSON.stringify(value);
	return text.length > 160 ? `${text.slice(0, 157)}…` : text;
}

export function renderSettings(
	settings: SettingFact[],
	request: Pick<AppDataRequest, "query" | "limit">,
): string {
	const limit = Math.min(200, Math.max(1, request.limit ?? 120));
	const kept = settings.filter((s) =>
		contains(request.query, s.key, s.description),
	);
	const lines = [
		`HitchQuill settings${request.query ? ` matching "${request.query}"` : ""}: ${kept.length} of ${settings.length}. Format: key = value (default; source).`,
	];
	for (const s of kept.slice(0, limit)) {
		const hidden = SECRET_KEY.test(s.key);
		lines.push(
			`${s.key} = ${hidden ? "(hidden)" : show(s.value)} (default ${hidden ? "(hidden)" : show(s.defaultValue)}; ${s.source})`,
		);
	}
	if (kept.length > limit)
		lines.push(`… ${kept.length - limit} more (filter with query)`);
	return lines.join("\n");
}

// -------------------------------------------------------- scheduled_tasks

const clip = (text: string, max: number) =>
	text.length > max ? `${text.slice(0, max - 1)}…` : text;

type ScheduledRow = ScheduledFacts["rows"][number];

/** Where a task's results go, in words. */
function resultsGo(row: ScheduledRow): string {
	if (row.chatMode === "none") return "no chat";
	if (row.chatMode === "existing")
		return row.chatId
			? `chat "${row.chatTitle ?? row.chatId}" (${row.chatId})`
			: "one chat, started by its first run";
	return `a new chat each run${row.filingFolderId ? ` filed in folder ${row.filingFolderId}` : ""}`;
}

const dollars = (micros: number) => `$${(micros / 1_000_000).toFixed(2)}`;

const NOTIFY_WORDS: Record<string, string> = {
	failures: "tells the person when a run fails",
	always: "tells the person after every run",
	changes: "tells the person when its answer changes",
	never: "never tells the person",
};

/** What else starts it, besides its schedule. */
function linkWords(row: ScheduledRow): string | undefined {
	if (!row.webhook) return undefined;
	return row.webhookFilter === "gitlab-merge-request-opened"
		? "also runs when a GitLab merge request is opened (link)"
		: "also runs when its link is contacted";
}

function lastRun(row: ScheduledRow, now: number): string {
	if (!row.lastStatus) return "not run yet";
	const when = ago(row.lastAt, now);
	return `last ${row.lastStatus}${when ? ` ${when}` : ""}${row.lastReason ? ` (${clip(row.lastReason, 160)})` : ""}`;
}

export function renderScheduled(
	facts: ScheduledFacts,
	request: Pick<AppDataRequest, "query" | "limit" | "task">,
	now: number,
): string {
	if (facts.state === "unavailable")
		return `Scheduled tasks could not be read${facts.message ? `: ${facts.message}` : ""}.`;
	if (facts.rows.length === 0)
		return "The person has no scheduled tasks. propose_scheduled_task suggests one.";
	if (request.task) return renderScheduledTask(facts, request.task, now);
	const kept = facts.rows.filter((row) =>
		contains(request.query, row.name, row.promptText),
	);
	if (kept.length === 0)
		return `No scheduled task matches "${request.query}" (${facts.rows.length} in all).`;
	const limit = Math.min(200, Math.max(1, request.limit ?? 50));
	const lines = [
		`Scheduled tasks (${kept.length}${request.query ? ` matching "${request.query}"` : ""}). manage_scheduled_task takes the id; scheduled_tasks with task gives one in full with its runs.`,
	];
	for (const row of kept.slice(0, limit)) {
		const parts = [
			`id ${row.id}`,
			row.when,
			row.place === "cloud" ? "in the cloud" : "on this computer",
			row.enabled ? "on" : "paused",
			row.permissions === "trusted" ? "may change things" : "read-only",
			row.folderName ? `project ${row.folderName}` : undefined,
			row.model ? `model ${row.model}` : undefined,
			row.effort ? `effort ${row.effort}` : undefined,
			`results to ${resultsGo(row)}`,
			row.enabled && row.next ? `next ${row.next}` : undefined,
			lastRun(row, now),
			row.postMessages ? "may post messages" : undefined,
			linkWords(row),
			row.spendCapUsd
				? `cap ${dollars(row.spendCapUsd * 1_000_000)} a run`
				: undefined,
			row.costMicros30d
				? `${dollars(row.costMicros30d)} in 30 days`
				: undefined,
			row.pausedReason
				? `paused because: ${clip(row.pausedReason, 160)}`
				: undefined,
			row.notice ? `notice: ${clip(row.notice, 200)}` : undefined,
			row.retryAt ? `retrying at ${row.retryAt}` : undefined,
		].filter(Boolean);
		lines.push(`- ${row.name} · ${parts.join(" · ")}`);
		if (row.promptText)
			lines.push(`  prompt: ${clip(row.promptText.replace(/\s+/g, " "), 300)}`);
	}
	if (kept.length > limit) lines.push(`… ${kept.length - limit} more`);
	const folders = (facts.chatFolders ?? []).filter(
		(project) => project.folders.length > 0,
	);
	if (folders.length > 0 && !request.query) {
		lines.push(
			"Chat folders a task can file its new chats in (filingFolderId):",
		);
		for (const project of folders)
			for (const folder of project.folders.slice(0, 30))
				lines.push(`- ${folder.label} (id ${folder.id}) in ${project.project}`);
	}
	return lines.join("\n");
}

/** One task in full, with its last runs. */
function renderScheduledTask(
	facts: ScheduledFacts,
	key: string,
	now: number,
): string {
	const wanted = key.trim().toLowerCase();
	const byId = facts.rows.find((row) => row.id === key.trim());
	const named = facts.rows.filter(
		(row) => row.name.trim().toLowerCase() === wanted,
	);
	if (!byId && named.length > 1)
		return `${named.length} tasks are named "${key}". Ask again with one of their ids: ${named.map((row) => row.id).join(", ")}.`;
	const row = byId ?? named[0];
	if (!row)
		return `No scheduled task has the id or name "${key}". scheduled_tasks without task lists them.`;
	const lines = [
		`Scheduled task "${row.name}" (id ${row.id})`,
		`- When: ${row.when}${row.timezone ? ` (${row.timezone})` : ""}${row.enabled && row.next ? `; next ${row.next}` : ""}`,
		`- State: ${row.enabled ? "on" : "paused"}`,
		`- Where: ${row.place === "cloud" ? "in the cloud" : "on this computer"}${row.folderName ? `, project ${row.folderName}${row.folder && row.folder !== row.folderName ? ` (${row.folder})` : ""}` : ""}`,
		`- Permissions: ${row.permissions === "trusted" ? "trusted (may edit files and run commands)" : "read-only"}${row.postMessages ? "; may post messages" : ""}`,
		`- Model: ${row.model ?? "the default"}${row.effort ? `, effort ${row.effort}` : ""}`,
		`- Results go to: ${resultsGo(row)}`,
		`- Notifications: ${NOTIFY_WORDS[row.notify ?? "failures"] ?? row.notify}`,
		...(row.place === "cloud"
			? [
					`- Spending: ${row.spendCapUsd ? `a run stops at ${dollars(row.spendCapUsd * 1_000_000)}` : "no cap per run"}${row.costMicros30d ? `; ${dollars(row.costMicros30d)} in the last 30 days` : ""}`,
					`- Started from a link: ${linkWords(row) ?? "no"}`,
				]
			: []),
		...(row.pausedReason ? [`- Paused because: ${row.pausedReason}`] : []),
		...(row.notice ? [`- Notice: ${row.notice}`] : []),
		...(row.retryAt
			? [`- A failed start is tried again at ${row.retryAt}`]
			: []),
		"Prompt:",
		clip(row.promptText, 4_000),
	];
	const runs = (row.runs ?? []).slice(0, 10);
	if (runs.length === 0) lines.push("It has not run yet.");
	else {
		lines.push(
			`Last ${runs.length} run${runs.length === 1 ? "" : "s"}, newest first:`,
		);
		for (const run of runs) {
			const started = ago(run.startedAt, now);
			const parts = [
				run.status,
				run.kind === "manual"
					? "run by hand"
					: run.kind === "catch-up"
						? "catch-up for a missed time"
						: run.kind === "retry"
							? "retry of a failed start"
							: run.kind === "webhook"
								? "started by its link"
								: "on schedule",
				`started ${run.startedAt}${started ? ` (${started})` : ""}`,
				run.finishedAt ? `finished ${run.finishedAt}` : undefined,
				run.reason ? `reason: ${clip(run.reason, 300)}` : undefined,
				run.costMicros ? `cost ${dollars(run.costMicros)}` : undefined,
				run.mergeRequestUrl
					? `merge request ${run.mergeRequestUrl}`
					: undefined,
			].filter(Boolean);
			lines.push(`- ${parts.join(" · ")}`);
			if (run.result)
				lines.push(
					`  answer: ${clip(run.result.trim(), 2_000).replace(/\n/g, "\n  ")}`,
				);
		}
	}
	return lines.join("\n");
}

// -------------------------------------------------------------- the entry

/** Answers one request, as text for the model; never throws. */
export async function answerAppData(
	sources: AppDataSources,
	request: AppDataRequest,
	now: () => number = Date.now,
): Promise<string> {
	let text: string;
	try {
		switch (request.name) {
			case "usage_summary": {
				const { snapshot, home } = await sources.usage();
				text = renderUsage(snapshot, request, home);
				break;
			}
			case "app_status":
				text = renderStatus(await sources.status());
				break;
			case "cloud_tasks":
				text = renderCloud(
					await sources.cloud(request.scope ?? "chat", request.chatId),
					request,
					now(),
				);
				break;
			case "app_library":
				text = renderLibrary(
					await sources.library(request.kind ?? "all"),
					request,
				);
				break;
			case "app_settings":
				text = renderSettings(sources.settings(), request);
				break;
			case "scheduled_tasks":
				text = renderScheduled(await sources.scheduled(), request, now());
				break;
			default:
				text = "Unknown request.";
		}
	} catch (error) {
		text = `Could not read ${request.name}: ${error instanceof Error ? error.message : String(error)}`;
	}
	text = clean(text);
	return text.length > MAX_TEXT
		? `${text.slice(0, MAX_TEXT)}\n… (cut here; filter with query or lower limit)`
		: text;
}
