/**
 * Library → Usage: what each chat cost, as the shell's Usage page counts it.
 *
 * Every finished run with provider-reported usage is kept as one audit record
 * (the shell's format, one JSON file per run), so a month's figure outlives
 * the chat. Records the shell (HitchQuill Code) already keeps on this computer
 * count too. Prices: the app has no Databricks rate table, so runs are priced
 * at the model family's list rates and marked as estimates, as the shell does
 * when no rate covers a run.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { usageAuditDirs } from "@hitchquill/core/usage-audit";
import type { Session } from "@hitchquill/protocol";
import { id } from "./check.js";
import { errorText, type Reply } from "./library-common.js";
import {
	type AuditRecord,
	auditRecord,
	monthKey,
	snapshotNode,
	summarizeUsageMonths,
	summarizeUsageRanges,
	type UsageNode,
	type UsageRangeId,
	type UsageSnapshot,
} from "./library-usage-core.js";
import { usageNodes } from "./library-usage-tree.js";
import { type Handlers, type HostContext, handler } from "./types.js";

export { usageNodes };

const FINISHED = ["completed", "cancelled", "failed", "interrupted"];

/** One run's record file: the shell's name for it, so both read the same. */
function auditFile(root: string, sessionId: string, runId: string): string {
	return join(
		root,
		`${createHash("sha256").update(`${sessionId}\0${runId}`).digest("hex")}.json`,
	);
}

/** Where the app keeps its own records: beside its other state. */
export function auditRoot(env = process.env): string {
	return join(
		env.HITCHQUILL_STATE_HOME ?? join(homedir(), ".hitchquill"),
		"usage-audit",
		"v1",
	);
}

/** Folders read for records: the app's own, then the shell's (left out when
 * the app runs with its own state folder, as in a test). */
export function auditDirs(env = process.env): string[] {
	const own = auditRoot(env);
	return env.HITCHQUILL_STATE_HOME ? [own] : [own, ...usageAuditDirs(env)];
}

/** Writes a run's record once, and again only when later usage (a background
 * sub-agent finishing after its parent) changed it. */
async function keep(root: string, record: AuditRecord): Promise<void> {
	const path = auditFile(root, record.sessionId, record.runId);
	try {
		await writeFile(path, `${JSON.stringify(record, null, 2)}\n`, {
			flag: "wx",
			mode: 0o600,
		});
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		const previous = JSON.parse(await readFile(path, "utf8")) as AuditRecord;
		if (
			JSON.stringify(previous.usage) === JSON.stringify(record.usage) &&
			(previous.prompt !== undefined || record.prompt === undefined)
		)
			return;
		const temp = `${path}.${randomUUID()}.tmp`;
		await writeFile(
			temp,
			`${JSON.stringify({ ...record, prompt: record.prompt ?? previous.prompt }, null, 2)}\n`,
			{ flag: "wx", mode: 0o600 },
		);
		await rename(temp, path);
	}
}

async function readRecords(dirs: string[]): Promise<{
	records: Array<{ record: AuditRecord; path: string }>;
	skipped: number;
}> {
	const byRun = new Map<string, { record: AuditRecord; path: string }>();
	let skipped = 0;
	for (const dir of dirs) {
		let names: string[];
		try {
			names = await readdir(dir);
		} catch {
			continue;
		}
		const read = await Promise.all(
			names
				.filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
				.map(async (name) => {
					const path = join(dir, name);
					try {
						const record = JSON.parse(
							await readFile(path, "utf8"),
						) as AuditRecord;
						if (record.version !== 1 || !record.runId || !record.usage)
							throw new Error("not a usage record");
						return { record, path };
					} catch {
						return undefined;
					}
				}),
		);
		for (const item of read) {
			if (!item) {
				skipped++;
				continue;
			}
			const key = `${item.record.sessionId}:${item.record.runId}`;
			if (!byRun.has(key)) byRun.set(key, item);
		}
	}
	return { records: [...byRun.values()], skipped };
}

/** When each chat was last counted (`folder\0chat` → its updatedAt), kept
 * beside the records so a restart does not read every transcript again. */
type Synced = Record<string, string>;

function syncedFile(root: string): string {
	return join(root, "synced-chats.json");
}

async function readSynced(root: string): Promise<Synced> {
	try {
		const value = JSON.parse(await readFile(syncedFile(root), "utf8"));
		return value && typeof value === "object" ? (value as Synced) : {};
	} catch {
		return {};
	}
}

async function writeSynced(root: string, synced: Synced): Promise<void> {
	const path = syncedFile(root);
	const temp = `${path}.${randomUUID()}.tmp`;
	await writeFile(temp, JSON.stringify(synced), { mode: 0o600 });
	await rename(temp, path);
}

/** A finished run with usage that names no model of its own. */
function needsPrompt(run: NonNullable<Session["runs"]>[number]): boolean {
	if (!run.usage || !FINISHED.includes(run.status)) return false;
	const usage = run.usage as {
		model?: string;
		calls?: Array<{ model?: string }>;
	};
	const models = new Set(
		(usage.calls ?? []).map((call) => call.model).filter(Boolean),
	);
	return !usage.model && models.size !== 1;
}

/** Runs `work` over `items`, a few at a time. */
async function eachLimited<T>(
	items: T[],
	limit: number,
	work: (item: T) => Promise<void>,
): Promise<void> {
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, async () => {
			while (next < items.length) await work(items[next++] as T);
		}),
	);
}

/** The chats changed since they were last counted, in every folder at once,
 * with deleted chats' kept usage. A chat that has not changed already has
 * its records, so its transcript is not read again. */
async function sessions(
	context: HostContext,
	synced: Synced,
): Promise<{
	found: Array<{ session: Session; repository?: string }>;
	seen: Synced;
	error?: string;
}> {
	const found: Array<{ session: Session; repository?: string }> = [];
	const seen: Synced = {};
	const errors: string[] = [];
	await Promise.all(
		(await context.folders()).map(async (folder) => {
			const repository = folder.home ? undefined : folder.path;
			try {
				const client = await context.client(folder.path);
				// The list carries each chat's runs and only its newest message:
				// reading every transcript in full took minutes on a large store.
				const changed: Session[] = [];
				for (let offset = 0; ; offset += 500) {
					const page = await client.listSessions({
						messageTail: 1,
						limit: 500,
						offset,
					});
					for (const session of page) {
						const key = `${folder.path}\0${session.id}`;
						if (session.runs?.some((run) => run.status === "running")) continue;
						seen[key] = session.updatedAt;
						if (synced[key] !== session.updatedAt) changed.push(session);
					}
					if (page.length < 500) break;
				}
				await eachLimited(changed, 4, async (listed) => {
					// A run whose usage names no model is priced by the model its
					// prompt asked for, which only the full transcript holds.
					if (!(listed.runs ?? []).some(needsPrompt)) {
						found.push({ session: listed, repository });
						return;
					}
					try {
						const session = await client.getSession(listed.id);
						if (session) found.push({ session, repository });
					} catch (error) {
						delete seen[`${folder.path}\0${listed.id}`];
						errors.push(
							`${folder.name} · chat ${listed.id}: ${errorText(error)}`,
						);
					}
				});
				try {
					const { entries } = await client.getUsageLedger();
					for (const entry of entries)
						if (!seen[`${folder.path}\0${entry.session.id}`])
							found.push({
								session: {
									...entry.session,
									messages: [],
									runs: entry.runs,
								} as unknown as Session,
								repository,
							});
				} catch {
					// An older daemon keeps no ledger; its records still count.
				}
			} catch (error) {
				// Keep what was counted before for a folder that did not answer.
				for (const [key, at] of Object.entries(synced))
					if (key.startsWith(`${folder.path}\0`)) seen[key] = at;
				errors.push(`${folder.name}: ${errorText(error)}`);
			}
		}),
	);
	return { found, seen, error: errors.length ? errors.join("; ") : undefined };
}

let lastPaths = new Map<string, string>();

/** One count at a time: opening Usage again while it counts waits for the
 * same answer instead of reading every chat a second time. */
let counting: Promise<UsageSnapshot> | undefined;
/** The last count, shown at once the next time Usage opens while a fresh
 * one is made; the page gets that one when it is ready. */
const lastCount = new WeakMap<HostContext, UsageSnapshot>();

/** The last count on disk, so Usage opens at once after a restart too. */
function countFile(): string {
	return join(auditRoot(), "last-count.json");
}

async function savedCount(): Promise<UsageSnapshot | undefined> {
	try {
		const saved = JSON.parse(await readFile(countFile(), "utf8"));
		return saved?.state === "ready" ? (saved as UsageSnapshot) : undefined;
	} catch {
		return undefined;
	}
}

function count(context: HostContext, now: Date): Promise<UsageSnapshot> {
	counting ??= countUsage(context, now)
		.then(async (snapshot) => {
			lastCount.set(context, snapshot);
			const path = countFile();
			const temp = `${path}.${randomUUID()}.tmp`;
			await writeFile(temp, JSON.stringify(snapshot), { mode: 0o600 })
				.then(() => rename(temp, path))
				.catch(() => undefined);
			return snapshot;
		})
		.finally(() => {
			counting = undefined;
		});
	return counting;
}

export async function usageData(
	context: HostContext,
	now = new Date(),
	refresh = false,
): Promise<UsageSnapshot> {
	// After a change (a new rate, a sign-in) the page waits for a new count.
	if (refresh) return count(context, now);
	const last = lastCount.get(context) ?? (await savedCount());
	if (!last) return count(context, now);
	void count(context, now).then(
		(data) => context.send("library", { type: "data", section: "usage", data }),
		() => undefined,
	);
	return last;
}

async function countUsage(
	context: HostContext,
	now: Date,
): Promise<UsageSnapshot> {
	const root = auditRoot();
	await mkdir(root, { recursive: true, mode: 0o700 });
	const totals = serverTotals(context);
	const {
		found,
		seen,
		error: syncError,
	} = await sessions(context, await readSynced(root));
	await eachLimited(found, 16, async ({ session, repository }) => {
		for (const run of session.runs ?? [])
			if (run.usage && FINISHED.includes(run.status))
				await keep(root, auditRecord(session, run, [], repository));
	});
	await writeSynced(root, seen).catch(() => undefined);
	const { records, skipped } = await readRecords(auditDirs());
	lastPaths = new Map(
		records.map(({ record, path }) => [
			`${record.sessionId}:${record.runId}`,
			path,
		]),
	);
	const issues: UsageNode[] = syncError
		? [
				{
					id: "sync-error",
					label: "Some chat usage is missing",
					description: "See details for affected chats",
					tooltip: `Some chats could not be counted; totals are incomplete. ${syncError}`,
					icon: "warning",
				},
			]
		: [];
	const nodes = usageNodes(records, issues, root, now);
	const plain = records.map(({ record }) => record);
	const { ranges, seriesModels } = summarizeUsageRanges(
		plain,
		now,
		[],
		skipped,
	);
	return {
		state: "ready",
		months: summarizeUsageMonths(
			plain,
			monthKey(now.toISOString()),
			Boolean(syncError),
		),
		ranges,
		seriesModels,
		serverTotals: await totals,
		issues: issues.map(snapshotNode),
		nodes: nodes.map(snapshotNode),
	};
}

const DAYS: Record<UsageRangeId, number | undefined> = {
	"24h": 1,
	"7d": 7,
	"30d": 30,
	month: undefined,
	"90d": 90,
};

/** What the team server counts for this person, when one answers. */
async function serverTotals(
	context: HostContext,
): Promise<Partial<Record<UsageRangeId, number>> | undefined> {
	try {
		const client = await context.client();
		const results = await Promise.all(
			(Object.entries(DAYS) as Array<[UsageRangeId, number | undefined]>).map(
				async ([range, days]) => ({
					range,
					result: await client.getServerUsage(
						days === undefined ? {} : { days },
					),
				}),
			),
		);
		const totals: Partial<Record<UsageRangeId, number>> = {};
		for (const { range, result } of results) {
			if (!result.available || typeof result.costUsd !== "number")
				return undefined;
			totals[range] = result.costUsd;
		}
		return totals;
	} catch {
		return undefined;
	}
}

export const usageHandlers: Handlers = {
	// The rows that do something: a run's audit record and the audit folder,
	// shown in Finder (the app has no editor to open JSON in).
	"library.usageNode": handler(
		(input) => ({ id: id(input.id, "id") }),
		async ({ id: node }, context): Promise<Reply> => {
			if (node === "audit-location") {
				await context.openExternal(auditRoot());
				return {};
			}
			const match = node.match(/^audit:(.+):([^:]+)$/);
			const path = match ? lastPaths.get(`${match[1]}:${match[2]}`) : undefined;
			if (!path)
				return { notice: { text: "That record is gone.", tone: "error" } };
			await context.openExternal(path);
			return {};
		},
	),
};
