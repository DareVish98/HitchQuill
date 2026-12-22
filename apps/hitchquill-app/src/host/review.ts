/**
 * The review pane beside a chat: what the chat changed (by turn, for the whole
 * chat, or everything uncommitted), the merge requests and Jira tickets it
 * worked on with their pipelines, its sub-agents and background processes,
 * the files it touched, the commands it ran, the servers they started, what
 * it made for the person, the plan it is waiting on, and its details.
 *
 * HitchQuill Code builds this in its chat editor from what the transcript
 * shows; here it is built from the daemon's saved session, Git and the
 * GitLab CLI, with the same editor-free helpers. Every request names the chat
 * (`folder` + `sessionId`), and anything the page may act on (a file, a job, a
 * server) must be one this chat's own review lists.
 */
import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { HitchQuillClient } from "@hitchquill/client";
import type { Message, Session } from "@hitchquill/protocol";
// The chat page's own helpers (a plain module, no editor): rebuilding a saved
// edit's diff, and telling a command that started a server.
// @ts-expect-error A plain .mjs module without type declarations.
import * as chatUi from "../../../hitchquill-code/extension/media/chat-ui.mjs";
import {
	type Deliverable,
	DeliverableList,
	deliverablePathsInCommand,
	filesWrittenSince,
	isNotMadeForPerson,
	kindOfPath,
	setDeveloperView,
} from "../../../hitchquill-code/extension/src/deliverables";
import { gitReadOnly } from "../../../hitchquill-code/extension/src/gitReadOnly";
import {
	JiraSession,
	jiraSaveSteps,
	parseJiraChanges,
} from "../../../hitchquill-code/extension/src/jiraEdit";
import { fetchJiraTicket } from "../../../hitchquill-code/extension/src/jiraLookup";
import {
	type JiraRef,
	type JiraTicket,
	jiraTicketsInTranscript,
} from "../../../hitchquill-code/extension/src/jiraTickets";
import {
	createdMergeRequests,
	type MergeRequestRef,
	parseMergeRequestUrl,
} from "../../../hitchquill-code/extension/src/mergeRequestLinks";
import {
	fetchMergeRequestState,
	runPipelineJob,
} from "../../../hitchquill-code/extension/src/mergeRequestLookup";
import {
	count,
	flag,
	id,
	oneOf,
	optionalOneOf,
	optionalText,
	RequestError,
	text,
} from "./check.js";
import { type Handlers, type HostContext, handler } from "./types.js";

setDeveloperView(true);

export const SCOPES = ["last turn", "this chat", "working tree"] as const;
export type ReviewScope = (typeof SCOPES)[number];
export type ReviewState = "running" | "waiting" | "failed" | "done" | "idle";

export type ChangedFile = {
	path: string;
	added: number;
	deleted: number;
	status?: "M" | "A" | "D" | "R";
	unified?: string;
};

export type ReviewWorker = {
	id: string;
	kind: "agent" | "process";
	title: string;
	meta?: string;
	status: "running" | "waiting" | "done" | "failed" | "cancelled";
	steps?: string[];
	requestId?: string;
};

export type ReviewProcess = { id: string; label: string; status: string };
export type TouchedFile = {
	path: string;
	reason: "read" | "edited" | "created";
};
export type ReviewServer = { url: string; command?: string; running?: boolean };

/** The same shape HitchQuill Code's Review panel draws (ReviewSnapshot). */
export type ReviewSnapshot = {
	key: string;
	sessionId: string;
	title: string;
	folder?: string;
	state: ReviewState;
	branch?: string;
	worktree?: string;
	repoRoot?: string;
	changes: {
		scope: ReviewScope;
		added: number;
		deleted: number;
		files: ChangedFile[];
	};
	unpushed?: number;
	uncommitted?: number;
	lastRunId?: string;
	mergeRequests?: Array<
		Pick<
			MergeRequestRef,
			"url" | "iid" | "label" | "host" | "project" | "state" | "title" | "ci"
		>
	>;
	jiraTickets?: JiraTicket[];
	model?: string;
	mode?: string;
	permission?: string;
	context?: {
		usedTokens: number;
		limitTokens?: number;
		historyTokens?: number;
		attachmentTokens?: number;
		compaction?: string;
	};
	workers?: ReviewWorker[];
	processes?: ReviewProcess[];
	files?: TouchedFile[];
	servers?: ReviewServer[];
	deliverables?: Deliverable[];
	plan?: { text: string };
};

/** One file's diff the pane carries, and the whole pane's budget. */
const DIFF_MAX = 40_000;
const DIFF_TOTAL = 240_000;
const WORKER_LINGER_MS = 10 * 60_000;
const EDIT_TOOLS = new Set([
	"writeFile",
	"applyPatch",
	"searchReplace",
	"editBatch",
]);
const EXCLUDE = [".", ":(exclude).hitchquill", ":(exclude).hitchquill/**"];
const JIRA_KEY = /^[A-Z][A-Z0-9]{1,9}-\d{1,6}$/;

// ---------------------------------------------------------------------------
// What the transcript says: pure, so it can be tested.

type Saved = Pick<
	Message,
	"role" | "content" | "toolCallId" | "toolRequest" | "runId" | "createdAt"
>;

function words(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string")
		: [];
}

function str(value: unknown): string | undefined {
	return typeof value === "string" && value ? value : undefined;
}

/** A tool result that changed nothing: it failed or was refused. */
function failed(result: string | undefined): boolean {
	return /^(?:Tool failed\b|User denied)/.test(result ?? "");
}

export type TranscriptReview = {
	/** Each turn's edits, oldest turn first. */
	runs: Array<{ runId: string; files: ChangedFile[] }>;
	files: TouchedFile[];
	processes: ReviewProcess[];
	servers: ReviewServer[];
	/** Files written, for Made for you, with when. */
	written: Array<{ path: string; action: "created" | "updated"; at: number }>;
	/** Pages published, for Made for you. */
	published: Array<{ url: string; path?: string; title?: string; at: number }>;
	/** Commands run, with when: the files they name and wrote count as made. */
	commands: Array<{ label: string; at: number }>;
	/** Files the replies link to or name (a canvas link, `deck.pptx`). */
	mentioned: Array<{ path: string; at: number }>;
};

/** Paths a reply points at: canvas and file links, and code spans that name a
 * file with an extension. */
export function pathsInReply(text: string): string[] {
	const found = new Set<string>();
	for (const match of text.matchAll(
		/\]\((?:(?:hitchquill|tandem):\/\/canvas\/)?([^\s)]+)\)/g,
	))
		if (!/^[a-z][a-z0-9+.-]*:/i.test(match[1]) || match[1].startsWith("file:"))
			found.add(match[1]);
	for (const match of text.matchAll(/`([^`\s]+\.[a-z0-9]{2,5})`/gi))
		found.add(match[1]);
	return [...found];
}

/** Reads the review out of a saved transcript: what each turn changed, the
 * files it read or wrote, its commands and the servers they started. `live`
 * names the runs still going (their commands without a result are running). */
export function reviewTranscript(
	messages: Saved[],
	live: ReadonlySet<string> = new Set(),
): TranscriptReview {
	const results = new Map<string, string>();
	for (const message of messages)
		if (message.role === "tool" && message.toolCallId)
			results.set(message.toolCallId, message.content ?? "");
	const runs = new Map<string, Map<string, ChangedFile>>();
	const touched = new Map<string, TouchedFile["reason"]>();
	const processes = new Map<string, ReviewProcess>();
	const servers = new Map<string, ReviewServer>();
	const written: TranscriptReview["written"] = [];
	const published: TranscriptReview["published"] = [];
	const commands: TranscriptReview["commands"] = [];
	const mentioned: TranscriptReview["mentioned"] = [];
	const touch = (path: unknown, reason: TouchedFile["reason"]) => {
		const value = str(path);
		if (!value) return;
		if (reason !== "read" && chatUi.isAgentScratchPath(value)) return;
		const previous = touched.get(value);
		if (previous && (previous !== "read" || reason === "read")) return;
		touched.delete(value);
		touched.set(value, reason);
	};
	for (const message of messages) {
		const request = message.toolRequest;
		if (!request) {
			if (message.role === "assistant" && typeof message.content === "string")
				for (const path of pathsInReply(message.content))
					mentioned.push({
						path,
						at: Date.parse(message.createdAt ?? "") || 0,
					});
			continue;
		}
		const args = (request.arguments ?? {}) as Record<string, unknown>;
		const result = results.get(request.id);
		const at = Date.parse(message.createdAt ?? "") || 0;
		switch (request.tool) {
			case "readFile":
				touch(args.path, "read");
				break;
			case "writeFile":
			case "writeDocument":
				touch(args.path, "created");
				break;
			case "fileOps":
				if (args.action === "move") touch(args.to, "created");
				break;
			case "applyPatch":
			case "searchReplace":
				touch(args.path, "edited");
				break;
			case "editBatch":
				for (const edit of Array.isArray(args.edits) ? args.edits : [])
					touch((edit as { path?: unknown })?.path, "edited");
				break;
			case "run": {
				const label = [str(args.command) ?? "", ...words(args.args)]
					.join(" ")
					.trim();
				if (!label) break;
				if (!failed(result)) commands.push({ label, at });
				const running =
					result === undefined &&
					Boolean(message.runId && live.has(message.runId));
				processes.delete(request.id);
				processes.set(request.id, {
					id: request.id,
					label,
					status: running ? "running" : failed(result) ? "failed" : "done",
				});
				const url =
					result && chatUi.commandMayStartServer(label)
						? (chatUi.localServerUrl(result) as string | undefined)
						: undefined;
				if (url) {
					const key = String(chatUi.localServerKey(url));
					servers.delete(key);
					servers.set(key, { url, command: label });
				}
				break;
			}
			case "publishArtifact": {
				const url = /https?:\/\/[^\s"'<>)\]]+/.exec(result ?? "")?.[0];
				if (url && !failed(result))
					published.push({
						url,
						path: str(args.path),
						title: str(args.title),
						at,
					});
				break;
			}
		}
		const path = str(args.path);
		if (path && !failed(result)) {
			if (request.tool === "writeFile" || request.tool === "writeDocument")
				written.push({ path, action: "created", at });
			else if (
				request.tool === "applyPatch" ||
				request.tool === "searchReplace"
			)
				written.push({ path, action: "updated", at });
		}
		if (!EDIT_TOOLS.has(request.tool) || !message.runId || failed(result))
			continue;
		const files = runs.get(message.runId) ?? new Map<string, ChangedFile>();
		runs.set(message.runId, files);
		for (const file of chatUi.editFilesFromToolRequest(request) as Array<{
			path: string;
			added: number;
			deleted: number;
			unified?: string;
			created?: boolean;
		}>) {
			if (!file.path || chatUi.isAgentScratchPath(file.path)) continue;
			const current = files.get(file.path);
			if (current) {
				current.added += file.added;
				current.deleted += file.deleted;
				if (file.unified)
					current.unified = [current.unified, file.unified]
						.filter(Boolean)
						.join("\n");
			} else
				files.set(file.path, {
					path: file.path,
					added: file.added,
					deleted: file.deleted,
					...(file.created ? { status: "A" as const } : {}),
					...(file.unified ? { unified: file.unified } : {}),
				});
		}
	}
	return {
		runs: [...runs]
			.filter(([, files]) => files.size)
			.map(([runId, files]) => ({ runId, files: [...files.values()] })),
		files: [...touched].map(([path, reason]) => ({ path, reason })),
		processes: [...processes.values()].reverse().slice(0, 50),
		servers: [...servers.values()].reverse().slice(0, 8),
		written,
		published,
		commands: commands.slice(-300),
		mentioned: mentioned.slice(-300),
	};
}

/** One scope's files: the latest turn's, or every turn's added up. */
export function scopeFiles(
	runs: TranscriptReview["runs"],
	scope: Exclude<ReviewScope, "working tree">,
): ChangedFile[] {
	const chosen = scope === "last turn" ? runs.slice(-1) : runs;
	const byPath = new Map<string, ChangedFile>();
	for (const run of chosen)
		for (const file of run.files) {
			const current = byPath.get(file.path);
			if (current) {
				current.added += file.added;
				current.deleted += file.deleted;
				if (file.unified)
					current.unified = [current.unified, file.unified]
						.filter(Boolean)
						.join("\n");
			} else byPath.set(file.path, { ...file });
		}
	return [...byPath.values()];
}

/** Keeps the diffs the pane carries under its budget. */
export function capDiffs(files: ChangedFile[]): ChangedFile[] {
	let budget = DIFF_TOTAL;
	return files.map((file) => {
		const { unified, ...rest } = file;
		if (!unified || unified.length > Math.min(DIFF_MAX, budget)) return rest;
		budget -= unified.length;
		return { ...rest, unified };
	});
}

/** A path as the pane shows it: inside the repository, relative to it. */
export function displayPath(path: string, root: string | undefined): string {
	if (!root || !isAbsolute(path)) return path;
	const inside = relative(root, path);
	return inside && !inside.startsWith("..") && !isAbsolute(inside)
		? inside.split(sep).join("/")
		: path;
}

/** The chat's state, from its newest run. */
export function stateOf(runs: Pick<Session["runs"][number], "status">[]) {
	const status = runs.at(-1)?.status;
	const state: ReviewState =
		status === "running" || status === "queued"
			? "running"
			: status === "waiting_approval" || status === "waiting_input"
				? "waiting"
				: status === "failed"
					? "failed"
					: status === "completed"
						? "done"
						: "idle";
	return state;
}

/** git `-z` numstat ("a\td\tpath\0", a rename "a\td\t\0old\0new\0") as files. */
export function parseNumstatZ(output: string): ChangedFile[] {
	const files: ChangedFile[] = [];
	const fields = output.split("\0");
	for (let index = 0; index < fields.length; index++) {
		const field = fields[index] ?? "";
		if (!field.trim()) continue;
		const [additions, deletions, inline] = field.split("\t", 3);
		let path = inline;
		if (path === "") {
			index += 2;
			path = fields[index];
		}
		if (!path) continue;
		files.push({
			path,
			added: /^\d+$/.test(additions ?? "") ? Number(additions) : 0,
			deleted: /^\d+$/.test(deletions ?? "") ? Number(deletions) : 0,
		});
	}
	return files;
}

/** git `-z` name-status as path → M/A/D/R. */
export function parseNameStatusZ(
	output: string,
): Map<string, ChangedFile["status"]> {
	const statuses = new Map<string, ChangedFile["status"]>();
	const codes = output.split("\0");
	for (let index = 0; index < codes.length; index++) {
		const code = codes[index]?.[0];
		if (!code) continue;
		const renamed = code === "R" || code === "C";
		const path = codes[index + (renamed ? 2 : 1)];
		index += renamed ? 2 : 1;
		if (path)
			statuses.set(
				path,
				code === "A" ? "A" : code === "D" ? "D" : renamed ? "R" : "M",
			);
	}
	return statuses;
}

/** A sub-agent run as a row of the Background box; a finished one only for
 * a while after it ended. */
export function agentWorker(
	run: Record<string, unknown>,
	now = Date.now(),
): ReviewWorker | undefined {
	const status = String(run.status ?? "");
	const live = ["running", "queued", "waiting-approval"].includes(status);
	const created = Date.parse(String(run.createdAt ?? ""));
	const ended = Date.parse(String(run.updatedAt ?? run.createdAt ?? ""));
	if (!live && Number.isFinite(ended) && ended < now - WORKER_LINGER_MS)
		return undefined;
	const minutes = Number.isFinite(created)
		? Math.max(1, Math.round((now - created) / 60_000))
		: undefined;
	const objective = String(run.objective ?? "");
	const title = (
		String(run.title ?? "").trim() || objective.trim().split("\n")[0]
	).slice(0, 90);
	return {
		id: String(run.id),
		kind: "agent",
		title: title || "Sub-agent",
		meta: [str(run.model), minutes ? `${minutes}m` : undefined]
			.filter(Boolean)
			.join(" · "),
		status: live
			? status === "waiting-approval"
				? "waiting"
				: "running"
			: status === "completed"
				? "done"
				: status === "cancelled"
					? "cancelled"
					: "failed",
		steps: [run.error ?? run.result ?? objective]
			.filter(Boolean)
			.map((value) => String(value).slice(0, 240)),
	};
}

/** Whether a link is to a server on this computer. */
export function isLocalServerUrl(url: string): boolean {
	try {
		const parsed = new URL(url);
		return (
			(parsed.protocol === "http:" || parsed.protocol === "https:") &&
			/^(localhost|127\.0\.0\.1|\[::1\])$/i.test(parsed.hostname)
		);
	} catch {
		return false;
	}
}

// ---------------------------------------------------------------------------
// What is kept between requests.

/** Per chat: what the person took off the lists, and the merge requests and
 * tickets found, so they stay when older messages leave the saved tail. */
type Kept = {
	mrs?: string[];
	tickets?: JiraRef[];
	dismissedMrs?: string[];
	dismissedWorkers?: string[];
	removedServers?: string[];
	trashed?: string[];
};
const KEPT = "review.chats";

function keptOf(context: HostContext, sessionId: string): Kept {
	return context.settings.get<Record<string, Kept>>(KEPT)?.[sessionId] ?? {};
}

async function keep(
	context: HostContext,
	sessionId: string,
	change: (kept: Kept) => Kept,
): Promise<void> {
	const all = { ...(context.settings.get<Record<string, Kept>>(KEPT) ?? {}) };
	all[sessionId] = change(all[sessionId] ?? {});
	// The newest 300 chats are enough.
	const keys = Object.keys(all);
	for (const key of keys.slice(0, Math.max(0, keys.length - 300)))
		delete all[key];
	await context.settings.set(KEPT, all);
}

const mergeRequests = new Map<string, MergeRequestRef>();
const tickets = new Map<string, JiraTicket>();
const reading = new Set<string>();
const endedProcesses = new Map<string, ReviewWorker & { endedAt?: number }>();
const serverUp = new Map<string, { at: number; up: boolean }>();
const jiraSessions = new Map<string, Promise<JiraSession>>();

type Chat = { folder?: string; sessionId: string };

function readAfter(ref: MergeRequestRef): number {
	return ref.ci?.status === "running" ? 15_000 : 60_000;
}

/** Reads the merge requests that are due, and tells the page when one changed. */
function refreshMergeRequests(
	context: HostContext,
	chat: Chat,
	urls: string[],
): void {
	for (const url of urls) {
		const ref = mergeRequests.get(url);
		if (!ref || reading.has(url)) continue;
		const due =
			ref.state === undefined
				? Date.now() - (ref.checkedAt ?? 0) > 60_000
				: (ref.state === "open" || ref.state === "draft") &&
					Date.now() - (ref.checkedAt ?? 0) > readAfter(ref);
		if (!due) continue;
		reading.add(url);
		void fetchMergeRequestState(ref)
			.then((read) => {
				const before = JSON.stringify([ref.state, ref.title, ref.ci]);
				if (read?.state) ref.state = read.state;
				if (read?.title) ref.title = read.title;
				if (read?.ci) ref.ci = read.ci;
				if (JSON.stringify([ref.state, ref.title, ref.ci]) !== before)
					context.send("review", chat);
			})
			.catch(() => undefined)
			.finally(() => {
				ref.checkedAt = Date.now();
				reading.delete(url);
			});
	}
}

/** Reads the tickets that are new or not done (a failed read a minute later). */
function refreshTickets(
	context: HostContext,
	client: HitchQuillClient,
	chat: Chat,
	keys: string[],
): void {
	for (const key of keys) {
		const ticket = tickets.get(key);
		const tag = `jira:${key}`;
		if (!ticket || reading.has(tag)) continue;
		const age = Date.now() - (ticket.checkedAt ?? 0);
		const due = !ticket.read
			? age > (ticket.error ? 60_000 : 0)
			: ticket.statusCategory !== "done" && age > 120_000;
		if (!due) continue;
		reading.add(tag);
		void fetchJiraTicket(client, key, ticket.url)
			.then((read) => {
				const shown = () => {
					const { checkedAt: _at, ...rest } = ticket;
					return JSON.stringify(rest);
				};
				const before = shown();
				Object.assign(ticket, read, { read: !read.error });
				if (!read.error) delete ticket.error;
				if (shown() !== before) context.send("review", chat);
			})
			.catch(() => undefined)
			.finally(() => {
				ticket.checkedAt = Date.now();
				reading.delete(tag);
			});
	}
}

function probe(url: string): Promise<boolean> {
	const parsed = new URL(url);
	const port = Number(parsed.port) || (parsed.protocol === "https:" ? 443 : 80);
	const host = parsed.hostname.replace(/^\[|\]$/g, "");
	const hosts = host === "localhost" ? ["127.0.0.1", "::1"] : [host];
	return Promise.all(
		hosts.map(
			(name) =>
				new Promise<boolean>((done) => {
					const socket = connect({ host: name, port });
					const end = (up: boolean) => {
						socket.destroy();
						done(up);
					};
					socket.setTimeout(800, () => end(false));
					socket.once("connect", () => end(true));
					socket.once("error", () => end(false));
				}),
		),
	).then((answers) => answers.some(Boolean));
}

/** Whether something listens at each server now (asked at most every 5 s). */
async function serversWithState(
	servers: ReviewServer[],
): Promise<ReviewServer[]> {
	return Promise.all(
		servers.map(async (server) => {
			if (!isLocalServerUrl(server.url)) return server;
			const known = serverUp.get(server.url);
			if (known && Date.now() - known.at < 5_000)
				return { ...server, running: known.up };
			const up = await probe(server.url).catch(() => false);
			serverUp.set(server.url, { at: Date.now(), up });
			return { ...server, running: up };
		}),
	);
}

// ---------------------------------------------------------------------------
// Git.

async function git(root: string, args: string[]): Promise<string> {
	return (
		await gitReadOnly(args, {
			cwd: root,
			timeout: 15_000,
			maxBuffer: 8 * 1024 * 1024,
		})
	).stdout;
}

async function repoRootOf(folder: string): Promise<string | undefined> {
	try {
		return (
			(await git(folder, ["rev-parse", "--show-toplevel"])).trim() || undefined
		);
	} catch {
		return undefined;
	}
}

/** Everything uncommitted in the repository, untracked files as added. */
async function workingTree(root: string): Promise<{
	files: ChangedFile[];
	added: number;
	deleted: number;
}> {
	const [tracked, untracked, names] = await Promise.all([
		git(root, [
			"diff-index",
			"--numstat",
			"-M",
			"HEAD",
			"-z",
			"--",
			...EXCLUDE,
		]),
		git(root, [
			"ls-files",
			"--others",
			"--exclude-standard",
			"-z",
			"--",
			...EXCLUDE,
		]),
		git(root, [
			"diff-index",
			"--name-status",
			"-M",
			"-z",
			"HEAD",
			"--",
			...EXCLUDE,
		]).catch(() => ""),
	]);
	const files = parseNumstatZ(tracked);
	const statuses = parseNameStatusZ(names);
	for (const file of files) file.status = statuses.get(file.path) ?? "M";
	const added = files.reduce((sum, file) => sum + file.added, 0);
	const deleted = files.reduce((sum, file) => sum + file.deleted, 0);
	for (const path of untracked.split("\0").filter(Boolean))
		files.push({ path, added: 0, deleted: 0, status: "A" });
	return { files, added, deleted };
}

/** What this branch changed against the default branch: shown when the chat
 * recorded no edits of its own. Empty on the default branch. */
async function branchFiles(root: string): Promise<ChangedFile[]> {
	try {
		const base = (
			await git(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
		).trim();
		const branch = (
			await git(root, ["rev-parse", "--abbrev-ref", "HEAD"])
		).trim();
		if (!base || !branch || branch === "HEAD" || `origin/${branch}` === base)
			return [];
		const mergeBase = (await git(root, ["merge-base", base, "HEAD"])).trim();
		if (!mergeBase) return [];
		const range = [mergeBase, "HEAD", "--", ...EXCLUDE];
		const [numstat, names] = await Promise.all([
			git(root, ["diff-tree", "-r", "--numstat", "-M", "-z", ...range]),
			git(root, ["diff-tree", "-r", "--name-status", "-M", "-z", ...range]),
		]);
		const statuses = parseNameStatusZ(names);
		return parseNumstatZ(numstat)
			.filter((file) => !chatUi.isAgentScratchPath(file.path))
			.map((file) => ({ ...file, status: statuses.get(file.path) ?? "M" }));
	} catch {
		return [];
	}
}

async function unpushedCount(root: string): Promise<number> {
	try {
		return Number(
			(await git(root, ["rev-list", "--count", "@{upstream}..HEAD"])).trim(),
		);
	} catch {
		return 0;
	}
}

// ---------------------------------------------------------------------------
// Building the snapshot.

function chatOf(input: Record<string, unknown>): Chat {
	return {
		folder: optionalText(input.folder, "folder", 4096),
		sessionId: id(input.sessionId, "sessionId"),
	};
}

type Loaded = {
	client: HitchQuillClient;
	session: Session;
	root?: string;
	transcript: TranscriptReview;
};

async function load(context: HostContext, chat: Chat): Promise<Loaded> {
	const client = await context.client(chat.folder);
	const session = await client.getSession(chat.sessionId);
	if (!session) throw new RequestError("That chat is gone");
	const home = (await context.folders()).find((folder) => folder.home)?.path;
	const where = session.workLocation?.path ?? chat.folder ?? home ?? homedir();
	const root = existsSync(where) ? await repoRootOf(where) : undefined;
	const live = new Set(
		session.runs
			.filter((run) =>
				["queued", "running", "waiting_approval", "waiting_input"].includes(
					run.status,
				),
			)
			.map((run) => run.id),
	);
	return {
		client,
		session,
		root,
		transcript: reviewTranscript(session.messages, live),
	};
}

/** A path the page sent, resolved, if this chat's review lists it. */
async function allowedPath(
	loaded: Loaded,
	path: string,
): Promise<string | undefined> {
	const root = loaded.root;
	const absolute = (value: string) =>
		isAbsolute(value)
			? resolve(value)
			: root
				? resolve(root, value)
				: undefined;
	const wanted = absolute(path);
	if (!wanted) return undefined;
	const listed = new Set<string>();
	for (const file of loaded.transcript.files) listed.add(file.path);
	for (const run of loaded.transcript.runs)
		for (const file of run.files) listed.add(file.path);
	for (const item of loaded.transcript.written) listed.add(item.path);
	if (root) {
		const tree = await workingTree(root).catch(() => undefined);
		for (const file of tree?.files ?? []) listed.add(file.path);
		for (const file of await branchFiles(root)) listed.add(file.path);
	}
	for (const value of listed) if (absolute(value) === wanted) return wanted;
	return undefined;
}

function deliverablesOf(
	transcript: TranscriptReview,
	root: string | undefined,
	trashed: Set<string>,
): Deliverable[] {
	const list = new DeliverableList();
	const absolute = (path: string) =>
		isAbsolute(path) ? path : root ? resolve(root, path) : path;
	for (const item of transcript.written) {
		const path = absolute(item.path);
		if (!kindOfPath(path) || trashed.has(path)) continue;
		list.addFile(path, item.action, item.at || Date.now());
	}
	// What commands made: files a command names that exist and changed after
	// it ran, and files the replies point at ("Both files are rebuilt in
	// canvases/…"), which a script wrote with no file-write step to show.
	const home = homedir();
	for (const command of transcript.commands)
		for (const file of filesWrittenSince(
			deliverablePathsInCommand(command.label, root, home),
			command.at - 2000,
		)) {
			if (trashed.has(file.path) || isNotMadeForPerson(file.path, file.action))
				continue;
			list.addFile(file.path, file.action, file.at);
		}
	for (const item of transcript.mentioned) {
		const value = item.path.replace(/^file:\/\//, "");
		const path = value.startsWith("~/")
			? resolve(home, value.slice(2))
			: absolute(value);
		if (!isAbsolute(path) || !kindOfPath(path) || trashed.has(path)) continue;
		if (isNotMadeForPerson(path, "created")) continue;
		try {
			const info = statSync(path);
			if (info.isFile()) list.addFile(path, "created", info.mtimeMs);
		} catch {
			// Named but not there: an example, or since removed.
		}
	}
	for (const page of transcript.published) {
		if (trashed.has(page.url)) continue;
		// A file moved to the Trash whose page was kept stays as the page.
		const path = page.path ? absolute(page.path) : undefined;
		list.addPage(
			page.url,
			page.title ?? "",
			"created",
			path && !trashed.has(path) ? path : undefined,
			page.at || Date.now(),
		);
	}
	return list
		.list()
		.filter((item) => !item.path || existsSync(item.path) || item.url)
		.map((item) => {
			const link = item.shared ?? item.url;
			if (!item.path || !existsSync(item.path) || !link) return item;
			// A file changed after it was published offers "Publish update".
			const modified = statSync(item.path).mtimeMs;
			return item.sharedAt && modified > item.sharedAt + 1500
				? { ...item, changed: true, at: Math.max(item.at, modified) }
				: { ...item, changed: false };
		})
		.reverse();
}

async function workersOf(
	client: HitchQuillClient,
	sessionId: string,
	processes: ReviewProcess[],
	dismissed: Set<string>,
): Promise<ReviewWorker[]> {
	const [runs, background] = await Promise.all([
		client.listSubagents({ compact: true }).catch(() => []),
		client.listChatProcesses({ sessionId }).catch(() => []),
	]);
	const workers: ReviewWorker[] = [];
	for (const run of runs
		.filter((item) => item.sessionId === sessionId)
		.sort((a, b) =>
			String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")),
		)
		.slice(0, 20)) {
		if (dismissed.has(String(run.id))) continue;
		const row = agentWorker(run);
		if (row) workers.push(row);
	}
	const running = new Set<string>();
	for (const process of background) {
		if (!process.background) continue;
		running.add(process.processId);
		if (dismissed.has(process.processId)) continue;
		const label =
			process.command ||
			processes.find((item) => item.id === process.requestId)?.label ||
			"Process";
		const row: ReviewWorker = {
			id: process.processId,
			kind: "process",
			title: label.slice(0, 200),
			...(process.description ? { meta: process.description } : {}),
			status: "running",
			requestId: process.requestId,
		};
		endedProcesses.set(`${sessionId}:${process.processId}`, {
			...row,
			status: "done",
		});
		workers.push(row);
	}
	// One that was running and is gone has ended: kept, marked done, a while.
	for (const [key, row] of endedProcesses) {
		if (!key.startsWith(`${sessionId}:`) || running.has(row.id)) continue;
		row.endedAt ??= Date.now();
		if (Date.now() - row.endedAt > WORKER_LINGER_MS) endedProcesses.delete(key);
		else if (!dismissed.has(row.id)) {
			const { endedAt: _at, ...shown } = row;
			workers.push(shown);
		}
	}
	return workers;
}

async function snapshot(
	context: HostContext,
	chat: Chat,
	scope: ReviewScope,
): Promise<ReviewSnapshot> {
	const loaded = await load(context, chat);
	const { client, session, root, transcript } = loaded;
	const kept = keptOf(context, chat.sessionId);
	const folders = await context.folders();
	const here = chat.folder ?? folders.find((folder) => folder.home)?.path;
	const folderName = folders.find((folder) => folder.path === here)?.name;

	// Merge requests and tickets: found now, or found before and kept.
	const dismissedMrs = new Set(kept.dismissedMrs ?? []);
	const foundMrs = [
		...new Set(
			[...(kept.mrs ?? []), ...createdMergeRequests(session.messages)]
				.map((url) => parseMergeRequestUrl(url)?.url)
				.filter((url): url is string => Boolean(url)),
		),
	];
	const foundTickets = new Map<string, JiraRef>();
	for (const ref of [
		...(kept.tickets ?? []),
		...jiraTicketsInTranscript(session.messages),
	])
		if (!foundTickets.has(ref.key) || ref.url) foundTickets.set(ref.key, ref);
	if (
		foundMrs.length !== (kept.mrs ?? []).length ||
		foundTickets.size !== (kept.tickets ?? []).length
	)
		await keep(context, chat.sessionId, (value) => ({
			...value,
			mrs: foundMrs.slice(-100),
			tickets: [...foundTickets.values()].slice(-50),
		}));
	const mrUrls = foundMrs.filter((url) => !dismissedMrs.has(url));
	for (const url of mrUrls)
		if (!mergeRequests.has(url)) {
			const parsed = parseMergeRequestUrl(url);
			if (parsed) mergeRequests.set(url, parsed);
		}
	for (const ref of foundTickets.values()) {
		const known = tickets.get(ref.key);
		if (!known) tickets.set(ref.key, { key: ref.key, url: ref.url });
		else if (ref.url && !known.url) known.url = ref.url;
	}
	refreshMergeRequests(context, chat, mrUrls);
	refreshTickets(context, client, chat, [...foundTickets.keys()]);

	// The changes in the scope asked for.
	const tree = root
		? await workingTree(root).catch(() => undefined)
		: undefined;
	let files: ChangedFile[];
	if (scope === "working tree") files = tree?.files ?? [];
	else {
		files = scopeFiles(transcript.runs, scope).map((file) => ({
			...file,
			path: displayPath(file.path, root),
		}));
		// No edits of its own (work done through commands): what the branch holds.
		if (!files.length && root) files = await branchFiles(root);
		const status = new Map(
			(tree?.files ?? []).map((file) => [file.path, file.status]),
		);
		files = files.map((file) => ({
			...file,
			status: file.status ?? status.get(file.path),
		}));
	}
	const totals =
		scope === "working tree" && tree
			? { added: tree.added, deleted: tree.deleted }
			: files.reduce(
					(sum, file) => ({
						added: sum.added + file.added,
						deleted: sum.deleted + file.deleted,
					}),
					{ added: 0, deleted: 0 },
				);
	const shown = new Set(files.map((file) => file.path));
	const uncommitted = tree
		? scope === "working tree"
			? tree.files.length
			: tree.files.filter((file) => shown.has(file.path)).length
		: undefined;

	const [unpushed, branch, workers, usage, pending, servers] =
		await Promise.all([
			root ? unpushedCount(root) : 0,
			session.workLocation?.branch ??
				(root
					? git(root, ["rev-parse", "--abbrev-ref", "HEAD"])
							.then((value) => value.trim() || undefined)
							.catch(() => undefined)
					: undefined),
			workersOf(
				client,
				chat.sessionId,
				transcript.processes,
				new Set(kept.dismissedWorkers ?? []),
			),
			client
				.getContextUsage({ sessionId: chat.sessionId })
				.catch(() => undefined),
			client.pendingInputs(chat.sessionId).catch(() => ({ items: [] })),
			serversWithState(
				transcript.servers.filter(
					(server) => !(kept.removedServers ?? []).includes(server.url),
				),
			),
		]);
	const plan = pending.items
		.map((item) => item.event)
		.filter((event) => event.type === "plan_proposal")
		.map((event) => (typeof event.plan === "string" ? event.plan : ""))
		.filter(Boolean)
		.at(-1);
	const permission = session.contextMetadata?.permissionMode;
	return {
		key: chat.sessionId,
		sessionId: chat.sessionId,
		title: session.title || "New chat",
		folder: folderName,
		state: plan ? "waiting" : stateOf(session.runs),
		branch: branch && branch !== "HEAD" ? branch : undefined,
		worktree: session.workLocation?.path,
		repoRoot: root,
		changes: { scope, ...totals, files: capDiffs(files) },
		unpushed: unpushed || undefined,
		uncommitted,
		lastRunId: transcript.runs.at(-1)?.runId ?? session.runs.at(-1)?.id,
		mergeRequests: mrUrls.length
			? mrUrls.flatMap((url) => {
					const ref = mergeRequests.get(url);
					return ref
						? [
								{
									url: ref.url,
									iid: ref.iid,
									label: ref.label,
									host: ref.host,
									project: ref.project,
									state: ref.state,
									title: ref.title,
									ci: ref.ci,
								},
							]
						: [];
				})
			: undefined,
		jiraTickets: foundTickets.size
			? [...foundTickets.keys()].flatMap((key) => {
					const ticket = tickets.get(key);
					if (!ticket) return [];
					const { checkedAt: _at, ...shown } = ticket;
					return [shown];
				})
			: undefined,
		model: session.activeModel,
		mode: session.activeMode,
		permission: typeof permission === "string" ? permission : undefined,
		context: usage
			? {
					usedTokens: usage.estimatedInputTokens,
					limitTokens:
						usage.effective?.maxInputTokens ?? usage.availableInputTokens,
					historyTokens: usage.historyTokens,
					attachmentTokens: usage.attachmentTokens,
					compaction: usage.effective?.strategy,
				}
			: undefined,
		workers: workers.length ? workers : undefined,
		processes: transcript.processes,
		// A file the chat made and then removed is not something to open.
		files: transcript.files
			.filter((file) => {
				const path = isAbsolute(file.path)
					? file.path
					: root
						? resolve(root, file.path)
						: undefined;
				return !path || existsSync(path);
			})
			.map((file) => ({ ...file, path: displayPath(file.path, root) })),
		servers,
		deliverables: deliverablesOf(transcript, root, new Set(kept.trashed ?? [])),
		plan: plan ? { text: plan } : undefined,
	};
}

// ---------------------------------------------------------------------------
// The desktop: opening files and pages, the Trash.

async function desktop(): Promise<typeof import("electron").shell> {
	return (await import("electron")).shell;
}

/** The working-tree diff of one file: against HEAD, or all added when new. */
async function fileDiff(root: string, path: string): Promise<string> {
	const tracked = await git(root, ["ls-files", "--error-unmatch", "--", path])
		.then(() => true)
		.catch(() => false);
	if (tracked)
		return (await git(root, ["diff-index", "-p", "-M", "HEAD", "--", path]))
			.split("\n")
			.filter((line) => !/^(diff --git|index |similarity |rename )/.test(line))
			.join("\n")
			.slice(0, DIFF_MAX * 4);
	const body = await readFile(resolve(root, path), "utf8").catch(() => "");
	const lines = body.replace(/\n$/, "").split("\n");
	return [
		"--- /dev/null",
		`+++ b/${path}`,
		`@@ -0,0 +1,${lines.length} @@`,
		...lines.map((line) => `+${line}`),
	]
		.join("\n")
		.slice(0, DIFF_MAX * 4);
}

function jiraSession(
	client: HitchQuillClient,
	folder: string | undefined,
	url?: string,
): Promise<JiraSession> {
	const key = `${folder ?? ""}|${url ? new URL(url).host : ""}`;
	let session = jiraSessions.get(key);
	if (!session) {
		session = JiraSession.open(client, url).catch((error: unknown) => {
			// A failed connection must not stick: the next try starts over.
			jiraSessions.delete(key);
			throw error;
		});
		jiraSessions.set(key, session);
	}
	return session;
}

function httpsUrl(value: unknown, name: string): string | undefined {
	if (value === undefined || value === null) return undefined;
	const url = text(value, name, { max: 2000 });
	if (!/^https:\/\/[^\s]+$/.test(url))
		throw new RequestError(`${name} is not valid`);
	return url;
}

function jiraKey(value: unknown): string {
	const key = text(value, "key", { max: 20 });
	if (!JIRA_KEY.test(key)) throw new RequestError("key is not a ticket");
	return key;
}

function projectKeyOf(value: unknown): string | undefined {
	const key = optionalText(value, "projectKey", 20);
	if (key && !/^[A-Z][A-Z0-9]{1,9}$/.test(key))
		throw new RequestError("projectKey is not valid");
	return key || undefined;
}

function problem(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).slice(0, 400);
}

// ---------------------------------------------------------------------------
// The requests.

export const reviewHandlers: Handlers = {
	/** Everything the pane shows for one chat. */
	"review.snapshot": handler(
		(input) => ({
			...chatOf(input),
			scope: optionalOneOf(input.scope, "scope", SCOPES) ?? "last turn",
		}),
		({ scope, ...chat }, context) => snapshot(context, chat, scope),
	),

	/** One changed file's diff from Git (the pane shows it under the file). */
	"review.diff": handler(
		(input) => ({
			...chatOf(input),
			path: text(input.path, "path", { max: 4096 }),
		}),
		async ({ path, ...chat }, context) => {
			const loaded = await load(context, chat);
			const target = await allowedPath(loaded, path);
			if (!target || !loaded.root)
				throw new RequestError("That file is not in this chat's changes");
			const inside = relative(loaded.root, target);
			if (inside.startsWith("..") || isAbsolute(inside))
				throw new RequestError("That file is outside the repository");
			return {
				unified: await fileDiff(loaded.root, inside.split(sep).join("/")),
			};
		},
	),

	/** A file or canvas a reply links to: a path relative to the chat's own
	 * folder (its worktree when it has one), under the home folder or absolute.
	 * Things made for the person (pages, documents, images) open in their app;
	 * anything else is shown in Finder rather than run. */
	"review.openLinked": handler(
		(input) => ({
			...chatOf(input),
			path: text(input.path, "path", { max: 4096 }),
		}),
		async ({ path, ...chat }, context) => {
			const { root } = await load(context, chat);
			const bare = path.replace(/^file:\/\//, "");
			const clean = (() => {
				try {
					return decodeURI(bare);
				} catch {
					return bare;
				}
			})();
			const candidates = clean.startsWith("~/")
				? [resolve(homedir(), clean.slice(2))]
				: isAbsolute(clean)
					? [clean]
					: [root, chat.folder]
							.filter((base): base is string => Boolean(base))
							.map((base) => resolve(base, clean));
			const target = candidates.find((candidate) => existsSync(candidate));
			if (!target) throw new RequestError(`${clean} isn't on this computer`);
			const shell = await desktop();
			if (statSync(target).isDirectory() || !kindOfPath(target))
				shell.showItemInFolder(target);
			else {
				const failure = await shell.openPath(target);
				if (failure) throw new RequestError(failure);
			}
			return { ok: true };
		},
	),

	/** Opens a file the chat touched in its own app, or shows it in Finder. */
	"review.openFile": handler(
		(input) => ({
			...chatOf(input),
			path: text(input.path, "path", { max: 4096 }),
			reveal: flag(input.reveal, "reveal"),
		}),
		async ({ path, reveal, ...chat }, context) => {
			const target = await allowedPath(await load(context, chat), path);
			if (!target || !existsSync(target))
				throw new RequestError("That file is not in this chat's review");
			const shell = await desktop();
			if (reveal) shell.showItemInFolder(target);
			else {
				const failure = await shell.openPath(target);
				if (failure) throw new RequestError(failure);
			}
			return { ok: true };
		},
	),

	/** A command's full output: the running process's, or the saved result. */
	"review.processOutput": handler(
		(input) => ({ ...chatOf(input), id: id(input.id, "id") }),
		async ({ id: requestId, ...chat }, context) => {
			const { client, session, transcript } = await load(context, chat);
			const process = transcript.processes.find(
				(item) => item.id === requestId,
			);
			const result = session.messages.find(
				(message) =>
					message.role === "tool" && message.toolCallId === requestId,
			)?.content;
			const live = await client
				.listChatProcesses({ sessionId: chat.sessionId })
				.catch(() => []);
			const running = live.find(
				(item) => item.requestId === requestId || item.processId === requestId,
			);
			if (!process && !running) throw new RequestError("No such command");
			const output =
				running?.output.map((chunk) => chunk.data).join("") ?? result ?? "";
			return {
				label: process?.label ?? running?.command ?? "",
				status: running ? "running" : (process?.status ?? "done"),
				output: output.slice(-200_000),
			};
		},
	),

	/** A sub-agent or background process: stop it, take it off the list,
	 * message it, or read what it did. */
	"review.worker": handler(
		(input) => ({
			...chatOf(input),
			id: id(input.id, "id"),
			kind: oneOf(input.workerKind, "workerKind", [
				"agent",
				"process",
			] as const),
			op: oneOf(input.op, "op", [
				"stop",
				"dismiss",
				"message",
				"output",
			] as const),
			text: optionalText(input.text, "text", 4000),
		}),
		async ({ id: workerId, kind, op, text: message, ...chat }, context) => {
			const client = await context.client(chat.folder);
			const processes =
				kind === "process"
					? await client
							.listChatProcesses({ sessionId: chat.sessionId })
							.catch(() => [])
					: [];
			const mine =
				kind === "agent"
					? (await client.listSubagents({ compact: true })).some(
							(run) => run.id === workerId && run.sessionId === chat.sessionId,
						)
					: processes.some((process) => process.processId === workerId) ||
						endedProcesses.has(`${chat.sessionId}:${workerId}`);
			if (!mine) throw new RequestError("That is not this chat's");
			if (op === "dismiss") {
				endedProcesses.delete(`${chat.sessionId}:${workerId}`);
				await keep(context, chat.sessionId, (value) => ({
					...value,
					dismissedWorkers: [...(value.dismissedWorkers ?? []), workerId].slice(
						-200,
					),
				}));
				return { ok: true };
			}
			if (op === "stop") {
				if (kind === "agent") await client.cancelSubagent({ runId: workerId });
				else await client.cancelProcess({ processId: workerId });
				return { ok: true };
			}
			if (op === "message") {
				if (kind !== "agent" || !message?.trim())
					throw new RequestError("Only a sub-agent takes a message");
				return client.messageSubagent({
					runId: workerId,
					text: message.trim(),
				});
			}
			if (kind === "process") {
				const process = processes.find((item) => item.processId === workerId);
				return {
					title: process?.command ?? "Process",
					lines: (process?.output.map((chunk) => chunk.data).join("") ?? "")
						.slice(-100_000)
						.split("\n"),
				};
			}
			const events = await client.getSubagentEvents({
				runId: workerId,
				limit: 500,
			});
			const list = Array.isArray(events.events) ? events.events : [];
			return {
				title: "Sub-agent",
				lines: list
					.map((event) => {
						const entry = (event ?? {}) as Record<string, unknown>;
						return [entry.type, entry.text ?? entry.message ?? entry.summary]
							.filter((part) => typeof part === "string" && part)
							.join(": ");
					})
					.filter(Boolean)
					.slice(-400),
			};
		},
	),

	/** Every running sub-agent or process stopped, or the finished ones cleared. */
	"review.workers": handler(
		(input) => ({
			...chatOf(input),
			op: oneOf(input.op, "op", ["stopAll", "clearFinished"] as const),
			kind: optionalOneOf(input.workerKind, "workerKind", [
				"agent",
				"process",
			] as const),
		}),
		async ({ op, kind, ...chat }, context) => {
			const { client, transcript } = await load(context, chat);
			const kept = keptOf(context, chat.sessionId);
			const workers = (
				await workersOf(
					client,
					chat.sessionId,
					transcript.processes,
					new Set(kept.dismissedWorkers ?? []),
				)
			).filter((worker) => !kind || worker.kind === kind);
			const live = (worker: ReviewWorker) =>
				worker.status === "running" || worker.status === "waiting";
			if (op === "stopAll") {
				for (const worker of workers.filter(live))
					await (worker.kind === "agent"
						? client.cancelSubagent({ runId: worker.id })
						: client.cancelProcess({ processId: worker.id })
					).catch(() => undefined);
				return { ok: true };
			}
			const done = workers
				.filter((worker) => !live(worker))
				.map((worker) => worker.id);
			for (const workerId of done)
				endedProcesses.delete(`${chat.sessionId}:${workerId}`);
			await keep(context, chat.sessionId, (value) => ({
				...value,
				dismissedWorkers: [...(value.dismissedWorkers ?? []), ...done].slice(
					-200,
				),
			}));
			return { ok: true };
		},
	),

	/** Takes a merge request off the list (the merge request is untouched). */
	"review.removeMergeRequest": handler(
		(input) => ({ ...chatOf(input), url: httpsUrl(input.url, "url") ?? "" }),
		async ({ url, sessionId }, context) => {
			const key = parseMergeRequestUrl(url)?.url;
			if (!key) throw new RequestError("url is not a merge request");
			await keep(context, sessionId, (value) => ({
				...value,
				dismissedMrs: [...new Set([...(value.dismissedMrs ?? []), key])].slice(
					-200,
				),
			}));
			return { ok: true };
		},
	),

	/** Retry a failed job, or play a manual one, of a merge request this chat
	 * lists. `project` is a project path or a downstream project's id. */
	"review.ciJob": handler(
		(input) => {
			const host = text(input.host, "host", { max: 255 });
			const project = text(input.project, "project", { max: 400 });
			if (!/^[A-Za-z0-9.-]+(?::\d+)?$/.test(host))
				throw new RequestError("host is not valid");
			if (!/^(?:\d+|[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)$/.test(project))
				throw new RequestError("project is not valid");
			return {
				...chatOf(input),
				host,
				project,
				jobId: count(input.jobId, "jobId", 1),
				op: oneOf(input.op, "op", ["retry", "play"] as const),
			};
		},
		async ({ host, project, jobId, op, sessionId }, context) => {
			const kept = keptOf(context, sessionId);
			const known = (kept.mrs ?? []).some(
				(url) => parseMergeRequestUrl(url)?.host === host,
			);
			if (!known) throw new RequestError("That pipeline is not this chat's");
			await runPipelineJob(host, project, jobId, op);
			// Read every merge request again soon: the pipeline has moved.
			for (const url of kept.mrs ?? []) {
				const ref = mergeRequests.get(url);
				if (ref) ref.checkedAt = 0;
			}
			return { ok: true };
		},
	),

	/** One merge request's whole pipeline, for the full pipeline view. */
	"review.pipeline": handler(
		(input) => ({ ...chatOf(input), url: httpsUrl(input.url, "url") ?? "" }),
		async ({ url, ...chat }, context) => {
			const key = parseMergeRequestUrl(url)?.url;
			if (!key || !(keptOf(context, chat.sessionId).mrs ?? []).includes(key))
				throw new RequestError("That merge request is not this chat's");
			const ref = mergeRequests.get(key);
			if (!ref) return null;
			refreshMergeRequests(context, chat, [key]);
			return {
				label: ref.label,
				title: ref.title,
				host: ref.host,
				project: ref.project,
				url: ref.ci?.pipelineUrl ?? ref.url,
				ci: ref.ci,
			};
		},
	),

	/** Opens a server this chat's commands started, in the system browser. */
	"review.openServer": handler(
		(input) => {
			const url = text(input.url, "url", { max: 2000 });
			if (!isLocalServerUrl(url))
				throw new RequestError("Only a server on this computer opens here");
			return { ...chatOf(input), url };
		},
		async ({ url, ...chat }, context) => {
			const { transcript } = await load(context, chat);
			if (!transcript.servers.some((server) => server.url === url))
				throw new RequestError("That server is not this chat's");
			await (await desktop()).openExternal(url);
			return { ok: true };
		},
	),

	/** Takes a server off the Browser tab's list (it is not stopped). */
	"review.removeServer": handler(
		(input) => ({
			...chatOf(input),
			url: text(input.url, "url", { max: 2000 }),
		}),
		async ({ url, sessionId }, context) => {
			await keep(context, sessionId, (value) => ({
				...value,
				removedServers: [...(value.removedServers ?? []), url].slice(-50),
			}));
			return { ok: true };
		},
	),

	/** Made for you: open, show in folder, publish, open the published page,
	 * or delete a row (its file to the Trash, its page when asked). */
	"review.deliverable": handler(
		(input) => ({
			...chatOf(input),
			id: text(input.id, "id", { max: 5000 }),
			op: oneOf(input.op, "op", [
				"open",
				"reveal",
				"publish",
				"openLink",
				"delete",
			] as const),
			page: optionalOneOf(input.page, "page", ["keep", "takedown"] as const),
			visibility: optionalOneOf(input.visibility, "visibility", [
				"private",
				"org",
			] as const),
		}),
		async ({ id: itemId, op, page, visibility, ...chat }, context) => {
			const { client, root, transcript } = await load(context, chat);
			const kept = keptOf(context, chat.sessionId);
			const item = deliverablesOf(
				transcript,
				root,
				new Set(kept.trashed ?? []),
			).find((entry) => entry.id === itemId);
			if (!item) throw new RequestError("That is not on this chat's list");
			const shell = await desktop();
			const shared = item.shared ?? item.url;
			// Only a web page's link goes to the browser.
			const link = shared && /^https:\/\//.test(shared) ? shared : undefined;
			if (op === "open") {
				// A changed file opens as it is now; its published page is older.
				if (link && !(item.path && item.changed))
					await shell.openExternal(link);
				else if (item.path) {
					const failure = await shell.openPath(item.path);
					if (failure) throw new RequestError(failure);
				}
				return { ok: true };
			}
			if (op === "openLink") {
				if (!link) throw new RequestError("It is not published");
				await shell.openExternal(link);
				return { ok: true };
			}
			if (op === "reveal") {
				if (!item.path) throw new RequestError("It has no file");
				shell.showItemInFolder(item.path);
				return { ok: true };
			}
			if (op === "publish") {
				if (!item.path) throw new RequestError("It has no file");
				const result = await client.publishArtifact({
					path: item.path,
					title: item.title,
					...(visibility ? { visibility } : {}),
				});
				return { ok: true, url: result.url };
			}
			// The file first: moving it can be undone, taking a page down cannot.
			if (item.path && existsSync(item.path) && item.kind !== "canvas")
				await shell.trashItem(item.path);
			if (link && (page === "takedown" || !item.path)) {
				const listed = await client.listArtifacts({ limit: 100 });
				const found = listed.items.find((entry) => entry.url === link);
				if (found) await client.deleteArtifact(found.id);
			}
			const gone = [
				item.path,
				link && (page === "takedown" || !item.path) ? link : undefined,
			].filter((value): value is string => Boolean(value));
			await keep(context, chat.sessionId, (value) => ({
				...value,
				trashed: [...(value.trashed ?? []), ...gone].slice(-200),
			}));
			return { ok: true };
		},
	),

	/** The Jira editor: the ticket, with the moves and choices it allows. */
	"review.jiraLoad": handler(
		(input) => ({
			folder: optionalText(input.folder, "folder", 4096),
			key: jiraKey(input.key),
			url: httpsUrl(input.url, "url"),
		}),
		async ({ folder, key, url }, context) =>
			(await jiraSession(await context.client(folder), folder, url)).load(key),
	),

	"review.jiraSprints": handler(
		(input) => ({
			folder: optionalText(input.folder, "folder", 4096),
			projectKey: projectKeyOf(input.projectKey),
			url: httpsUrl(input.url, "url"),
		}),
		async ({ folder, projectKey, url }, context) => {
			try {
				const session = await jiraSession(
					await context.client(folder),
					folder,
					url,
				);
				return { sprints: await session.sprints(projectKey) };
			} catch (error) {
				return { sprints: [], error: problem(error) };
			}
		},
	),

	"review.jiraSearch": handler(
		(input) => ({
			folder: optionalText(input.folder, "folder", 4096),
			key: jiraKey(input.key),
			kind: oneOf(input.list, "list", ["assignee", "parent"] as const),
			q: optionalText(input.q, "q", 100) ?? "",
			projectKey: projectKeyOf(input.projectKey),
			url: httpsUrl(input.url, "url"),
		}),
		async ({ folder, key, kind, q, projectKey, url }, context) => {
			try {
				const session = await jiraSession(
					await context.client(folder),
					folder,
					url,
				);
				return {
					items:
						kind === "assignee"
							? await session.assignees(key, q)
							: await session.parents(key, projectKey, q),
				};
			} catch (error) {
				return { items: [], error: problem(error) };
			}
		},
	),

	"review.jiraSave": handler(
		(input) => {
			const changes = parseJiraChanges(input.changes);
			if (!changes) throw new RequestError("There was nothing valid to save.");
			return {
				folder: optionalText(input.folder, "folder", 4096),
				key: jiraKey(input.key),
				url: httpsUrl(input.url, "url"),
				changes,
			};
		},
		async ({ folder, key, url, changes }, context) => {
			const client = await context.client(folder);
			const done: string[] = [];
			let failure: string | undefined;
			try {
				const session = await jiraSession(client, folder, url);
				for (const step of jiraSaveSteps(key, changes)) {
					await session.run(step);
					done.push(...step.did);
				}
			} catch (error) {
				failure = problem(error);
			}
			// What was saved is read again for the pane at once.
			const known = tickets.get(key);
			if (known && done.length) {
				known.read = false;
				known.checkedAt = 0;
				delete known.error;
			}
			try {
				const ticket = await (await jiraSession(client, folder, url)).load(key);
				return { did: done, error: failure, ticket };
			} catch (error) {
				return { did: done, error: failure ?? problem(error) };
			}
		},
	),
};

/** For tests: forget what is kept between requests. */
export function resetReviewCaches(): void {
	mergeRequests.clear();
	tickets.clear();
	reading.clear();
	endedProcesses.clear();
	serverUp.clear();
	jiraSessions.clear();
}
