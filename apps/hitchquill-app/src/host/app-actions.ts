/**
 * hitchquill_app: a chat uses HitchQuill as the person does. Every click in
 * the window is a request the page sends to the host (host/index.ts); the
 * agent sends the same ones, so whatever the person can do here, a chat can
 * do too: start chats in any project, rename, fork, archive, pin and move
 * them, see what runs and waits across every project, start and steer
 * orchestrations, read usage, manage scheduled and cloud tasks, the Library
 * and settings.
 *
 * Each request is one of three kinds. "read" runs at once. "act" changes
 * something: the daemon asks the person first unless the chat may act freely
 * (agent-daemon executeAppActionTool), and a read-only mode never runs one.
 * Some acts always ask, even in a chat that may act freely (ALWAYS_ASK):
 * raising a chat's permissions, quitting or restarting, signing out, the
 * admin site, remote control and trusting a skill. "refused" is only what an
 * agent must never do whoever asks: answer approvals and questions meant for
 * the person (that would make asking pointless), take a token as text (a
 * secret never passes through the model), and the internal callbacks that
 * are not things a person does.
 */

import { maskSecrets } from "@shell/uiViewsCore";
import { RequestError } from "./check.js";
import { type PlainNames, plainAsk } from "./plain-asks.js";
import type { Handlers, HostContext } from "./types.js";

export type ActionKind = "read" | "act" | "refused";

type Described = { kind: ActionKind; what: string; fields?: string };

/** Made here for the agent: the views the person reads at a glance. */
const OVERVIEW = "hitchquill.overview";
const START_CHAT = "hitchquill.startChat";

/** What the agent is told about the requests it will use most. */
const DESCRIBED: Record<string, Described> = {
	[OVERVIEW]: {
		kind: "read",
		what: 'What is going on, across every project: chats running, waiting on the person (and for what), failed, and recently finished, with their ids and projects; scheduled tasks and their last runs; orchestrations. Start here for "how\'s it going" or "what\'s running".',
		fields: "limit? (recent chats per state, default 8)",
	},
	[START_CHAT]: {
		kind: "act",
		what: "Start a new chat in a project and send it its first message; it runs on its own, like one the person started.",
		fields:
			"prompt, folder? (the project's folder from the overview; omit for Personal), title?, model? (default Auto), permissionMode? (review | acceptEdits | sandbox | allowlist; default acceptEdits)",
	},
	"workspace.list": {
		kind: "read",
		what: "Every project (city) and chat the Workspace lists, with status, folders, pins and the archived ones.",
		fields: "fresh?",
	},
	"workspace.summary": {
		kind: "read",
		what: "A chat's title and its running summary.",
		fields: "sessionId, folder?",
	},
	"chat.get": {
		kind: "read",
		what: "A chat as it opens: messages, runs, plan, queue.",
		fields: "sessionId, folder?",
	},
	"chat.list": {
		kind: "read",
		what: "The chats of one project.",
		fields: "folder?",
	},
	"chat.create": {
		kind: "act",
		what: "Make an empty chat in a project (send to it with chat.send).",
		fields: "folder?, title?",
	},
	"chat.send": {
		kind: "act",
		what: "Send a message to a chat (queued behind what it is doing).",
		fields:
			"sessionId, prompt, folder?, model?, effort?, permissionMode? (not unrestricted), delivery? (auto | next_step | after_run)",
	},
	"chat.rename": {
		kind: "act",
		what: "Rename a chat.",
		fields: "sessionId, title, folder?",
	},
	"chat.fork": {
		kind: "act",
		what: "Copy a chat (optionally through one message) into a new one.",
		fields: "sessionId, folder?, throughMessageId?, title?",
	},
	"chat.stop": {
		kind: "act",
		what: "Stop a chat's running turn.",
		fields: "runId, sessionId?, folder?",
	},
	"chat.compact": {
		kind: "act",
		what: "Summarise a chat's context to make room.",
		fields: "sessionId, folder?",
	},
	"chat.rewind": {
		kind: "act",
		what: "Drop a chat's messages from one message on.",
		fields: "sessionId, messageId, folder?",
	},
	"chat.permission": {
		kind: "act",
		what: "Make a chat's permissions stricter (review, sandbox or allowlist).",
		fields: "sessionId, permissionMode, folder?",
	},
	"chat.usage": {
		kind: "read",
		what: "How full a chat's context is.",
		fields: "sessionId, folder?",
	},
	"chat.models": {
		kind: "read",
		what: "The models a chat can use: the ids every model field takes.",
	},
	"chat.preferences": {
		kind: "act",
		what: "Set one chat's model or effort.",
		fields: "sessionId, model? (an id from chat.models), effort?, folder?",
	},
	"chat.setDefaults": {
		kind: "act",
		what: "The model and effort new chats start on. Send only what changes.",
		fields: "model? (an id from chat.models), effort?",
	},
	"library.slack.state": {
		kind: "read",
		what: "Slack: linked or not, and its settings (notifications, quiet hours, approvals, where chats start, model, effort).",
	},
	"library.slack.setPrefs": {
		kind: "act",
		what: "Change Slack settings, such as the model and effort Slack chats run on. Send only what changes; the rest stay as they are.",
		fields:
			'model? (an id from chat.models; "" for the usual one), effort? ("" | none | low | medium | high | xhigh | max), notify?, onlyWhenAway?, quiet?, approvals?, remoteControl?, startWhere?',
	},
	"account.setThemeColours": {
		kind: "act",
		what: "The app's theme colours. Send only what changes.",
		fields: "accent?, grey?",
	},
	"account.provider.save": {
		kind: "act",
		what: "Where models come from (Databricks, an OpenAI-compatible server or a local one). Send only what changes; the stored key is kept.",
		fields:
			"provider?, databricksHost?, databricksAuth?, databricksCliProfile?, baseUrl?, localServer?, allowExternal?",
	},
	"workspace.archive": {
		kind: "act",
		what: "Archive or unarchive chats (they leave the main list).",
		fields: "sessionIds (list), archived (true | false)",
	},
	"workspace.pin": {
		kind: "act",
		what: "Pin or unpin a chat.",
		fields: "sessionId, pinned",
	},
	"workspace.moveChats": {
		kind: "act",
		what: "File chats in one of a project's sidebar folders (omit folderId for none).",
		fields: "city (the project key from workspace.list), sessionIds, folderId?",
	},
	"workspace.createFolder": {
		kind: "act",
		what: "Make a sidebar folder in a project.",
		fields: "city, name, parentId?",
	},
	"workspace.delete": {
		kind: "act",
		what: "Delete a chat and its child chats.",
		fields: "sessionId, folder?",
	},
	"orchestrations.list": {
		kind: "read",
		what: "Orchestrations and their steps.",
		fields: "folder?",
	},
	"orchestrations.start": {
		kind: "act",
		what: "Start an orchestration: a plan run as several chats.",
		fields:
			"objective, folder?, and what the Orchestrations page asks for (the call says what is missing)",
	},
	"orchestrations.tell": {
		kind: "act",
		what: "Tell one step of an orchestration something (through its orchestrator).",
		fields: "id, sessionId (the step), text, folder?",
	},
	"orchestrations.step": {
		kind: "act",
		what: "Finish, accept, nudge, restart or retry a step.",
		fields: "id, sessionId, action, model?, folder?",
	},
	"orchestrations.stop": {
		kind: "act",
		what: "Stop an orchestration, keeping its steps' work.",
		fields: "id, folder?",
	},
	"scheduled.snapshot": {
		kind: "read",
		what: "Scheduled tasks, their settings and runs.",
		fields: "history?",
	},
	"scheduled.save": {
		kind: "act",
		what: "Make or change a scheduled task. To change one, send form with its id and only the fields that change; the rest stay as they are.",
		fields:
			"form (as scheduled.snapshot shows a task; for a change: id plus what changes)",
	},
	"scheduled.runNow": {
		kind: "act",
		what: "Run a scheduled task now.",
		fields: "id",
	},
	"scheduled.setEnabled": {
		kind: "act",
		what: "Turn a scheduled task on or off.",
		fields: "id, enabled",
	},
	"scheduled.remove": {
		kind: "act",
		what: "Delete a scheduled task.",
		fields: "id",
	},
	"library.data": {
		kind: "read",
		what: "One Library section: usage and spend, skills, connectors, memory, agents, artifacts and the rest.",
		fields: "section (the call lists them), refresh?",
	},
	"account.workingRuns": {
		kind: "read",
		what: "How many chats are working now.",
	},
	"account.status": {
		kind: "read",
		what: "Whether the person is signed in, the provider, limits and version.",
	},
	"headquarters.attention": {
		kind: "read",
		what: "How many approvals wait on the person.",
	},
	"app.info": { kind: "read", what: "The app's version and edition." },
	"app.folders": {
		kind: "read",
		what: "The projects (folders) HitchQuill works in.",
	},
};

/** The person's own, whatever the request is called. */
const REFUSED = [
	// Answers meant for the person: the agent answering them defeats asking.
	/\.(decide|answer|askRetry|askCancel|approve|deny)$/,
	/^account\.remote\.denyPairing$/,
	// A secret typed as text would pass through the model.
	/^library\.(setMcpToken|signinToken)$/,
	// Callbacks and streams, not things a person does.
	/^probe\./,
	/^connectors\.oauthComplete$/,
	/^chat\.handoff\.import$/,
	/\.follow(Events)?$/,
];

/** A request that may change a sign-in may not carry a token from the
 * chat: the person pastes it in Library themselves. */
function typesToken(name: string, args: Record<string, unknown>): boolean {
	return name === "library.signinEdit" && args.token !== undefined;
}

/** Asked every time, even in a chat that may otherwise act freely. */
const ALWAYS_ASK = [
	/^account\.(quit|restartDaemons|signOut|remote\.)/,
	/^app\.update\.(install|restart)$/,
	/^admin\.call$/,
	/^library\.(trustSkill|signOut|signinRemove|shareTerminal)$/,
	/^library\.slack\.unlink$/,
	/^account\.provider\.save$/,
];

/** These end the run that asked, so they happen once its answer is sent. */
const AFTER_ANSWER = new Set([
	"account.quit",
	"app.update.restart",
	"account.restartDaemons",
]);

/** The last part of a request's name that means it only reads. */
const READS =
	/\.(get|list|snapshot|status|data|models|modelEfforts|settings|skills|usage|older|summary|repositories|world|districts|attention|routes|look|templates|workers|worker|diff|pipeline|ciJob|deliverable|processOutput|preferences|searchHistory|syncStatus|artifactVersions|info|folders|defaults|chats|cloudLog|cloudTask|view|memoryUrl|jiraSearch|jiraSprints|jiraLoad|workingRuns|nextPrompt|askDetail|export|memoryOpenOwn|taskDetail|state|connection|mine)$/;

/** Modes that let a chat act without asking: choosing one always asks. */
const FREE_MODES = new Set(["unrestricted", "bypass"]);

export function kindOf(name: string): ActionKind {
	if (DESCRIBED[name]) return DESCRIBED[name].kind;
	if (REFUSED.some((pattern) => pattern.test(name))) return "refused";
	return READS.test(name) ? "read" : "act";
}

/** Whether the person is asked even in a chat that may act freely. */
export function alwaysAsks(
	name: string,
	args: Record<string, unknown>,
): boolean {
	if (ALWAYS_ASK.some((pattern) => pattern.test(name))) return true;
	const raises = (value: unknown): boolean =>
		typeof value === "string" && FREE_MODES.has(value);
	return (
		raises(args.permissionMode) ||
		raises(args.mode) ||
		raises(args.defaultPermissionMode)
	);
}

/** The names a plain approval line uses, asked of the app's own requests
 * and given up on after a few seconds. */
function namesFor(handlers: Handlers, context: HostContext): PlainNames {
	const ask = async (name: string, input: Record<string, unknown>) => {
		const handler = handlers[name];
		if (!handler) return undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return (await Promise.race([
				Promise.resolve(handler.run(handler.check(input) as never, context)),
				new Promise((resolve) => {
					timer = setTimeout(() => resolve(undefined), 4_000);
				}),
			])) as Record<string, unknown> | undefined;
		} catch {
			return undefined;
		} finally {
			clearTimeout(timer);
		}
	};
	const named = (list: unknown, id: string, keys: string[]) => {
		if (!Array.isArray(list)) return undefined;
		const item = list.find(
			(entry) =>
				entry &&
				typeof entry === "object" &&
				(entry as { id?: unknown }).id === id,
		) as Record<string, unknown> | undefined;
		for (const key of keys)
			if (typeof item?.[key] === "string" && item[key])
				return String(item[key]);
		return undefined;
	};
	return {
		chat: async (sessionId, folder) => {
			const answer = await ask("workspace.summary", {
				sessionId,
				...(folder ? { folder } : {}),
			});
			return typeof answer?.title === "string" ? answer.title : undefined;
		},
		task: async (id) =>
			named((await ask("scheduled.snapshot", {}))?.tasks, id, ["name"]),
		orchestration: async (id, folder) => {
			const answer = await ask("orchestrations.list", folder ? { folder } : {});
			return named(answer?.items ?? answer?.orchestrations, id, [
				"title",
				"objective",
			]);
		},
	};
}

/** The catalogue the agent reads: described requests first, then the rest. */
export function listText(
	handlers: Handlers,
	query: string | undefined,
	chat: { sessionId: string; folder?: string },
): string {
	const names = [
		...Object.keys(DESCRIBED),
		...Object.keys(handlers)
			.filter((name) => !DESCRIBED[name])
			.sort(),
	];
	const needle = query?.toLowerCase();
	const lines: string[] = [];
	// The rest by area, names only, unless a query asks for them: the whole
	// catalogue one per line is too long to read at once.
	const others = new Map<string, string[]>();
	for (const name of names) {
		const kind = kindOf(name);
		if (kind === "refused") continue;
		const described = DESCRIBED[name];
		const line = described
			? `${name} [${kind}] ${described.what}${described.fields ? ` Fields: ${described.fields}.` : ""}`
			: `${name} [${kind}]`;
		if (needle && !line.toLowerCase().includes(needle)) continue;
		if (!needle && !described) {
			const area = name.split(".")[0] ?? name;
			others.set(area, [...(others.get(area) ?? []), `${name} [${kind}]`]);
			continue;
		}
		lines.push(line);
	}
	if (others.size)
		lines.push(
			"",
			"Everything else, by area (list with a query, such as the area's name, for one area):",
			...[...others].map(([area, items]) => `${area}: ${items.join(", ")}`),
		);
	return [
		`This chat: sessionId ${chat.sessionId}${chat.folder ? `, folder ${chat.folder}` : " (Personal)"}.`,
		`What is going on (running, waiting, finished, failed): call with action "call" and request "${OVERVIEW}".`,
		"Call with action \"call\", request and args. [read] runs at once; [act] asks the user first unless this chat may act freely (raising permissions, quitting, restarting, signing out, admin and remote control always ask). A request named without a description takes the fields the window sends; a call without them says which are missing. Folders: omit for Personal, else the project's folder path. Not listed: answering approvals or questions meant for the user, and typing tokens (sign-ins open in the user's browser instead).",
		"",
		...(lines.length ? lines : ["Nothing matches; list without a query."]),
	].join("\n");
}

type Chat = {
	id: string;
	title: string;
	city: string;
	folder: string;
	status: string;
	ask?: string;
	error?: string;
	needsAction?: boolean;
	activityAt: string;
	parentSessionId?: string;
	sideChat?: boolean;
	pendingApprovals?: number;
	preview?: string;
};

type Listing = {
	cities?: Array<{
		key: string;
		name: string;
		folder: string;
		personal?: boolean;
	}>;
	chats?: Chat[];
	archived?: string[];
};

function ago(iso: string | undefined, now: number): string {
	const at = iso ? Date.parse(iso) : Number.NaN;
	if (!Number.isFinite(at)) return "";
	const minutes = Math.max(0, Math.round((now - at) / 60_000));
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 48) return `${hours}h ago`;
	return `${Math.round(hours / 24)}d ago`;
}

const RUNNING = /^(running|queued|starting|compacting|streaming)$/;
const FAILED = /^(failed|error|cancelled|interrupted|timed_out)$/;

/** What the overview says, from the Workspace's own list and the rest. */
export function overviewText(
	listing: Listing,
	extra: {
		scheduled?: unknown;
		orchestrations?: unknown;
		working?: number;
		/** The chat asking: not listed. */
		self?: string;
	},
	limit = 8,
	now = Date.now(),
): string {
	const cities = new Map(
		(listing.cities ?? []).map((city) => [city.key, city]),
	);
	const archived = new Set(listing.archived ?? []);
	// Archived chats (Slack's own among them) are out of the person's list,
	// so out of this too, unless they wait on the person.
	const chats = (listing.chats ?? []).filter(
		(chat) =>
			!chat.sideChat &&
			chat.id !== extra.self &&
			(!archived.has(chat.id) ||
				chat.needsAction ||
				(chat.pendingApprovals ?? 0) > 0),
	);
	const line = (chat: Chat) => {
		const city = cities.get(chat.city);
		const where = city?.personal ? "Personal" : (city?.name ?? chat.city);
		const bits = [
			`"${chat.title || "Untitled"}"`,
			where,
			ago(chat.activityAt, now),
			chat.ask ? `asks: ${chat.ask.slice(0, 160)}` : "",
			chat.pendingApprovals
				? `${chat.pendingApprovals} approval(s) waiting`
				: "",
			chat.error ? `error: ${chat.error.slice(0, 160)}` : "",
			`id ${chat.id}`,
			city && !city.personal ? `folder ${chat.folder}` : "",
		].filter(Boolean);
		return `- ${bits.join(" · ")}`;
	};
	const recent = (list: Chat[]) =>
		[...list]
			.sort((a, b) => Date.parse(b.activityAt) - Date.parse(a.activityAt))
			.slice(0, limit);
	const waiting = chats.filter(
		(chat) => chat.needsAction || (chat.pendingApprovals ?? 0) > 0,
	);
	const running = chats.filter(
		(chat) => RUNNING.test(chat.status) && !waiting.includes(chat),
	);
	const failed = chats.filter(
		(chat) =>
			FAILED.test(chat.status) &&
			!archived.has(chat.id) &&
			now - Date.parse(chat.activityAt) < 7 * 86_400_000,
	);
	const done = chats.filter(
		(chat) =>
			!waiting.includes(chat) &&
			!running.includes(chat) &&
			!failed.includes(chat) &&
			now - Date.parse(chat.activityAt) < 2 * 86_400_000,
	);
	const section = (title: string, list: Chat[]) =>
		list.length
			? [`${title} (${list.length}):`, ...recent(list).map(line)]
			: [`${title}: none.`];
	const out = [
		`Projects: ${[...cities.values()].map((city) => (city.personal ? "Personal" : `${city.name} (folder ${city.folder})`)).join(", ") || "none"}.`,
		...(extra.working !== undefined ? [`Working now: ${extra.working}.`] : []),
		"",
		...section("Waiting on the user", waiting),
		"",
		...section("Running", running),
		"",
		...section("Failed in the last week", failed),
		"",
		...section("Finished or idle in the last two days", done),
	];
	const tasks = (extra.scheduled as { tasks?: unknown[] } | undefined)?.tasks;
	if (Array.isArray(tasks) && tasks.length) {
		out.push("", `Scheduled tasks (${tasks.length}):`);
		for (const task of tasks.slice(0, 20) as Array<Record<string, unknown>>) {
			const last = (task.lastRun ?? task.last ?? {}) as Record<string, unknown>;
			out.push(
				`- "${String(task.name ?? "Untitled")}"${task.enabled === false ? " (off)" : ""}${task.when ? ` · ${String(task.when)}` : ""}${last.status ? ` · last: ${String(last.status)} ${ago(String(last.finishedAt ?? last.startedAt ?? ""), now)}` : ""}${task.next ? ` · next ${String(task.next)}` : ""} · id ${String(task.id ?? "")}`,
			);
			if (typeof last.result === "string" && last.result.trim())
				out.push(
					`  answered: ${last.result.trim().replace(/\s+/g, " ").slice(0, 240)}`,
				);
		}
	}
	const items = (extra.orchestrations as { items?: unknown[] } | undefined)
		?.items;
	if (Array.isArray(items) && items.length) {
		out.push("", `Orchestrations (${items.length}):`);
		for (const item of items.slice(0, 10) as Array<Record<string, unknown>>)
			out.push(
				`- "${String(item.title ?? item.objective ?? "Untitled")}" · ${String(item.status ?? item.state ?? "")} · id ${String(item.id ?? "")}`,
			);
	}
	return out.join("\n");
}

/** One request from the agent, as the daemon's event carries it. */
export type AppActionEvent = {
	type: "app_action_request";
	requestId: string;
	phase: "list" | "check" | "run";
	name?: string;
	args?: Record<string, unknown>;
	query?: string;
	readOnly?: boolean;
};

const MAX_ANSWER = 24_000;

function cut(text: string): string {
	const masked = maskSecrets(text);
	return masked.length > MAX_ANSWER
		? `${masked.slice(0, MAX_ANSWER)}\n… (cut here; ask for less)`
		: masked;
}

/** The answer to one phase, as text for the model. Never throws. */
export async function answerAppAction(
	handlers: Handlers,
	context: HostContext,
	event: AppActionEvent,
	chat: { sessionId: string; folder?: string },
): Promise<string> {
	try {
		if (event.phase === "list") return listText(handlers, event.query, chat);
		const name = event.name ?? "";
		const args = event.args ?? {};
		const known =
			Boolean(handlers[name]) || name === OVERVIEW || name === START_CHAT;
		if (event.phase === "check") {
			if (!known)
				return JSON.stringify({
					error: `No request ${name}. List them with action "list".`,
				});
			const kind = typesToken(name, args) ? "refused" : kindOf(name);
			if (kind === "refused")
				return JSON.stringify({
					kind,
					error: `${name} is not the agent's: approvals and questions meant for the user are theirs to answer, and tokens are never typed through a chat. Ask them.`,
				});
			if (event.readOnly && kind === "act")
				return JSON.stringify({
					kind: "refused",
					error: `${name} changes something, and this chat is in a read-only mode.`,
				});
			// Fields checked before the person is asked: approving a call that
			// cannot run only to see it refused helps nobody.
			const own = handlers[name];
			if (own)
				try {
					own.check(args);
				} catch (error) {
					if (error instanceof RequestError)
						return JSON.stringify({
							kind: "refused",
							error: `${name} was not sent: ${error.message}. Pass its fields in args, as an object${Object.keys(args).length ? "" : " (this call had none)"}.`,
						});
					throw error;
				}
			return JSON.stringify({
				kind,
				summary: await plainAsk(
					name,
					args,
					namesFor(handlers, context),
					DESCRIBED[name]?.what,
				),
				...(kind === "act" && alwaysAsks(name, args)
					? { alwaysAsk: true }
					: {}),
			});
		}
		// Run: checked again here, so nothing but the check's verdict runs.
		if (!known || kindOf(name) === "refused" || typesToken(name, args))
			return `${name} was not run: it is not the agent's to do.`;
		if (name === OVERVIEW)
			return cut(await overview(handlers, context, args, chat.sessionId));
		if (name === START_CHAT)
			return cut(await startChat(handlers, context, args));
		const handler = handlers[name];
		if (!handler) return `No request ${name}.`;
		const params = handler.check(args);
		if (AFTER_ANSWER.has(name)) {
			setTimeout(() => {
				void Promise.resolve(handler.run(params as never, context)).catch(
					() => undefined,
				);
			}, 1_500);
			return `${name} runs in a moment; this chat's run ends with it.`;
		}
		const result = await handler.run(params as never, context);
		return cut(
			result === undefined ? "Done." : JSON.stringify(result, null, 1),
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return error instanceof RequestError
			? `The request was refused: ${message}`
			: `Could not do it: ${message}`;
	}
}

async function quietly(run: () => unknown): Promise<unknown> {
	try {
		return await run();
	} catch {
		return undefined;
	}
}

async function call(
	handlers: Handlers,
	context: HostContext,
	name: string,
	args: Record<string, unknown> = {},
): Promise<unknown> {
	const handler = handlers[name];
	if (!handler) throw new Error(`No request ${name}`);
	return handler.run(handler.check(args) as never, context);
}

/** What hitchquill.overview answers: the person's chats, tasks and
 * orchestrations right now. */
export async function overview(
	handlers: Handlers,
	context: HostContext,
	args: Record<string, unknown>,
	/** The chat asking, left out: it is the one reading this. */
	self?: string,
): Promise<string> {
	const limit =
		typeof args.limit === "number" && args.limit > 0
			? Math.min(30, Math.floor(args.limit))
			: 8;
	const [listing, scheduled, orchestrations, working] = await Promise.all([
		call(handlers, context, "workspace.list"),
		quietly(() => call(handlers, context, "scheduled.snapshot")),
		quietly(() => call(handlers, context, "orchestrations.list")),
		quietly(() => call(handlers, context, "account.workingRuns")),
	]);
	return overviewText(
		listing as Listing,
		{
			scheduled,
			orchestrations,
			working: (working as { count?: number } | undefined)?.count,
			...(self ? { self } : {}),
		},
		limit,
	);
}

async function startChat(
	handlers: Handlers,
	context: HostContext,
	args: Record<string, unknown>,
): Promise<string> {
	if (typeof args.prompt !== "string" || !args.prompt.trim())
		throw new RequestError("prompt is required");
	const folder =
		typeof args.folder === "string" && args.folder.trim()
			? args.folder.trim()
			: undefined;
	const session = (await call(handlers, context, "chat.create", {
		...(folder ? { folder } : {}),
		...(typeof args.title === "string" ? { title: args.title } : {}),
	})) as { id: string; title?: string };
	const sent = (await call(handlers, context, "chat.send", {
		...(folder ? { folder } : {}),
		sessionId: session.id,
		prompt: args.prompt,
		...(typeof args.model === "string" ? { model: args.model } : {}),
		...(typeof args.permissionMode === "string"
			? { permissionMode: args.permissionMode }
			: {}),
	})) as { runId?: string };
	return JSON.stringify({
		sessionId: session.id,
		title: session.title,
		runId: sent.runId,
		folder: folder ?? "Personal",
	});
}

/** ChatTask's list actions (archive, pin, folders): the sidebar's own state,
 * which this app keeps (workspace.ts). */
export async function answerChatListOp(
	handlers: Handlers,
	context: HostContext,
	event: { op: string; chatId: string; folder?: string },
): Promise<string> {
	try {
		switch (event.op) {
			case "archive":
			case "unarchive":
				await call(handlers, context, "workspace.archive", {
					sessionIds: [event.chatId],
					archived: event.op === "archive",
				});
				return `The chat is ${event.op === "archive" ? "archived" : "back in the list"}.`;
			case "pin":
			case "unpin":
				await call(handlers, context, "workspace.pin", {
					sessionId: event.chatId,
					pinned: event.op === "pin",
				});
				return `The chat is ${event.op === "pin" ? "pinned" : "unpinned"}.`;
			case "move_to_folder":
			case "remove_from_folder": {
				const listing = (await call(handlers, context, "workspace.list")) as {
					chats?: Array<{ id: string; city: string }>;
					folders?: Array<{ id: string; name: string; city: string }>;
				};
				const chat = listing.chats?.find((item) => item.id === event.chatId);
				if (!chat) return "That chat is not in the Workspace list.";
				let folderId: string | undefined;
				if (event.op === "move_to_folder") {
					const name = event.folder?.trim() ?? "";
					folderId = listing.folders?.find(
						(item) =>
							item.city === chat.city &&
							item.name.toLowerCase() === name.toLowerCase(),
					)?.id;
					if (!folderId) {
						const made = (await call(
							handlers,
							context,
							"workspace.createFolder",
							{
								city: chat.city,
								name,
							},
						)) as { folder?: { id: string }; error?: string };
						if (!made.folder)
							return made.error ?? "The folder could not be made.";
						folderId = made.folder.id;
					}
				}
				await call(handlers, context, "workspace.moveChats", {
					city: chat.city,
					sessionIds: [event.chatId],
					...(folderId ? { folderId } : {}),
				});
				return event.op === "move_to_folder"
					? `The chat is in the folder ${event.folder}.`
					: "The chat is out of its folder.";
			}
			default:
				return `${event.op} is not something this app keeps for a chat.`;
		}
	} catch (error) {
		return `Could not change the chat list: ${(error as Error).message}`;
	}
}

/** Watches the daemons' events (the host's "run" topic) and answers the
 * agent's app_action_request and app_chat_request events, once each. */
export class AppActions {
	private readonly answered = new Set<string>();

	constructor(
		private readonly handlers: Handlers,
		private readonly context: () => HostContext,
	) {}

	onRun(payload: Record<string, unknown>): void {
		const event = payload.event as
			| AppActionEvent
			| {
					type: "app_chat_request";
					requestId: string;
					op: string;
					chatId: string;
					folder?: string;
			  }
			| undefined;
		if (
			event?.type !== "app_action_request" &&
			event?.type !== "app_chat_request"
		)
			return;
		const sessionId = String(payload.sessionId ?? "");
		const runId = String(payload.runId ?? "");
		const folder =
			typeof payload.folder === "string" && payload.folder
				? payload.folder
				: undefined;
		const key = `${runId}:${event.requestId}`;
		if (!sessionId || !runId || this.answered.has(key)) return;
		this.answered.add(key);
		if (this.answered.size > 2_000)
			for (const old of [...this.answered].slice(0, 1_000))
				this.answered.delete(old);
		const context = this.context();
		const answer =
			event.type === "app_chat_request"
				? answerChatListOp(this.handlers, context, event)
				: answerAppAction(this.handlers, context, event, { sessionId, folder });
		void answer
			.then(async (text) =>
				(await context.client(folder)).answerAppView({
					sessionId,
					runId,
					requestId: event.requestId,
					text,
				}),
			)
			.catch((error: unknown) =>
				console.warn(
					`[app-actions] could not answer ${event.type}: ${(error as Error).message}`,
				),
			);
	}
}
