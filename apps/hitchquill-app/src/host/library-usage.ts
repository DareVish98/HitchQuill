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
		for (const name of names) {
			if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
			const path = join(dir, name);
			try {
				const record = JSON.parse(await readFile(path, "utf8")) as AuditRecord;
				if (record.version !== 1 || !record.runId || !record.usage)
					throw new Error("not a usage record");
				const key = `${record.sessionId}:${record.runId}`;
				if (!byRun.has(key)) byRun.set(key, { record, path });
			} catch {
				skipped++;
			}
		}
	}
	return { records: [...byRun.values()], skipped };
}

/** Every chat each folder's daemon has, with deleted chats' kept usage. */
async function sessions(context: HostContext): Promise<{
	found: Array<{ session: Session; repository?: string }>;
	error?: string;
}> {
	const found: Array<{ session: Session; repository?: string }> = [];
	const errors: string[] = [];
	for (const folder of await context.folders()) {
		try {
			const client = await context.client(folder.path);
			const present = new Set<string>();
			for (let offset = 0; ; offset += 100) {
				const page = await client.listSessionSummaries({ limit: 100, offset });
				for (const { id } of page) {
					try {
						const session = await client.getSession(id);
						if (session) {
							present.add(session.id);
							found.push({
								session,
								repository: folder.home ? undefined : folder.path,
							});
						}
					} catch (error) {
						errors.push(`${folder.name} · chat ${id}: ${errorText(error)}`);
					}
				}
				if (page.length < 100) break;
			}
			try {
				const { entries } = await client.getUsageLedger();
				for (const entry of entries)
					if (!present.has(entry.session.id))
						found.push({
							session: {
								...entry.session,
								messages: [],
								runs: entry.runs,
							} as unknown as Session,
							repository: folder.home ? undefined : folder.path,
						});
			} catch {
				// An older daemon keeps no ledger; its records still count.
			}
		} catch (error) {
			errors.push(`${folder.name}: ${errorText(error)}`);
		}
	}
	return { found, error: errors.length ? errors.join("; ") : undefined };
}

let lastPaths = new Map<string, string>();

export async function usageData(
	context: HostContext,
	now = new Date(),
): Promise<UsageSnapshot> {
	const root = auditRoot();
	await mkdir(root, { recursive: true, mode: 0o700 });
	const { found, error: syncError } = await sessions(context);
	for (const { session, repository } of found)
		for (const run of session.runs ?? [])
			if (run.usage && FINISHED.includes(run.status))
				await keep(root, auditRecord(session, run, [], repository));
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
		serverTotals: await serverTotals(context),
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
		const totals: Partial<Record<UsageRangeId, number>> = {};
		for (const [range, days] of Object.entries(DAYS) as Array<
			[UsageRangeId, number | undefined]
		>) {
			const result = await client.getServerUsage(
				days === undefined ? {} : { days },
			);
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
