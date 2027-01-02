/**
 * Moving a chat between a person's computer and their cloud workspace
 * (docs/design/cloud-workspace.md, "Moving a chat"). The page asks the
 * chat's host to export it, the other host to import it, and the first to
 * mark it moved:
 *
 * - `chat.handoff.export`: the chat as JSON (secrets taken out) plus where
 *   its work is. A checkout with unpushed or uncommitted work is pushed to a
 *   snapshot branch first (`hitchquill/start-<id>`, as cloud tasks do), so
 *   the other host can fetch it; the checkout itself is left untouched.
 * - `chat.handoff.import`: finds that repository here (a cloud workspace
 *   clones it), checks out the chat's work (a worktree of its own on a
 *   computer, so nobody's checkout is switched under them) and makes the
 *   chat from the export.
 * - `chat.handoff.done`: the original stops taking messages (moved-chats.ts).
 */
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, resolve } from "node:path";
import type { Session } from "@hitchquill/protocol";
import {
	defaultRun,
	httpsRepositoryUrl,
	inspectLocalRepository,
	pushSnapshot,
	type Run,
} from "@hitchquill/sdk";
import { id, oneOf, RequestError, record, text } from "./check.js";
import { addRepository } from "./cloud-workspace.js";
import { markMoved, refuseIfMoved } from "./moved-chats.js";
import { type Handlers, type HostContext, handler } from "./types.js";

/** Below the relay's frame limit, leaving room for the rest of the frame. */
export const MAX_EXPORT_CHARS = 12 * 1024 * 1024;
const BRANCH = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/;
const COMMIT = /^[0-9a-f]{7,64}$/;
const LIVE = new Set([
	"queued",
	"running",
	"waiting_approval",
	"waiting_input",
]);

export type HandoffRepo = {
	remote: string;
	branch?: string;
	commit: string;
	snapshot: boolean;
};

export type HandoffBundle = {
	version: 1;
	title: string;
	session: string;
	repo?: HandoffRepo;
	from: {
		environment: "cloud" | "computer";
		name: string;
		folder: string;
		sessionId: string;
		/** The sidebar folders the chat is filed in there, outermost first. */
		chatFolders?: string[];
	};
};

/** Test seams: git, and the snapshot code cloud tasks use. */
export type HandoffDeps = {
	run: Run;
	inspect: typeof inspectLocalRepository;
	snapshot: typeof pushSnapshot;
};
let deps: HandoffDeps = {
	run: defaultRun,
	inspect: inspectLocalRepository,
	snapshot: pushSnapshot,
};
export function setHandoffDeps(next: Partial<HandoffDeps>): void {
	deps = { ...deps, ...next };
}

const environmentOf = (context: HostContext) =>
	context.environment ?? { kind: "computer" as const, name: "This computer" };

const homeOf = async (context: HostContext) =>
	(await context.folders()).find((folder) => folder.home)?.path;

function sameRepository(a: string, b: string): boolean {
	const plain = (value: string) =>
		httpsRepositoryUrl(value)
			.toLowerCase()
			.replace(/\/+$/, "")
			.replace(/\.git$/, "");
	try {
		return plain(a) === plain(b);
	} catch {
		return false;
	}
}

/** Where the chat's work is, pushed so another host can fetch it. */
async function repoOf(
	path: string,
	sessionId: string,
): Promise<HandoffRepo | undefined> {
	let local: Awaited<ReturnType<typeof inspectLocalRepository>>;
	try {
		local = await deps.inspect(path, deps.run);
	} catch {
		return undefined; // not a git checkout
	}
	if (!local.dirty && local.pushed) {
		const branch = (
			await deps
				.run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: path })
				.catch(() => "")
		).trim();
		return {
			remote: local.repository,
			...(branch && branch !== "HEAD" && BRANCH.test(branch) ? { branch } : {}),
			commit: local.baseRef,
			snapshot: false,
		};
	}
	const snapshot = await deps.snapshot(path, {
		run: deps.run,
		id: sessionId.replace(/[^A-Za-z0-9]/g, "").slice(0, 12) || undefined,
	});
	return {
		remote: local.repository,
		...(snapshot.branch ? { branch: snapshot.branch } : {}),
		commit: snapshot.commit,
		snapshot: Boolean(snapshot.branch),
	};
}

/** Where the chat's work is as far as it is pushed, never pushing anything:
 * for the server's copy of a chat (chat-copies.ts), made after every turn
 * while the person works. Another host picks up the upstream branch (or the
 * last pushed commit); what is only on this computer stays here. */
async function pushedRepoOf(path: string): Promise<HandoffRepo | undefined> {
	const git = async (args: string[]) =>
		(await deps.run("git", args, { cwd: path }).catch(() => "")).trim();
	const origin = await git(["remote", "get-url", "origin"]);
	if (!origin) return undefined;
	let remote: string;
	try {
		remote = httpsRepositoryUrl(origin);
	} catch {
		return undefined;
	}
	const upstream = await git([
		"rev-parse",
		"--abbrev-ref",
		"--symbolic-full-name",
		"@{u}",
	]);
	const branch = upstream.startsWith("origin/")
		? upstream.slice("origin/".length)
		: undefined;
	const commit =
		(upstream ? await git(["merge-base", "HEAD", "@{u}"]) : "") ||
		(await git(["merge-base", "HEAD", "origin/HEAD"]));
	if (!COMMIT.test(commit)) return undefined;
	return {
		remote,
		...(branch && BRANCH.test(branch) ? { branch } : {}),
		commit,
		snapshot: false,
	};
}

/**
 * The chat as a bundle another host can import. `move` (Continue in…)
 * pushes a snapshot of unpushed work; `copy` (the server's copy) only says
 * what is already pushed. Undefined when the chat is too long to carry.
 */
export async function bundleFor(
	context: HostContext,
	folder: string | undefined,
	sessionId: string,
	mode: "move" | "copy",
	options: { full?: boolean } = {},
): Promise<
	| {
			bundle: HandoffBundle;
			session: Session;
	  }
	| undefined
> {
	const client = await context.client(folder);
	const session = await client.getSession(sessionId);
	if (!session) throw new RequestError("That chat is gone");
	if (mode === "move" && session.runs.some((run) => LIVE.has(run.status)))
		throw new RequestError("Stop this chat before moving it");
	const exported = await client.exportSession({
		sessionId,
		format: "json",
		// A synced copy is the person's own, sealed on the server: it keeps
		// every step as it was, so it shows the same everywhere.
		shareSafe: options.full !== true,
	});
	if (exported.content.length > MAX_EXPORT_CHARS) return undefined;
	const home = await homeOf(context);
	const where = session.workLocation?.path ?? folder;
	const repo =
		where && where !== home
			? mode === "move"
				? await repoOf(where, sessionId)
				: await pushedRepoOf(where)
			: undefined;
	const environment = environmentOf(context);
	return {
		session,
		bundle: {
			version: 1,
			title: session.title || "Chat",
			session: exported.content,
			...(repo ? { repo } : {}),
			from: {
				environment: environment.kind,
				name: environment.name,
				folder: folder ?? home ?? "",
				sessionId,
			},
		},
	};
}

/** A chat from another place as a new chat here: in this host's checkout of
 * its repository (cloned first in a cloud workspace), or in Personal. */
export async function importBundle(
	context: HostContext,
	bundle: HandoffBundle,
	/** Where the chat goes when it has no repository checked out here
	 * (Personal when not given). */
	into?: string,
): Promise<{
	folder: string | undefined;
	sessionId: string;
	notes?: string[];
}> {
	const notes: string[] = [];
	let folder: string | undefined;
	let placed: Awaited<ReturnType<typeof checkOut>> | undefined;
	if (bundle.repo) {
		folder = await checkoutOf(context, bundle.repo.remote);
		if (!folder && context.cloud)
			folder = (await addRepository(context, bundle.repo.remote)).folder;
		if (folder) {
			placed = await checkOut(
				context,
				folder,
				bundle.repo,
				bundle.from.sessionId,
			);
			if (placed.note) notes.push(placed.note);
		} else
			notes.push(
				`${bundle.repo.remote} isn't checked out here, so the chat is in ${into ? basename(into) : "Personal"}.`,
			);
	}
	folder ??= into;
	const client = await context.client(folder);
	const session = await client.importSession({
		session: bundle.session,
		title: bundle.title,
	});
	const worktree = placed?.worktree;
	if (worktree && bundle.repo && placed)
		await client
			.setWorkLocation({
				sessionId: session.id,
				workLocation: {
					mode: "existing",
					path: worktree,
					branch: placed.branch,
					baseRef: bundle.repo.commit,
					baseCommit: bundle.repo.commit,
					nameSource: "auto",
				},
			})
			.catch(() => notes.push(`Its work is checked out in ${worktree}.`));
	return {
		folder: folder ?? (await homeOf(context)),
		sessionId: session.id,
		...(notes.length ? { notes } : {}),
	};
}

export function checkBundle(value: unknown): HandoffBundle {
	const bundle = record(value, "bundle");
	if (bundle.version !== 1)
		throw new RequestError("This chat was exported by another version");
	const session = text(bundle.session, "session", { max: MAX_EXPORT_CHARS });
	const from = record(bundle.from, "from");
	let repo: HandoffRepo | undefined;
	if (bundle.repo !== undefined && bundle.repo !== null) {
		const raw = record(bundle.repo, "repo");
		const remote = text(raw.remote, "remote", { max: 2048 });
		if (!/^https:\/\//.test(remote))
			throw new RequestError("The chat's repository is not an https address");
		const commit = text(raw.commit, "commit", { max: 64 });
		if (!COMMIT.test(commit)) throw new RequestError("commit is not a commit");
		const branch =
			raw.branch === undefined || raw.branch === null
				? undefined
				: text(raw.branch, "branch", { max: 200 });
		if (branch !== undefined && !BRANCH.test(branch))
			throw new RequestError("branch is not a branch name");
		repo = {
			remote,
			commit,
			snapshot: raw.snapshot === true,
			...(branch ? { branch } : {}),
		};
	}
	return {
		version: 1,
		title: text(bundle.title, "title", { max: 200 }).trim() || "Chat",
		session,
		...(repo ? { repo } : {}),
		from: {
			environment: oneOf(from.environment, "environment", [
				"cloud",
				"computer",
			] as const),
			name: text(from.name, "name", { max: 80 }),
			folder: text(from.folder, "folder", { max: 4096, empty: true }),
			sessionId: id(from.sessionId, "sessionId"),
			...chatFoldersOf(from.chatFolders),
		},
	};
}

/** A bundle's sidebar folder path, if it has a readable one. */
function chatFoldersOf(value: unknown): { chatFolders?: string[] } {
	if (!Array.isArray(value)) return {};
	const names = value
		.slice(0, 8)
		.filter((name): name is string => typeof name === "string")
		.map((name) => name.trim().slice(0, 120))
		.filter(Boolean);
	return names.length ? { chatFolders: names } : {};
}

/** The folder here whose origin is that repository, if any. */
async function checkoutOf(
	context: HostContext,
	remote: string,
): Promise<string | undefined> {
	for (const folder of await context.folders()) {
		if (folder.home) continue;
		const origin = await deps
			.run("git", ["remote", "get-url", "origin"], { cwd: folder.path })
			.catch(() => "");
		if (origin.trim() && sameRepository(origin.trim(), remote))
			return folder.path;
	}
	return undefined;
}

/** The chat's work, checked out where the imported chat will run. */
async function checkOut(
	context: HostContext,
	checkout: string,
	repo: HandoffRepo,
	sessionId: string,
): Promise<{ worktree?: string; branch: string; note?: string }> {
	const git = (args: string[]) =>
		deps.run("git", args, {
			cwd: checkout,
			env: { GIT_TERMINAL_PROMPT: "0" },
			timeoutMs: 5 * 60_000,
		});
	const ref = repo.branch ?? repo.commit;
	const own = `hitchquill/handoff-${sessionId.slice(0, 8)}`;
	let branch = repo.branch ?? own;
	try {
		await git(["fetch", "--no-tags", "origin", ref]);
	} catch {
		return {
			branch,
			note: `Its work (${ref}) could not be fetched here; the chat starts from what is checked out.`,
		};
	}
	const dirty = Boolean((await git(["status", "--porcelain"])).trim());
	// A workspace's own clone is HitchQuill's: switch it when nothing is
	// changed there. A computer's checkout is the person's: always a
	// worktree beside it, so nothing of theirs moves.
	const switching = environmentOf(context).kind === "cloud" && !dirty;
	// A branch of that name here may hold commits that were never pushed, or
	// be checked out in another folder: the work then gets a branch of its
	// own, and the one here stays as it is.
	let note: string | undefined;
	if (!(await canMove(git, branch, switching))) {
		const taken = branch;
		branch = own;
		for (let n = 2; !(await canMove(git, branch, switching)); n++)
			branch = `${own}-${n}`;
		note = `${taken} is already in use here, so the chat's work is on ${branch}.`;
	}
	const placed = { branch, ...(note ? { note } : {}) };
	if (switching) {
		await git(["checkout", "-B", branch, "FETCH_HEAD"]);
		return placed;
	}
	const base = resolve(
		context.dataDir ?? resolve(checkout, ".."),
		"worktrees",
		`${basename(checkout)}-${sessionId.slice(0, 8)}`,
	);
	// The folder of an earlier move of this chat may still be there.
	let worktree = base;
	for (let n = 2; existsSync(worktree); n++) worktree = `${base}-${n}`;
	await mkdir(resolve(worktree, ".."), { recursive: true });
	await git(["worktree", "add", "-B", branch, worktree, "FETCH_HEAD"]);
	return { worktree, ...placed };
}

/** Whether a branch may be pointed at what was just fetched: it does not
 * exist here, or all its commits are in the fetch and no folder has it
 * checked out (the folder being switched, when `switching`, may). */
async function canMove(
	git: (args: string[]) => Promise<string>,
	branch: string,
	switching: boolean,
): Promise<boolean> {
	const ref = `refs/heads/${branch}`;
	const listed = await git([
		"for-each-ref",
		"--format=%(refname)%09%(HEAD)%09%(worktreepath)",
		ref,
	]);
	const found = listed
		.split("\n")
		.map((line) => line.split("\t"))
		.find(([name]) => name === ref);
	if (!found) return true;
	const [, head, folder] = found;
	if (folder && !(switching && head === "*")) return false;
	return git(["merge-base", "--is-ancestor", ref, "FETCH_HEAD"]).then(
		() => true,
		() => false,
	);
}

export const handoffHandlers: Handlers = {
	"chat.handoff.export": handler(
		(input) => ({
			folder:
				input.folder === undefined || input.folder === null
					? undefined
					: text(input.folder, "folder", { max: 4096 }),
			sessionId: id(input.sessionId, "sessionId"),
		}),
		async ({ folder, sessionId }, context) => {
			refuseIfMoved(context, sessionId);
			const made = await bundleFor(context, folder, sessionId, "move");
			if (!made)
				throw new RequestError(
					"This chat is too long to move. Compact it first, or fork the part you need.",
				);
			return { bundle: made.bundle };
		},
	),
	"chat.handoff.import": handler(
		(input) => ({ bundle: checkBundle(input.bundle) }),
		async ({ bundle }, context) => importBundle(context, bundle),
	),
	"chat.handoff.done": handler(
		(input) => {
			const to = record(input.to, "to");
			return {
				sessionId: id(input.sessionId, "sessionId"),
				to: {
					environment: oneOf(to.environment, "environment", [
						"cloud",
						"computer",
					] as const),
					name: text(to.name, "name", { max: 80 }),
					sessionId: id(to.sessionId, "sessionId"),
				},
			};
		},
		async ({ sessionId, to }, context) => {
			await markMoved(context, sessionId, to);
			return { ok: true };
		},
	),
};
