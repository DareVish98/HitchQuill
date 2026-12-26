/**
 * One chat in every place (docs/design/cloud-workspace.md, "Chats in sync").
 *
 * A chat runs where the person types: on their computer, or in their cloud
 * workspace from the browser. When a turn ends, the place that ran it sends
 * the whole chat (every step, as it shows) to the team server in the
 * background (chat-copies.ts `turnEnded`), under the computer and chat it
 * started as, with the next `revision`. Before a turn, and when a chat opens,
 * a place brings in a newer revision written somewhere else, so the next turn
 * has the same context wherever it runs.
 *
 * - On a computer a chat's origin is itself.
 * - The cloud workspace keeps a linked chat for each copy (made from the
 *   copy, in its own checkout of the repository) and lists it like its own;
 *   its turns write the copy back under the computer's ids.
 * - Nothing here waits on a turn: copies are sent after it and brought in
 *   before the next one, with a short timeout, never during one.
 */

import {
	type CopySummary,
	ownServer,
	registeredComputer,
} from "./chat-copies.js";
import { checkBundle, importBundle } from "./handoff.js";
import type { HostContext } from "./types.js";

/** Cloud workspace: its linked chats, by their id here. */
const LINKS = "chatSync.links";
/** Every place: the newest revision each chat here holds. */
const KNOWN = "chatSync.revisions";
/** Linked chats the cloud makes from copies, newest first. */
const RECENT = 150;

export type Origin = {
	computerId: string;
	sessionId: string;
	/** On the computer, for its summary when the cloud writes the copy. */
	folder?: string;
	folderName?: string;
	/** Cloud: the folder the linked chat is in here. */
	here?: string;
	/** Cloud: 2 once the chat holds its copy's times (2.0.34). */
	v?: number;
};

type Listed = {
	computerId: string;
	sessionId: string;
	summary: CopySummary;
	movedTo?: unknown;
};

const links = (context: HostContext) =>
	context.settings.get<Record<string, Origin>>(LINKS) ?? {};

export function linkOf(
	context: HostContext,
	sessionId: string,
): Origin | undefined {
	return context.cloud ? links(context)[sessionId] : undefined;
}

/** Which chat on the server this one is: undefined for a cloud chat that is
 * the workspace's own (it lives on the server already). */
export async function originOf(
	context: HostContext,
	sessionId: string,
): Promise<Origin | undefined> {
	if (context.cloud) return links(context)[sessionId];
	const computerId = await registeredComputer(context).catch(() => undefined);
	return computerId ? { computerId, sessionId } : undefined;
}

/** Who writes a revision: this computer's id, or "cloud". */
export function placeOf(context: HostContext): string {
	return context.cloud
		? "cloud"
		: (context.settings.get<string>("computerId") ?? "computer");
}

export function knownRevision(context: HostContext, sessionId: string): number {
	return context.settings.get<Record<string, number>>(KNOWN)?.[sessionId] ?? 0;
}

export async function setKnown(
	context: HostContext,
	sessionId: string,
	revision: number,
): Promise<void> {
	const all = context.settings.get<Record<string, number>>(KNOWN) ?? {};
	if (all[sessionId] === revision) return;
	await context.settings.set(KNOWN, { ...all, [sessionId]: revision });
}

const copyPath = (origin: { computerId: string; sessionId: string }) =>
	`/v1/chat-copies/${encodeURIComponent(origin.computerId)}/${encodeURIComponent(origin.sessionId)}`;

async function summaryOf(
	context: HostContext,
	origin: Origin,
	timeoutMs: number,
): Promise<CopySummary | undefined> {
	const query = new URLSearchParams({
		computerId: origin.computerId,
		sessionId: origin.sessionId,
	});
	const { copies } = await ownServer<{ copies?: Listed[] }>(
		context,
		`/v1/chat-copies?${query}`,
		{ timeoutMs },
	);
	return copies?.[0]?.summary;
}

/** The copy's whole chat replaces this one's (it is newer). */
async function bringIn(
	context: HostContext,
	folder: string | undefined,
	sessionId: string,
	origin: Origin,
	revision: number,
): Promise<void> {
	const copy = await ownServer<{ bundle: unknown }>(context, copyPath(origin), {
		timeoutMs: 60_000,
	});
	const bundle = checkBundle(copy.bundle);
	await (await context.client(folder)).syncSession({
		sessionId,
		session: bundle.session,
	});
	await setKnown(context, sessionId, revision);
	context.send("chat.synced", { folder, sessionId });
}

/**
 * Brings in a newer revision of this chat written somewhere else. True when
 * the chat changed. Quick when nothing is newer: one small request.
 */
export async function pullNewer(
	context: HostContext,
	folder: string | undefined,
	sessionId: string,
	options: { timeoutMs?: number } = {},
): Promise<boolean> {
	const origin = await originOf(context, sessionId);
	if (!origin) return false;
	const summary = await summaryOf(context, origin, options.timeoutMs ?? 3_000);
	const revision = summary?.revision ?? 0;
	if (!summary || revision <= knownRevision(context, sessionId)) return false;
	if (summary.by === placeOf(context)) {
		// Written from here (and the note of it lost): nothing to bring in.
		await setKnown(context, sessionId, revision);
		return false;
	}
	await bringIn(context, folder, sessionId, origin, revision);
	return true;
}

/**
 * Computer: every chat of its own that was carried on elsewhere since,
 * brought in. Cloud workspace: a linked chat for each of the person's
 * newest copies, made or brought up to date, and those whose copy was
 * deleted removed. Returns how many chats changed.
 */
export async function syncAll(context: HostContext): Promise<number> {
	const own = context.cloud
		? undefined
		: await registeredComputer(context).catch(() => undefined);
	if (!context.cloud && !own) return 0;
	const query = own ? `?${new URLSearchParams({ computerId: own })}` : "";
	const { copies } = await ownServer<{ copies?: Listed[] }>(
		context,
		`/v1/chat-copies${query}`,
	);
	// A copy whose summary can't be read here is left alone.
	const listed = (copies ?? []).filter(
		(copy) => !copy.movedTo && copy.summary && typeof copy.summary === "object",
	);
	let changed = 0;
	if (!context.cloud) {
		for (const copy of listed) {
			const revision = copy.summary.revision ?? 0;
			if (
				copy.summary.by === placeOf(context) ||
				revision <= knownRevision(context, copy.sessionId)
			)
				continue;
			const brought = await bringIn(
				context,
				copy.summary.folder || undefined,
				copy.sessionId,
				{ computerId: copy.computerId, sessionId: copy.sessionId },
				revision,
			).then(
				() => true,
				() => false,
			);
			if (brought) changed += 1;
		}
		return changed;
	}
	const all = links(context);
	const byOrigin = new Map(
		Object.entries(all).map(([id, origin]) => [
			`${origin.computerId}/${origin.sessionId}`,
			id,
		]),
	);
	const recent = [...listed]
		.sort((a, b) => b.summary.updatedAt.localeCompare(a.summary.updatedAt))
		.slice(0, RECENT);
	for (const copy of recent) {
		const key = `${copy.computerId}/${copy.sessionId}`;
		const revision = copy.summary.revision ?? 0;
		const local = byOrigin.get(key);
		try {
			if (local) {
				const link = all[local];
				if (!link) continue;
				// Linked before chats kept their copy's times: brought in once.
				const stale = link.v !== 2;
				if (
					!stale &&
					(copy.summary.by === "cloud" ||
						revision <= knownRevision(context, local))
				)
					continue;
				await bringIn(context, link.here, local, link, revision);
				if (stale) {
					all[local] = { ...link, v: 2 };
					await context.settings.set(LINKS, { ...all });
				}
			} else {
				const full = await ownServer<{ bundle: unknown }>(
					context,
					copyPath(copy),
					{ timeoutMs: 60_000 },
				);
				const bundle = checkBundle(full.bundle);
				// A repository the workspace can't clone (no Git sign-in yet,
				// say): the chat still comes, in Personal.
				const made = await importBundle(context, bundle).catch((error) => {
					if (!bundle.repo) throw error;
					const { repo: _repo, ...rest } = bundle;
					return importBundle(context, rest);
				});
				// Import leaves out the steps' runs: the sync brings them too.
				await (await context.client(made.folder)).syncSession({
					sessionId: made.sessionId,
					session: bundle.session,
				});
				all[made.sessionId] = {
					computerId: copy.computerId,
					sessionId: copy.sessionId,
					folder: copy.summary.folder,
					folderName: copy.summary.folderName,
					here: made.folder,
					v: 2,
				};
				await context.settings.set(LINKS, { ...all });
				await setKnown(context, made.sessionId, revision);
			}
			changed += 1;
		} catch {
			// One chat that can't be brought in never stops the others.
		}
	}
	// A copy deleted on the computer: its linked chat goes too.
	const present = new Set(
		listed.map((copy) => `${copy.computerId}/${copy.sessionId}`),
	);
	for (const [id, origin] of Object.entries(all)) {
		if (present.has(`${origin.computerId}/${origin.sessionId}`)) continue;
		await (await context.client(origin.here))
			.deleteSession({ sessionId: id })
			.catch(() => undefined);
		delete all[id];
		await context.settings.set(LINKS, { ...all });
		changed += 1;
	}
	if (changed) context.send("hosts", {});
	return changed;
}

/** A linked chat was deleted in the cloud: its link goes. */
export async function forgetLink(
	context: HostContext,
	sessionId: string,
): Promise<Origin | undefined> {
	const all = links(context);
	const origin = all[sessionId];
	if (!origin) return undefined;
	delete all[sessionId];
	await context.settings.set(LINKS, { ...all });
	return origin;
}
