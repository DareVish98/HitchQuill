import { priceCall, usageModelKey } from "@hitchquill/core/pricing";
import {
	bestAvailableCost,
	readUsageAudit,
	type UsageAuditRecord,
	usageAuditDirs,
} from "@hitchquill/core/usage-audit";
import type { Session, SessionRun } from "@hitchquill/protocol";
import {
	type CommandHost,
	EXIT,
	releaseSwitchWords,
	serverRequest,
	textFlag,
} from "./host.js";

/**
 * `hqai usage`: the person's own spend. It reads the record the app's Usage
 * page adds up (one file per run, every repository, in the app's storage) and
 * prices each run with the same rule, then adds the runs only this folder's
 * chats know about (terminal chats, what deleted chats spent). Next to it: what
 * the server counts and the usage limit. Nothing here sends anything anywhere.
 */

type RunLike = Pick<SessionRun, "id" | "startedAt" | "usage" | "model"> & {
	/** What the app's record says the run cost, in micro-dollars. */
	costMicros?: number;
	repository?: string;
};
type ChatLike = { id: string; title: string; runs: readonly RunLike[] };

/** The app's records as chats, each run carrying the cost the app gives it. */
export function chatsFromAudit(
	records: readonly UsageAuditRecord[],
): ChatLike[] {
	const chats = new Map<
		string,
		{ id: string; title: string; runs: RunLike[] }
	>();
	for (const record of records) {
		const chat = chats.get(record.sessionId) ?? {
			id: record.sessionId,
			title: record.title,
			runs: [],
		};
		chat.runs.push({
			id: record.runId,
			startedAt: record.startedAt,
			usage: record.usage,
			model: record.model,
			costMicros: Math.round(bestAvailableCost(record).amount * 1_000_000),
			repository: record.repository,
		});
		chats.set(record.sessionId, chat);
	}
	return [...chats.values()];
}

/** The app's record first; then the runs it does not have. */
export function mergeChats(
	app: readonly ChatLike[],
	local: readonly ChatLike[],
): ChatLike[] {
	const seen = new Set(
		app.flatMap((chat) => chat.runs.map((run) => `${chat.id}:${run.id}`)),
	);
	const titles = new Map(local.map((chat) => [chat.id, chat.title]));
	const merged: ChatLike[] = app.map((chat) => ({
		...chat,
		title: titles.get(chat.id) ?? chat.title,
	}));
	for (const chat of local) {
		const runs = chat.runs.filter((run) => !seen.has(`${chat.id}:${run.id}`));
		if (runs.length) merged.push({ ...chat, runs });
	}
	return merged;
}

export type UsageWindow = { label: string; from: Date; to: Date };

export function usageWindow(
	flags: CommandHost["flags"],
	now: Date,
): { window: UsageWindow; days?: number } {
	if (flags.day === true) {
		const from = new Date(now.getFullYear(), now.getMonth(), now.getDate());
		return {
			window: {
				label: `today (${from.toLocaleDateString("en-CA")})`,
				from,
				to: now,
			},
			days: 1,
		};
	}
	if (typeof flags.days === "string") {
		const days = Number(flags.days);
		if (!Number.isInteger(days) || days < 1 || days > 366)
			throw new Error("--days must be a whole number from 1 to 366");
		return {
			window: {
				label: `the last ${days} days`,
				from: new Date(now.getTime() - days * 86_400_000),
				to: now,
			},
			days,
		};
	}
	const from = new Date(now.getFullYear(), now.getMonth(), 1);
	return {
		window: {
			label: from.toLocaleString("en-US", { month: "long", year: "numeric" }),
			from,
			to: now,
		},
	};
}

export type UsageRow = {
	key: string;
	micros: number;
	runs: number;
	inputTokens: number;
	outputTokens: number;
	title?: string;
};

export type LocalUsage = {
	totalMicros: number;
	runs: number;
	chats: number;
	inputTokens: number;
	outputTokens: number;
	/** Calls priced at list rates because the rate table had no row for the model. */
	listRateCalls: number;
	byModel: UsageRow[];
	byDay: UsageRow[];
	byChat: UsageRow[];
	byRepository: UsageRow[];
};

const localDay = (date: Date) => date.toLocaleDateString("en-CA");

export function summarizeLocalUsage(
	chats: readonly ChatLike[],
	window: UsageWindow,
): LocalUsage {
	const models = new Map<string, UsageRow>();
	const days = new Map<string, UsageRow>();
	const perChat = new Map<string, UsageRow>();
	const repositories = new Map<string, UsageRow>();
	let totalMicros = 0;
	let runs = 0;
	let inputTokens = 0;
	let outputTokens = 0;
	let listRateCalls = 0;
	const add = (
		map: Map<string, UsageRow>,
		key: string,
		micros: number,
		input: number,
		output: number,
		run: boolean,
		title?: string,
	) => {
		const row = map.get(key) ?? {
			key,
			micros: 0,
			runs: 0,
			inputTokens: 0,
			outputTokens: 0,
			...(title === undefined ? {} : { title }),
		};
		row.micros += micros;
		row.inputTokens += input;
		row.outputTokens += output;
		if (run) row.runs++;
		map.set(key, row);
	};
	const touched = new Set<string>();
	for (const chat of chats) {
		for (const run of chat.runs) {
			const usage = run.usage;
			const at = new Date(run.startedAt);
			if (!usage || Number.isNaN(at.getTime())) continue;
			if (at < window.from || at > window.to) continue;
			const calls = usage.calls?.length ? usage.calls : [usage];
			const seenModels = new Set<string>();
			const priced = calls.map((call) => {
				const name =
					("model" in call ? call.model : undefined) ??
					usage.model ??
					run.model ??
					"unknown";
				return {
					name,
					...priceCall(
						call,
						name === "unknown" ? undefined : name,
						undefined,
						run.startedAt,
					),
				};
			});
			// A run the app has a cost for keeps that cost; its calls share it
			// in proportion to what each would cost at the table's rates.
			const ratesTotal = priced.reduce(
				(sum, call) => sum + Number(call.micros),
				0,
			);
			const shares = priced.map((call, index) =>
				run.costMicros === undefined
					? Number(call.micros)
					: ratesTotal > 0
						? (run.costMicros * Number(call.micros)) / ratesTotal
						: index === 0
							? run.costMicros
							: 0,
			);
			const repository = run.repository ?? "this folder's chats";
			for (const [index, call] of calls.entries()) {
				const name = priced[index]?.name ?? "unknown";
				if (run.costMicros === undefined && priced[index]?.basis === "list")
					listRateCalls++;
				const micros = shares[index] ?? 0;
				const key = usageModelKey(name);
				add(
					models,
					key,
					micros,
					call.inputTokens,
					call.outputTokens,
					!seenModels.has(key),
				);
				seenModels.add(key);
				add(
					days,
					localDay(at),
					micros,
					call.inputTokens,
					call.outputTokens,
					false,
				);
				add(
					repositories,
					repository,
					micros,
					call.inputTokens,
					call.outputTokens,
					false,
				);
				add(
					perChat,
					chat.id,
					micros,
					call.inputTokens,
					call.outputTokens,
					false,
					chat.title,
				);
				totalMicros += micros;
				inputTokens += call.inputTokens;
				outputTokens += call.outputTokens;
			}
			runs++;
			const chatRow = perChat.get(chat.id);
			if (chatRow) chatRow.runs++;
			const dayRow = days.get(localDay(at));
			if (dayRow) dayRow.runs++;
			const repoRow = repositories.get(repository);
			if (repoRow) repoRow.runs++;
			touched.add(chat.id);
		}
	}
	const byCost = (a: UsageRow, b: UsageRow) => b.micros - a.micros;
	return {
		totalMicros,
		runs,
		chats: touched.size,
		inputTokens,
		outputTokens,
		listRateCalls,
		byModel: [...models.values()].sort(byCost),
		byDay: [...days.values()].sort((a, b) => a.key.localeCompare(b.key)),
		byChat: [...perChat.values()].sort(byCost),
		byRepository: [...repositories.values()].sort(byCost),
	};
}

export const usd = (micros: number): string => {
	const value = micros / 1_000_000;
	return value > 0 && value < 0.01 ? "<$0.01" : `$${value.toFixed(2)}`;
};
const tokens = (value: number): string =>
	value >= 1e6
		? `${(value / 1e6).toFixed(1)}M`
		: value >= 1e3
			? `${Math.round(value / 1e3)}k`
			: String(value);

function table(rows: UsageRow[], nameOf: (row: UsageRow) => string): string[] {
	const names = rows.map(nameOf);
	const width = Math.min(48, Math.max(8, ...names.map((name) => name.length)));
	return rows.map(
		(row, index) =>
			`  ${(names[index] ?? "").slice(0, width).padEnd(width)}  ${usd(row.micros).padStart(8)}  ${String(row.runs).padStart(4)} ${row.runs === 1 ? "run " : "runs"}  ${tokens(row.inputTokens + row.outputTokens).padStart(6)} tokens`,
	);
}

type Budget = {
	limitUsd: number;
	usedUsd: number;
	usedPercent: number;
	resetsAt: string;
};

async function readBudget(host: CommandHost): Promise<Budget | undefined> {
	if (!host.env.HITCHQUILL_API_URL || !host.env.HITCHQUILL_API_TOKEN)
		return undefined;
	try {
		const { status, body } = await serverRequest(host, "/v1/budget/status", {
			timeoutMs: 10_000,
		});
		const data = body as Record<string, unknown> | undefined;
		if (status !== 200 || !data) return undefined;
		const limit = Number(data.limitMicros);
		const used = Number(data.usedMicros);
		if (!Number.isFinite(limit) || !Number.isFinite(used)) return undefined;
		return {
			limitUsd: limit / 1_000_000,
			usedUsd: used / 1_000_000,
			usedPercent: Number(data.usedPercent) || 0,
			resetsAt: String(data.resetsAt ?? ""),
		};
	} catch {
		return undefined;
	}
}

export async function usageCommand(
	host: CommandHost,
	rawArgs: string[],
): Promise<number> {
	releaseSwitchWords(host, rawArgs);
	if (host.flags.check === true) return reconcile(host);
	const by = textFlag(host, "by");
	if (by !== undefined && !["model", "day", "chat", "repo"].includes(by))
		throw host.usageError("--by must be model, day, chat, or repo");
	const now = (host.now ?? (() => new Date()))();
	let selected: ReturnType<typeof usageWindow>;
	try {
		selected = usageWindow(host.flags, now);
	} catch (error) {
		throw host.usageError(
			error instanceof Error ? error.message : String(error),
		);
	}
	const { window, days } = selected;

	const [found, budget, audit] = await Promise.all([
		host.withClient(async (client) => {
			const sessions = await client.listSessions({
				limit: 1000,
				messageTail: 1,
			});
			const ledger = await client.getUsageLedger().catch(() => ({
				entries: [],
			}));
			const chats: ChatLike[] = [
				...sessions.map((session: Session) => ({
					id: session.id,
					title: session.title,
					runs: session.runs ?? [],
				})),
				...ledger.entries.map((entry) => ({
					id: entry.session.id,
					title: `${entry.session.title} (deleted)`,
					runs: entry.runs as RunLike[],
				})),
			];
			const server = await client
				.getServerUsage(days ? { days } : {})
				.catch(() => ({ available: false as const }));
			return { chats, server };
		}),
		readBudget(host),
		readUsageAudit(usageAuditDirs(host.env)),
	]);
	const local = mergeChats(chatsFromAudit(audit.records), found.chats);
	const server = found.server;

	const summary = summarizeLocalUsage(local, window);
	const data = {
		period: {
			label: window.label,
			from: window.from.toISOString(),
			to: window.to.toISOString(),
		},
		thisComputer: {
			costUsd: summary.totalMicros / 1_000_000,
			runs: summary.runs,
			chats: summary.chats,
			inputTokens: summary.inputTokens,
			outputTokens: summary.outputTokens,
			listRateCalls: summary.listRateCalls,
			appRecord: audit.found.length
				? {
						folders: audit.found,
						runs: audit.records.length,
						unreadable: audit.unreadable,
					}
				: null,
		},
		server: server.available
			? { available: true, costUsd: server.costUsd }
			: { available: false },
		budget: budget ?? null,
		byModel: summary.byModel.map(rowData),
		byDay: summary.byDay.map(rowData),
		byRepository: summary.byRepository.map(rowData),
		byChat: summary.byChat.slice(0, 10).map((row) => ({
			...rowData(row),
			id: row.key,
			title: row.title,
		})),
	};
	const lines = [
		`HitchQuill usage, ${window.label}`,
		`This computer: ${usd(summary.totalMicros)} over ${summary.runs} runs in ${summary.chats} chats, ${tokens(summary.inputTokens + summary.outputTokens)} tokens${summary.listRateCalls ? " (some calls priced at list rates)" : ""}`,
		audit.found.length
			? `  from the app's usage record (every repository) and this folder's chats${audit.unreadable ? `; ${audit.unreadable} records could not be read` : ""}`
			: "  from this folder's chats only (the app's usage record was not found on this computer)",
		server.available
			? `Server counts: ${usd((server.costUsd ?? 0) * 1_000_000)}${days ? "" : " (calendar month, UTC)"}`
			: "Server counts: not available (signed out or offline)",
	];
	if (budget)
		lines.push(
			`Usage limit: ${usd(budget.usedUsd * 1_000_000)} of ${usd(budget.limitUsd * 1_000_000)} (${Math.round(budget.usedPercent)}%)${budget.resetsAt ? `, resets ${budget.resetsAt.slice(0, 10)}` : ""}`,
		);
	else if (!host.env.HITCHQUILL_API_URL || !host.env.HITCHQUILL_API_TOKEN)
		lines.push(
			"Usage limit: not shown (set HITCHQUILL_API_URL and HITCHQUILL_API_TOKEN)",
		);
	if (!by || by === "model")
		lines.push("", "By model:", ...table(summary.byModel, (row) => row.key));
	if (!by || by === "repo")
		lines.push(
			"",
			"By repository:",
			...table(summary.byRepository.slice(0, by ? 50 : 5), (row) =>
				shortPath(row.key, host.env.HOME),
			),
		);
	if (by === "day")
		lines.push("", "By day:", ...table(summary.byDay, (row) => row.key));
	if (!by || by === "chat")
		lines.push(
			"",
			"Biggest chats:",
			...table(summary.byChat.slice(0, by ? 25 : 5), (row) =>
				row.title
					? `${row.title.length > 36 ? `${row.title.slice(0, 35)}…` : row.title} · ${row.key.slice(0, 8)}`
					: row.key,
			),
		);
	host.print(data, lines.join("\n"));
	return EXIT.success;
}

const shortPath = (path: string, home: string | undefined) =>
	home && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;

const rowData = (row: UsageRow) => ({
	key: row.key,
	costUsd: row.micros / 1_000_000,
	runs: row.runs,
	inputTokens: row.inputTokens,
	outputTokens: row.outputTokens,
});

/** The app's "Check My Usage Against the Dashboard". */
async function reconcile(host: CommandHost): Promise<number> {
	const full = host.flags.full === true;
	const result = await host.withClient((client) => client.reconcileUsage(full));
	const text = result.signedOut
		? "Not signed in to HitchQuill, so the dashboard could not be checked. Sign in from the app, then run this again."
		: `Checked ${result.checked} runs against the dashboard${full ? " (all history)" : " (recent weeks; add --full for everything)"}: ${result.differing} differed, ${result.sent} sent, ${result.failed} failed.`;
	host.print(result, text);
	if (result.signedOut) return EXIT.unavailable;
	return result.failed > 0 ? EXIT.failure : EXIT.success;
}
