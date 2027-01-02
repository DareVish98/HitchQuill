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
import { existsSync, readFileSync, statSync } from "node:fs";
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
	jiraTicketFromIssue,
	jiraTicketsInTranscript,
	jsonFromToolResult,
	workedOnJiraKeys,
} from "../../../hitchquill-code/extension/src/jiraTickets";
import {
	createdMergeRequests,
	type MergeRequestRef,
	mergeRequestUrlsIn,
	parseMergeRequestUrl,
} from "../../../hitchquill-code/extension/src/mergeRequestLinks";
import {
	fetchMergeRequestState,
	findMergeRequestFromRemote,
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
import { serverUrl } from "./library-common.js";
import { refuseOnComputer, remoteOpen } from "./remote.js";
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
	jiraTickets?: ReviewTicket[];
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
	deliverables?: MadeItem[];
	plan?: { text: string };
};

/** A ticket as the pane shows it. `signIn` when it could not be read because
 * Jira is not connected (no Atlassian server, or its sign-in is missing or
 * expired): the pane offers to connect it. */
export type ReviewTicket = Omit<JiraTicket, "checkedAt"> & { signIn?: boolean };

/** Whether a failed Jira read needs the person to connect Jira. */
export function jiraNeedsSignIn(error: string | undefined): boolean {
	return Boolean(
		error &&
			/no enabled tool server|auth|sign.?in|unauthori[sz]ed|\b40[13]\b|token|expired|credential|not connected|no jira site/i.test(
				error,
			),
	);
}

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

// ---------------------------------------------------------------------------
// The merge requests and tickets a chat worked on.

/** `glab mr <verb> <iid>` for one merge request (not a list or a search). */
const GLAB_MR_ONE =
	/\bglab\s+(?:[^\n;&|]*\s)?mr\s+(?:view|show|update|note|comment|merge|approve|unapprove|diff|checkout|close|reopen|rebase|subscribe)\s+(?:[^\n;&|]*?\s)?!?(\d+)\b/g;
/** `glab api …/merge_requests/<iid>` for one merge request. */
const GLAB_API_ONE =
	/\bglab\s+api\b[^\n;&|]*?\/merge_requests\/(\d+)(?![\d?&])/g;

function commandText(args: Record<string, unknown>): string {
	return [str(args.command) ?? "", ...words(args.args)].join(" ");
}

function messageText(value: unknown): string {
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value) ?? "";
	} catch {
		return "";
	}
}

/**
 * Every merge request a saved transcript opened or worked on, oldest first:
 * what HitchQuill Code's panel finds (created, pushed, a `glab` command or a
 * `mergeRequest`/`ci` call naming it, a sub-agent's report, the person's own
 * messages), plus the links the chat's replies give the person, the merge
 * requests a sub-agent was told to work on, and the one `glab mr view 4016`
 * or `glab api …/merge_requests/4016` printed. A list or a search (`glab mr
 * list`, browser tabs) names merge requests the chat did not work on, so
 * those are left out.
 */
export function mergeRequestsInTranscript(messages: Saved[]): string[] {
	const urls: string[] = [...createdMergeRequests(messages)];
	const requests = new Map<string, NonNullable<Saved["toolRequest"]>>();
	for (const message of messages) {
		const request = message.toolRequest;
		if (request) {
			requests.set(request.id, request);
			const args = (request.arguments ?? {}) as Record<string, unknown>;
			if (request.tool === "task" || request.tool === "chatTask")
				urls.push(
					...mergeRequestUrlsIn(
						[str(args.prompt), str(args.description), str(args.message)]
							.filter(Boolean)
							.join("\n"),
					),
				);
			if (request.tool === "mergeRequest" || request.tool === "ci")
				urls.push(...mergeRequestUrlsIn(messageText(args)));
		} else if (
			message.role === "assistant" &&
			typeof message.content === "string"
		)
			urls.push(...mergeRequestUrlsIn(message.content));
		if (message.role !== "tool" || !message.toolCallId || !message.content)
			continue;
		const asked = requests.get(message.toolCallId);
		if (!asked || failed(message.content)) continue;
		const args = (asked.arguments ?? {}) as Record<string, unknown>;
		if (asked.tool === "mergeRequest") {
			const url = /"url"\s*:\s*"([^"]+\/-\/merge_requests\/\d+)"/.exec(
				message.content,
			)?.[1];
			if (url) urls.push(url);
			continue;
		}
		if (asked.tool !== "run") continue;
		const script = commandText(args);
		const iids = new Set<string>();
		for (const pattern of [GLAB_MR_ONE, GLAB_API_ONE])
			for (const match of script.matchAll(pattern))
				if (match[1]) iids.add(match[1]);
		if (!iids.size) continue;
		for (const url of mergeRequestUrlsIn(message.content))
			if (iids.has(url.split("/").at(-1) ?? "")) urls.push(url);
	}
	return urls;
}

/** What the chat's own Jira reads said about a ticket (`getJiraIssue` and
 * the like), so the pane can show its summary and status even when it
 * cannot read Jira itself. Newest read wins. */
export function jiraDetailsInTranscript(
	messages: Saved[],
): Map<string, Omit<JiraTicket, "key" | "checkedAt">> {
	const found = new Map<string, Omit<JiraTicket, "key" | "checkedAt">>();
	const requests = new Map<string, NonNullable<Saved["toolRequest"]>>();
	for (const message of messages) {
		if (message.toolRequest)
			requests.set(message.toolRequest.id, message.toolRequest);
		if (message.role !== "tool" || !message.toolCallId || !message.content)
			continue;
		const request = requests.get(message.toolCallId);
		if (request?.tool !== "mcpTool" || failed(message.content)) continue;
		const fields = (request.arguments ?? {}) as Record<string, unknown>;
		if (fields.name !== "getJiraIssue" && fields.name !== "editJiraIssue")
			continue;
		const key = workedOnJiraKeys("mcpTool", fields)[0]?.key;
		if (!key) continue;
		let raw: unknown = message.content;
		try {
			raw = JSON.parse(message.content) as unknown;
		} catch {
			// A plain text answer: read as it is.
		}
		const ticket = jiraTicketFromIssue(jsonFromToolResult(raw), key);
		if (!ticket?.title && !ticket?.status) continue;
		const { read: _read, ...shown } = ticket;
		found.set(key, { ...found.get(key), ...shown });
	}
	return found;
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
const ticketFailures = new Map<string, number>();
const reading = new Set<string>();
const endedProcesses = new Map<string, ReviewWorker & { endedAt?: number }>();
const serverUp = new Map<string, { at: number; up: boolean }>();
const jiraSessions = new Map<string, Promise<JiraSession>>();

type Chat = { folder?: string; sessionId: string };

// ---------------------------------------------------------------------------
// The chat's older history.

/**
 * What a chat's older history holds for the pane. The daemon keeps only a
 * chat's recent messages in its session; the rest are archived in segments
 * it serves a page at a time. A long chat's merge requests, tickets and the
 * files it made are mostly in there, so they are read once, in the
 * background, a page at a time, and kept: segments never change, so later
 * only the segments added since are read.
 */
export type HistoryFinds = {
	/** The newest segment read to the end. */
	through?: number;
	/** A read under way: where it got to, from which segment it started and
	 * the segment it stops at (the one read before). */
	resume?: {
		target: number;
		stopAt: number;
		cursor: { sequence: number; index: number };
	};
	mrs: string[];
	tickets: JiraRef[];
	details: Record<string, Omit<JiraTicket, "key" | "checkedAt">>;
	made: MadeFile[];
	published: TranscriptReview["published"];
};
const HISTORY = "review.history";
const HISTORY_PAGE = 100;
/** Pages read between saves, and the most read in one go (40,000+
 * messages fit well within it). */
const HISTORY_SAVE_EVERY = 25;
const HISTORY_MAX_PAGES = 6000;

function emptyFinds(): HistoryFinds {
	return { mrs: [], tickets: [], details: {}, made: [], published: [] };
}

function findsOf(context: HostContext, sessionId: string): HistoryFinds {
	return {
		...emptyFinds(),
		...context.settings.get<Record<string, HistoryFinds>>(HISTORY)?.[sessionId],
	};
}

async function keepFinds(
	context: HostContext,
	sessionId: string,
	finds: HistoryFinds,
): Promise<void> {
	const all = {
		...(context.settings.get<Record<string, HistoryFinds>>(HISTORY) ?? {}),
	};
	delete all[sessionId];
	all[sessionId] = finds;
	const keys = Object.keys(all);
	for (const key of keys.slice(0, Math.max(0, keys.length - 100)))
		delete all[key];
	await context.settings.set(HISTORY, all);
}

/** Adds what some messages hold to what was found. */
export function absorbHistory(
	finds: HistoryFinds,
	messages: Saved[],
	bases: string[],
): HistoryFinds {
	const transcript = reviewTranscript(messages);
	const mrs = new Set(finds.mrs);
	for (const url of mergeRequestsInTranscript(messages)) {
		const parsed = parseMergeRequestUrl(url)?.url;
		if (parsed) mrs.add(parsed);
	}
	const tickets = new Map(finds.tickets.map((ref) => [ref.key, ref]));
	for (const ref of jiraTicketsInTranscript(messages))
		if (!tickets.has(ref.key) || ref.url) tickets.set(ref.key, ref);
	const details = { ...finds.details };
	// Pages are read newest first: a ticket already read keeps that read.
	for (const [key, value] of jiraDetailsInTranscript(messages))
		details[key] ??= value;
	const made = new Map(finds.made.map((file) => [file.path, file]));
	for (const file of madeFilesIn(transcript, bases)) {
		const before = made.get(file.path);
		made.set(file.path, {
			path: file.path,
			action:
				before?.action === "created" || file.action === "created"
					? "created"
					: "updated",
			at: Math.max(before?.at ?? 0, file.at),
		});
	}
	const published = new Map(finds.published.map((page) => [page.url, page]));
	for (const page of transcript.published)
		if (!published.has(page.url)) published.set(page.url, page);
	return {
		...finds,
		mrs: [...mrs].slice(-200),
		tickets: [...tickets.values()].slice(-50),
		details: Object.fromEntries(Object.entries(details).slice(-50)),
		made: [...made.values()].sort((a, b) => a.at - b.at).slice(-400),
		published: [...published.values()].slice(-100),
	};
}

/** The newest archived segment of a chat, or undefined when it has none. */
function newestSegment(session: Session): number | undefined {
	let newest: number | undefined;
	for (const segment of session.historySegments ?? [])
		if (newest === undefined || segment.sequence > newest)
			newest = segment.sequence;
	return newest;
}

/** One history read at a time across chats, so the daemon stays quick. */
let historyQueue: Promise<void> = Promise.resolve();
const historyReads = new Set<string>();
const historyFailedAt = new Map<string, number>();

type HistoryClient = Pick<HitchQuillClient, "getSessionHistoryPage">;

/**
 * Reads a chat's history from its newest unread segment back to the last one
 * read before, keeping what it finds as it goes. Resolves true when it found
 * something new.
 */
export async function readHistory(
	client: HistoryClient,
	sessionId: string,
	newest: number,
	start: HistoryFinds,
	bases: string[],
	save: (finds: HistoryFinds) => Promise<void>,
	pause: () => Promise<void> = () =>
		new Promise((done) => setTimeout(done, 15)),
): Promise<HistoryFinds> {
	const target = start.resume?.target ?? newest;
	const stopAt = start.resume?.stopAt ?? start.through ?? -1;
	let cursor = start.resume?.cursor;
	let finds: HistoryFinds = { ...start };
	// A request and its result can be on two pages: each page is read with
	// the newer one after it, so they meet.
	let newer: Saved[] = [];
	for (let pages = 1; pages <= HISTORY_MAX_PAGES; pages++) {
		let page: Awaited<ReturnType<HistoryClient["getSessionHistoryPage"]>>;
		try {
			page = await client.getSessionHistoryPage({
				sessionId,
				...(cursor ? { cursor } : {}),
				limit: HISTORY_PAGE,
			});
		} catch (error) {
			// The archive changed under the cursor: start again from the top.
			if (/cursor expired/i.test(String(error)) && cursor) {
				finds = { ...finds, resume: undefined };
				await save(finds);
			}
			throw error;
		}
		const messages = page.messages as Saved[];
		finds = absorbHistory(finds, [...messages, ...newer], bases);
		newer = messages;
		const next = page.nextCursor;
		if (!page.hasMore || !next || next.sequence <= stopAt) {
			finds = { ...finds, through: target, resume: undefined };
			await save(finds);
			return finds;
		}
		cursor = next;
		if (pages % HISTORY_SAVE_EVERY === 0)
			await save({ ...finds, resume: { target, stopAt, cursor } });
		await pause();
	}
	finds = { ...finds, resume: cursor ? { target, stopAt, cursor } : undefined };
	await save(finds);
	return finds;
}

/** Starts reading a chat's unread history, unless it is read or being read;
 * the pane is told to draw again when it is done. */
function readHistoryLater(
	context: HostContext,
	chat: Chat,
	client: HistoryClient,
	session: Session,
	bases: string[],
): void {
	const newest = newestSegment(session);
	if (newest === undefined || historyReads.has(chat.sessionId)) return;
	// A read that failed (an older daemon, the chat busy) waits a while.
	if (Date.now() - (historyFailedAt.get(chat.sessionId) ?? 0) < 5 * 60_000)
		return;
	const finds = findsOf(context, chat.sessionId);
	if (finds.through === newest && !finds.resume) return;
	historyReads.add(chat.sessionId);
	const before = JSON.stringify([finds.mrs, finds.made.length, finds.tickets]);
	historyQueue = historyQueue
		.then(() =>
			readHistory(client, chat.sessionId, newest, finds, bases, (next) =>
				keepFinds(context, chat.sessionId, next),
			),
		)
		.then((read) => {
			if (JSON.stringify([read.mrs, read.made.length, read.tickets]) !== before)
				context.send("review", chat);
		})
		.catch(() => {
			historyFailedAt.set(chat.sessionId, Date.now());
		})
		.finally(() => {
			historyReads.delete(chat.sessionId);
		});
}

/** The merge request of each branch the chat works on, found from GitLab's
 * `refs/merge-requests/*` with Git alone (no token), asked every 10 min. */
const branchMergeRequests = new Map<
	string,
	{ at: number; url?: string; reading?: boolean }
>();

function branchMergeRequest(
	context: HostContext,
	chat: Chat,
	root: string | undefined,
	branch: string | undefined,
): string | undefined {
	if (!root || !branch || branch === "HEAD") return undefined;
	const key = `${root}\0${branch}`;
	const known = branchMergeRequests.get(key);
	if (known && (known.reading || Date.now() - known.at < 10 * 60_000))
		return known.url;
	branchMergeRequests.set(key, {
		at: known?.at ?? 0,
		url: known?.url,
		reading: true,
	});
	void findMergeRequestFromRemote(root, branch)
		.catch(() => undefined)
		.then((found) => {
			branchMergeRequests.set(key, { at: Date.now(), url: found?.url });
			if (found?.url && found.url !== known?.url) context.send("review", chat);
		});
	return known?.url;
}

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
		// A failed read is tried again soon at first (the app may still be
		// handing the daemon its sign-ins), then every minute.
		const retry = (ticketFailures.get(key) ?? 0) < 3 ? 15_000 : 60_000;
		const due = !ticket.read
			? age > (ticket.error ? retry : 0)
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
				if (!read.error) {
					delete ticket.error;
					ticketFailures.delete(key);
				} else ticketFailures.set(key, (ticketFailures.get(key) ?? 0) + 1);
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
	/** Where the chat's relative paths may point: its worktree, its
	 * repository, its city's folder. */
	bases: string[];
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
		bases: basesOf(session.workLocation?.path, root, chat.folder, home),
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

/** A file the chat made, found in its transcript: where, how, and when. */
export type MadeFile = {
	path: string;
	action: "created" | "updated";
	at: number;
};

/** Kinds Made for you groups by: HitchQuill Code's, plus videos. */
export type MadeKind = Deliverable["kind"] | "video";
export type MadeItem = Omit<Deliverable, "kind"> & { kind: MadeKind };

const VIDEO = /\.(?:mp4|mov|m4v|webm)$/i;
/** Tool folders of HitchQuill (and Tandem, as it was called) and editors:
 * the screenshots and scratch pages a chat keeps there are its own. */
const TOOL_FOLDER = /(?:^|\/)\.(?:hitchquill|tandem|claude)\//;
/** A worktree kept in one of those folders is a repository: what matters is
 * where a file is inside it. */
const TOOL_WORKTREE = /^.*\/\.(?:hitchquill|tandem|claude)\/worktrees\/[^/]+\//;

/** What a made file is: a canvas when it is one or lives in a `canvases`
 * folder, a video, or HitchQuill Code's kind for its extension. */
export function madeKindOf(path: string): MadeKind | undefined {
	const normal = path.replaceAll("\\", "/");
	if (TOOL_FOLDER.test(normal.replace(TOOL_WORKTREE, ""))) return undefined;
	if (/\.canvas\.(?:tsx?|html?)$/i.test(normal)) return "canvas";
	if (VIDEO.test(normal)) return "video";
	const kind = kindOfPath(normal);
	if (kind === "page" && /(?:^|\/)canvases\/[^/]+$/i.test(normal))
		return "canvas";
	return kind;
}

/** The folders a relative path in a chat may be relative to: the folders a
 * command moved into first, the chat's worktree, its repository, its city's
 * folder. */
function basesOf(...folders: Array<string | undefined>): string[] {
	return [
		...new Set(folders.filter((folder): folder is string => Boolean(folder))),
	];
}

/** A path as the file it names: absolute, `~/`, `file://`, or relative to
 * the first base it exists under (the first base when none). */
function resolvePath(value: string, bases: string[]): string | undefined {
	let bare = value.replace(/^file:\/\//, "").replace(/^\/{2,}/, "/");
	try {
		bare = decodeURI(bare);
	} catch {
		// Not encoded.
	}
	if (bare.startsWith("~/")) return resolve(homedir(), bare.slice(2));
	if (isAbsolute(bare)) return resolve(bare);
	const candidates = bases.map((base) => resolve(base, bare));
	return candidates.find((path) => existsSync(path)) ?? candidates[0];
}

/** The folders a script moves into (`cd ~/repo/canvases && …`). */
export function foldersCommandEntered(command: string): string[] {
	const found: string[] = [];
	for (const match of command.matchAll(
		/(?:^|[\s;&|(])cd\s+("[^"]+"|'[^']+'|[^\s;&|)]+)/g,
	)) {
		const folder = (match[1] ?? "").replace(/^["']|["']$/g, "");
		if (!folder || folder === "-" || folder.includes("$")) continue;
		found.push(
			folder.startsWith("~/")
				? resolve(homedir(), folder.slice(2))
				: folder === "~"
					? homedir()
					: folder,
		);
	}
	return found;
}

function madeFile(path: string): MadeFile | undefined {
	if (!madeKindOf(path) || isNotMadeForPerson(path, "created")) return;
	try {
		const info = statSync(path);
		return info.isFile()
			? { path, action: "created", at: info.mtimeMs }
			: undefined;
	} catch {
		return undefined;
	}
}

/**
 * The files a transcript made for the person that are still on this
 * computer: what it wrote, what its commands named and changed after they
 * ran (a script that renders a page or records a video), and what its
 * replies link to or name. Relative paths are tried against every base.
 */
export function madeFilesIn(
	transcript: Pick<TranscriptReview, "written" | "commands" | "mentioned">,
	bases: string[],
): MadeFile[] {
	const found = new Map<string, MadeFile>();
	const add = (file: MadeFile) => {
		const before = found.get(file.path);
		found.set(file.path, {
			path: file.path,
			action: before?.action === "created" ? "created" : file.action,
			at: Math.max(before?.at ?? 0, file.at),
		});
	};
	for (const item of transcript.written) {
		const path = resolvePath(item.path, bases);
		if (!path || !madeKindOf(path) || !existsSync(path)) continue;
		if (isNotMadeForPerson(path, item.action)) continue;
		add({ path, action: item.action, at: item.at || Date.now() });
	}
	const home = homedir();
	for (const command of transcript.commands) {
		// Relative names are relative to where the script moved, if it did.
		const entered = foldersCommandEntered(command.label)
			.map((folder) => resolvePath(folder, bases))
			.filter((folder): folder is string => Boolean(folder));
		const cwds = entered.length ? basesOf(...entered) : bases;
		const paths = new Set<string>();
		for (const cwd of cwds)
			for (const path of deliverablePathsInCommand(command.label, cwd, home))
				paths.add(path);
		// deliverablePathsInCommand knows HitchQuill Code's kinds; videos too.
		for (const raw of command.label.match(/[^\s;&|<>()"']+/g) ?? [])
			if (VIDEO.test(raw)) {
				const path = resolvePath(raw, cwds);
				if (path) paths.add(path);
			}
		const named = [...paths].filter((path) => {
			if (!madeKindOf(path) || isNotMadeForPerson(path, "created"))
				return false;
			return true;
		});
		for (const file of filesWrittenSince(named, command.at - 2000)) add(file);
	}
	for (const item of transcript.mentioned) {
		const path = resolvePath(item.path, bases);
		const file = path ? madeFile(path) : undefined;
		if (file) add(file);
	}
	return [...found.values()];
}

/** What a chat's own sub-chats made (its forks and orchestration steps). */
type ChildFinds = {
	made: MadeFile[];
	published: TranscriptReview["published"];
};
const NO_CHILDREN: ChildFinds = { made: [], published: [] };
/** Sub-chats read for Made for you, newest first, and how much of each. */
const CHILDREN_READ = 20;
const CHILD_TAIL = 200;
/** Each chat's sub-chats' finds, read again after a minute. */
const childFinds = new Map<
	string,
	{ at: number; finds: Promise<ChildFinds> }
>();

/** What the chat's sub-chats made, from the end of each one's transcript and
 * the history already read for it; none when the daemon cannot list them. */
function childrenMade(
	context: HostContext,
	loaded: Loaded,
): Promise<ChildFinds> {
	const id = loaded.session.id;
	const known = childFinds.get(id);
	if (known && Date.now() - known.at < 60_000) return known.finds;
	const finds = Promise.resolve()
		.then(() =>
			loaded.client.listSessions({
				parentSessionId: id,
				messageTail: CHILD_TAIL,
				limit: 200,
			}),
		)
		.then((children) => {
			const made: MadeFile[] = [];
			const published: TranscriptReview["published"] = [];
			const newest = [...children]
				.filter((child) => child.id !== id)
				.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
				.slice(0, CHILDREN_READ);
			for (const child of newest) {
				const transcript = reviewTranscript(child.messages ?? [], new Set());
				const bases = basesOf(
					child.workLocation?.path,
					loaded.root,
					...loaded.bases,
				);
				const history = findsOf(context, child.id);
				made.push(...history.made, ...madeFilesIn(transcript, bases));
				published.push(...history.published, ...transcript.published);
			}
			return { made, published };
		})
		.catch(() => NO_CHILDREN);
	childFinds.set(id, { at: Date.now(), finds });
	return finds;
}

/** Made for you: what the recent messages and the older history made, and
 * what the chat's sub-chats made. */
function madeOf(
	loaded: Loaded,
	history: HistoryFinds,
	trashed: Set<string>,
	children: ChildFinds = NO_CHILDREN,
): MadeItem[] {
	return deliverablesOf(
		[
			...children.made,
			...history.made,
			...madeFilesIn(loaded.transcript, loaded.bases),
		],
		[
			...children.published,
			...history.published,
			...loaded.transcript.published,
		],
		loaded.bases,
		trashed,
	);
}

/** A ticket as read from Jira, with what the chat's own reads said filling
 * what Jira's answer did not (or could not: no sign-in). */
export function withTranscriptDetails(
	ticket: Omit<JiraTicket, "checkedAt">,
	details: Omit<JiraTicket, "key" | "checkedAt"> | undefined,
): Omit<JiraTicket, "checkedAt"> {
	if (!details) return ticket;
	const merged: Omit<JiraTicket, "checkedAt"> = { ...ticket };
	for (const [field, value] of Object.entries(details) as Array<
		[keyof typeof details, unknown]
	>)
		if (merged[field] === undefined && value !== undefined)
			(merged as Record<string, unknown>)[field] = value;
	return merged;
}

export function deliverablesOf(
	made: MadeFile[],
	published: TranscriptReview["published"],
	bases: string[],
	trashed: Set<string>,
): MadeItem[] {
	const list = new DeliverableList(600);
	const kinds = new Map<string, MadeKind>();
	for (const item of [...made].sort((a, b) => a.at - b.at)) {
		const kind = madeKindOf(item.path);
		if (!kind || trashed.has(item.path)) continue;
		kinds.set(item.path, kind);
		// The list stores HitchQuill Code's kinds; a video is one more.
		list.addFile(item.path, item.action, item.at, kind as Deliverable["kind"]);
	}
	for (const page of published) {
		if (trashed.has(page.url)) continue;
		// A file moved to the Trash whose page was kept stays as the page.
		const path = page.path ? resolvePath(page.path, bases) : undefined;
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
		.map((item): MadeItem => {
			const kind =
				(item.path && !item.url && kinds.get(item.path)) || item.kind;
			const link = item.shared ?? item.url;
			if (!item.path || !existsSync(item.path) || !link)
				return { ...item, kind };
			// A file changed after it was published offers "Publish update".
			const modified = statSync(item.path).mtimeMs;
			return item.sharedAt && modified > item.sharedAt + 1500
				? { ...item, kind, changed: true, at: Math.max(item.at, modified) }
				: { ...item, kind, changed: false };
		});
}

type RegistryRecord = {
	artifactId?: string;
	url?: string;
	serverUrl?: string;
	publishedAt?: string;
};

/** A file published from anywhere (the Library, another chat, an earlier
 * version) is published here too: each folder's own record of what it
 * published gives the link, so this tab and the Library agree. A record from
 * an earlier server keeps its id, which the current server serves. */
export function withRegistryLinks(
	items: MadeItem[],
	bases: string[],
	server: string | undefined,
): MadeItem[] {
	const links = new Map<string, { url: string; at?: number }>();
	for (const base of bases) {
		let record: { artifacts?: Record<string, RegistryRecord> } | undefined;
		try {
			record = JSON.parse(
				readFileSync(resolve(base, ".hitchquill", "artifacts.json"), "utf8"),
			);
		} catch {
			continue;
		}
		for (const [path, entry] of Object.entries(record?.artifacts ?? {})) {
			const url =
				server && entry.serverUrl && entry.serverUrl !== server
					? entry.artifactId
						? `${server.replace(/\/+$/, "")}/artifact/${encodeURIComponent(entry.artifactId)}`
						: undefined
					: entry.url;
			if (!url || !/^https:\/\//.test(url)) continue;
			const at = entry.publishedAt ? Date.parse(entry.publishedAt) : undefined;
			const full = resolve(base, path);
			if (!links.has(full))
				links.set(full, { url, ...(Number.isFinite(at) ? { at } : {}) });
		}
	}
	if (links.size === 0) return items;
	return items.map((item) => {
		if (!item.path || item.shared || item.url) return item;
		const link = links.get(resolve(item.path));
		if (!link) return item;
		const modified = existsSync(item.path)
			? statSync(item.path).mtimeMs
			: undefined;
		return {
			...item,
			shared: link.url,
			...(link.at ? { sharedAt: link.at } : {}),
			changed: Boolean(link.at && modified && modified > link.at + 1500),
		};
	});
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
	const { client, session, root, bases, transcript } = loaded;
	const kept = keptOf(context, chat.sessionId);
	const folders = await context.folders();
	const here = chat.folder ?? folders.find((folder) => folder.home)?.path;
	const folderName = folders.find((folder) => folder.path === here)?.name;
	// The older history is read in the background; what it found so far.
	readHistoryLater(context, chat, client, session, bases);
	const history = findsOf(context, chat.sessionId);
	const branch =
		session.workLocation?.branch ??
		(root
			? await git(root, ["rev-parse", "--abbrev-ref", "HEAD"])
					.then((value) => value.trim() || undefined)
					.catch(() => undefined)
			: undefined);

	// Merge requests and tickets: found now (newest first), the branch's own,
	// found in the older history, or found before and kept.
	const dismissedMrs = new Set(kept.dismissedMrs ?? []);
	const foundMrs = [
		...new Set(
			[
				branchMergeRequest(context, chat, root, branch),
				...mergeRequestsInTranscript(session.messages).reverse(),
				...history.mrs,
				...(kept.mrs ?? []),
			]
				.map((url) => (url ? parseMergeRequestUrl(url)?.url : undefined))
				.filter((url): url is string => Boolean(url)),
		),
	];
	const foundTickets = new Map<string, JiraRef>();
	for (const ref of [
		...(kept.tickets ?? []),
		...history.tickets,
		...jiraTicketsInTranscript(session.messages),
	])
		if (!foundTickets.has(ref.key) || ref.url) foundTickets.set(ref.key, ref);
	const ticketDetails = new Map(Object.entries(history.details));
	for (const [key, value] of jiraDetailsInTranscript(session.messages))
		ticketDetails.set(key, { ...ticketDetails.get(key), ...value });
	const keptMrs = new Set(kept.mrs ?? []);
	if (
		foundMrs.some((url) => !keptMrs.has(url)) ||
		foundTickets.size !== (kept.tickets ?? []).length
	)
		await keep(context, chat.sessionId, (value) => ({
			...value,
			mrs: foundMrs.slice(0, 200),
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

	const [unpushed, workers, usage, pending, servers, children] =
		await Promise.all([
			root ? unpushedCount(root) : 0,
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
			childrenMade(context, loaded),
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
					const row: ReviewTicket = withTranscriptDetails(
						shown,
						ticketDetails.get(key),
					);
					if (!shown.read && jiraNeedsSignIn(shown.error)) row.signIn = true;
					return [row];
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
		deliverables: withRegistryLinks(
			madeOf(loaded, history, new Set(kept.trashed ?? []), children),
			loaded.bases,
			await serverUrl(context).catch(() => undefined),
		),
		plan: plan ? { text: plan } : undefined,
	};
}

// ---------------------------------------------------------------------------
// The desktop: opening files and pages, the Trash.

async function desktop(): Promise<typeof import("electron").shell> {
	refuseOnComputer("Opening files and folders");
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
			if (!remoteOpen(url)) await (await desktop()).openExternal(url);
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
			const loaded = await load(context, chat);
			const { client } = loaded;
			const kept = keptOf(context, chat.sessionId);
			const item = madeOf(
				loaded,
				findsOf(context, chat.sessionId),
				new Set(kept.trashed ?? []),
				await childrenMade(context, loaded),
			).find((entry) => entry.id === itemId);
			if (!item) throw new RequestError("That is not on this chat's list");
			const shared = item.shared ?? item.url;
			// Only a web page's link goes to the browser.
			const link = shared && /^https:\/\//.test(shared) ? shared : undefined;
			// A browser tab opens a page itself (remoteOpen); the desktop only
			// for the person at the computer.
			const openLink = async (url: string) => {
				if (!remoteOpen(url)) await (await desktop()).openExternal(url);
			};
			if (op === "open") {
				// A changed file opens as it is now; its published page is older.
				if (link && !(item.path && item.changed)) await openLink(link);
				else if (item.path) {
					const failure = await (await desktop()).openPath(item.path);
					if (failure) throw new RequestError(failure);
				}
				return { ok: true };
			}
			if (op === "openLink") {
				if (!link) throw new RequestError("It is not published");
				await openLink(link);
				return { ok: true };
			}
			if (op === "reveal") {
				if (!item.path) throw new RequestError("It has no file");
				(await desktop()).showItemInFolder(item.path);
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
			// Deleting is the computer's own: it trashes files there and can
			// take a page down.
			refuseOnComputer("Deleting");
			// The file first: moving it can be undone, taking a page down cannot.
			if (item.path && existsSync(item.path) && item.kind !== "canvas")
				await (await desktop()).trashItem(item.path);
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
	ticketFailures.clear();
	branchMergeRequests.clear();
	historyFailedAt.clear();
	reading.clear();
	endedProcesses.clear();
	serverUp.clear();
	jiraSessions.clear();
}

/** What this place found in a chat that another place cannot find for
 * itself: merge requests, tickets and published pages, its older history
 * included (a copy of a long chat comes without it). Sent with the chat's
 * copy (store-sync.ts), so the pane lists the same everywhere. */
export type SharedFinds = {
	mrs: string[];
	tickets: JiraRef[];
	published: TranscriptReview["published"];
};

export function findsToShare(
	context: HostContext,
	sessionId: string,
): SharedFinds | undefined {
	const history = findsOf(context, sessionId);
	const kept = keptOf(context, sessionId);
	const mrs = [...new Set([...history.mrs, ...(kept.mrs ?? [])])].slice(0, 200);
	const tickets = new Map<string, JiraRef>();
	for (const ref of [...history.tickets, ...(kept.tickets ?? [])])
		if (!tickets.has(ref.key) || ref.url) tickets.set(ref.key, ref);
	const published = history.published.slice(-200);
	if (!mrs.length && !tickets.size && !published.length) return undefined;
	return { mrs, tickets: [...tickets.values()].slice(-50), published };
}

/** Another place's finds for a chat, taken into this place's: added to,
 * never replacing, what was found here. Anything not shaped as sent is
 * left out. */
export async function takeSharedFinds(
	context: HostContext,
	sessionId: string,
	shared: unknown,
): Promise<void> {
	if (!shared || typeof shared !== "object") return;
	const input = shared as Record<string, unknown>;
	const strings = (value: unknown) =>
		Array.isArray(value)
			? value.filter(
					(item): item is string =>
						typeof item === "string" && item.length <= 2000,
				)
			: [];
	const mrs = strings(input.mrs).filter((url) => parseMergeRequestUrl(url));
	const tickets = (Array.isArray(input.tickets) ? input.tickets : []).flatMap(
		(item) => {
			const ref = item as { key?: unknown; url?: unknown };
			return typeof ref?.key === "string" &&
				/^[A-Z][A-Z0-9]+-\d+$/.test(ref.key)
				? [
						{
							key: ref.key,
							...(typeof ref.url === "string" && ref.url.startsWith("https://")
								? { url: ref.url }
								: {}),
						} as JiraRef,
					]
				: [];
		},
	);
	const published = (
		Array.isArray(input.published) ? input.published : []
	).flatMap((item) => {
		const page = item as Record<string, unknown>;
		return typeof page?.url === "string" &&
			page.url.startsWith("https://") &&
			typeof page.at === "number"
			? [
					{
						url: page.url,
						at: page.at,
						...(typeof page.title === "string" ? { title: page.title } : {}),
					},
				]
			: [];
	});
	if (!mrs.length && !tickets.length && !published.length) return;
	const mine = findsOf(context, sessionId);
	const known = new Set(mine.tickets.map((ref) => ref.key));
	const seen = new Set(mine.published.map((page) => page.url));
	await keepFinds(context, sessionId, {
		...mine,
		mrs: [...new Set([...mine.mrs, ...mrs])].slice(-400),
		tickets: [
			...mine.tickets,
			...tickets.filter((ref) => !known.has(ref.key)),
		].slice(-100),
		published: [
			...mine.published,
			...published.filter((page) => !seen.has(page.url)),
		].slice(-300),
	});
}
