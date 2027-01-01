/**
 * This place's side of HitchQuill in Slack (control-plane slack-hub.ts).
 *
 * - Chat events (finished, failed, needs approval, a question, a plan) go to
 *   the team server, which decides from the person's Library → Slack settings
 *   and their admin's whether to message them, and how.
 * - While the person has approvals or remote control on, it asks the server
 *   for Slack's requests (a long poll) and does each with the same handlers a
 *   browser tab uses (`dispatchRemote`, "computer"), so Slack can never do
 *   more than a browser may: no standing approvals, no unrestricted chats.
 *
 * Off until the person links Slack: one small request every few minutes asks
 * whether they have.
 */
import { randomUUID } from "node:crypto";
import {
	createChatFolder,
	moveChatSession,
	readChatFolders,
} from "@shell/chatFolders";
import { overview } from "./app-actions.js";

/** The file a DM chat's messages carry: HitchQuill as it is right then. */
const OVERVIEW_FILE = "HitchQuill right now.md";

import { chatDefaults } from "./chat.js";
import { addRepository } from "./cloud-workspace.js";
import { serverFetch, signedIn } from "./library-server.js";
import { dispatchRemote } from "./remote.js";
import type { Handlers, HostContext } from "./types.js";

type Me = {
	available?: boolean;
	linked?: unknown;
	policy?: Record<string, boolean>;
	prefs?: {
		approvals?: boolean;
		remoteControl?: boolean;
		notify?: Record<string, boolean>;
		/** The model chats from Slack run on ("" or none: as new chats). */
		model?: string;
		/** Their effort, when the model takes one ("" or none: its own). */
		effort?: string;
	};
};

type Running = {
	folder?: string;
	runId: string;
	waiting: boolean;
	since: number;
	/** The approval it is waiting on, while it waits. */
	pending?: { requestId: string; summary: string };
};

export type SlackCommand = {
	id: string;
	kind: string;
	input: Record<string, unknown>;
};

type Kind = "done" | "error" | "approval" | "input" | "plan";

const PLACE_KEY = "slackPlaceId";
const CHECK_MS = 3 * 60_000;
/** How long one inbox request waits for something to do. */
const INBOX_WAIT_SECONDS = 10;
/** Less than this for an empty inbox means the server did not wait. */
const MIN_WAIT_MS = 5_000;
const RETRY_MS = 30_000;
/** After the server could not be asked about Slack (a blip, a sign-in being
 * renewed): asked again soon, not in CHECK_MS, which is longer than a
 * message from Slack waits (the server's SLACK_COMMAND_SECONDS). */
const STATE_RETRY_MS = 5_000;
/** How long one request from Slack may take here before it is answered as
 * failed, under the 90 s the server waits for it. */
const WORK_MS = 70_000;

/** What a chat event says in Slack, or nothing for events it doesn't tell. */
export function slackNotice(event: Record<string, unknown>):
	| {
			kind: Kind;
			text: string;
			approval?: { requestId: string; summary: string };
	  }
	| undefined {
	switch (event.type) {
		case "approval_request": {
			const command = [
				event.command,
				...(Array.isArray(event.args) ? event.args : []),
			]
				.filter((part) => typeof part === "string" && part)
				.join(" ");
			const reason = typeof event.reason === "string" ? event.reason : "";
			return {
				kind: "approval",
				text: "needs your approval.",
				...(typeof event.requestId === "string"
					? {
							approval: {
								requestId: event.requestId,
								summary: (command || reason).slice(0, 1200),
							},
						}
					: {}),
			};
		}
		case "clarification_request":
			return { kind: "input", text: "has a question for you." };
		case "plan_proposal":
			return { kind: "plan", text: "proposed a plan." };
		case "done":
			return event.cancelled ? undefined : { kind: "done", text: "finished." };
		case "error":
			return event.cancelled
				? undefined
				: {
						kind: "error",
						text: `stopped: ${String(event.message ?? "something went wrong").slice(0, 300)}`,
					};
		default:
			return undefined;
	}
}

/** The running chat a few words name: every word in its title, or the
 * title inside the words. */
export function matchChat<T extends { title: string }>(
	chats: T[],
	words: string,
): T | undefined {
	const want = words
		.toLowerCase()
		.replace(/[“”"']/g, "")
		.split(/\s+/)
		.filter((word) => word && !["the", "a", "chat", "one"].includes(word));
	if (!want.length) return undefined;
	const scored = chats
		.map((chat) => {
			const title = chat.title.toLowerCase();
			const hits = want.filter((word) => title.includes(word)).length;
			return { chat, hits };
		})
		.filter((entry) => entry.hits === want.length)
		.sort((a, b) => a.chat.title.length - b.chat.title.length);
	return scored[0]?.chat;
}

export type SlackBridgeOptions = {
	context: HostContext;
	handlers: Handlers;
	/** The app's window is in front (the person is at the computer). */
	focused: () => boolean;
	log?: (message: string) => void;
	/** Tests: the server, and time. */
	fetch?: <T>(
		path: string,
		init?: { method?: string; body?: unknown; timeoutMs?: number },
	) => Promise<T>;
	sleep?: (ms: number) => Promise<void>;
};

/** What a "say" answers when its chat is not here any more (the server then
 * starts a new one). Matched by the server: keep it in step with slack-hub.ts. */
export const CHAT_GONE = "That chat is not here any more";

export class SlackBridge {
	private me: Me | undefined;
	private checkedAt = 0;
	/** The last look at the Slack settings failed (not: not linked). */
	private stateFailed = false;
	/** Requests from Slack being done now: each on its own, so one that is
	 * slow does not hold up the next. */
	private readonly working = new Set<Promise<void>>();
	private stopped = false;
	private looping = false;
	private readonly running = new Map<string, Running>();
	private readonly titles = new Map<
		string,
		{ at: number; titles: Map<string, string> }
	>();

	constructor(private readonly options: SlackBridgeOptions) {}

	private get context() {
		return this.options.context;
	}

	private call<T>(
		path: string,
		init?: { method?: string; body?: unknown; timeoutMs?: number },
	) {
		return this.options.fetch
			? this.options.fetch<T>(path, init)
			: serverFetch<T>(this.context, path, init);
	}

	private sleep(ms: number) {
		return this.options.sleep
			? this.options.sleep(ms)
			: new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.());
	}

	placeId(): string {
		const saved = this.context.settings.get<string>(PLACE_KEY);
		if (typeof saved === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(saved))
			return saved;
		const made = randomUUID();
		void this.context.settings.set(PLACE_KEY, made);
		return made;
	}

	private place() {
		const environment = this.context.environment;
		return {
			placeId: this.placeId(),
			name:
				(environment?.name ?? "This computer").slice(0, 120) || "This computer",
			kind:
				environment?.kind === "cloud"
					? ("cloud" as const)
					: ("computer" as const),
		};
	}

	/** The person's Slack settings, looked at again every few minutes. */
	async state(force = false): Promise<Me | undefined> {
		if (!force && this.me && Date.now() - this.checkedAt < CHECK_MS)
			return this.me;
		this.checkedAt = Date.now();
		try {
			if (!this.options.fetch && !(await signedIn(this.context))) {
				this.me = undefined;
				this.stateFailed = false;
				return undefined;
			}
			this.me = await this.call<Me>("/v1/slack/me");
			this.stateFailed = false;
		} catch (error) {
			if (!this.stateFailed)
				this.options.log?.(`slack settings: ${(error as Error).message}`);
			this.me = undefined;
			this.stateFailed = true;
			// Looked at again on the next turn of the loop.
			this.checkedAt = 0;
		}
		return this.me;
	}

	private linked(me: Me | undefined): me is Me {
		return Boolean(me?.available && me.linked);
	}

	/** Starts asking for Slack's requests; keeps going until stop(). */
	start(): void {
		this.stopped = false;
		if (this.looping) return;
		this.looping = true;
		void this.loop().finally(() => {
			this.looping = false;
		});
	}

	stop(): void {
		this.stopped = true;
	}

	private async loop(): Promise<void> {
		while (!this.stopped) {
			const me = await this.state();
			const wanted =
				this.linked(me) &&
				((me.policy?.approvals && me.prefs?.approvals) ||
					(me.policy?.remoteControl && me.prefs?.remoteControl));
			if (!wanted) {
				await this.sleep(this.stateFailed ? STATE_RETRY_MS : CHECK_MS);
				continue;
			}
			const asked = Date.now();
			try {
				const { commands } = await this.call<{ commands: SlackCommand[] }>(
					"/v1/slack/inbox",
					{
						method: "POST",
						// Under the 15 s the gateway in front of a server may allow
						// a request: a longer wait comes back as a 504.
						body: { ...this.place(), waitSeconds: INBOX_WAIT_SECONDS },
						timeoutMs: 30_000,
					},
				);
				for (const command of commands ?? []) {
					const doing = this.work(command).finally(() =>
						this.working.delete(doing),
					);
					this.working.add(doing);
				}
				// The server waits for something to do; one that answers an empty
				// inbox at once must not be asked again straight away.
				if (!commands?.length && Date.now() - asked < MIN_WAIT_MS)
					await this.sleep(MIN_WAIT_MS);
			} catch (error) {
				this.options.log?.(`slack inbox: ${(error as Error).message}`);
				await this.sleep(RETRY_MS);
			}
		}
	}

	/** Does one request from Slack and tells the server how it went. */
	async work(command: SlackCommand): Promise<void> {
		let answer: {
			ok: boolean;
			result?: Record<string, unknown>;
			error?: string;
		};
		const started = Date.now();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const tooLong = new Promise<never>((_, reject) => {
				timer = setTimeout(
					() =>
						reject(
							new Error(
								"HitchQuill on this computer took too long with this. Try again in a moment.",
							),
						),
					WORK_MS,
				);
				timer.unref?.();
			});
			answer = {
				ok: true,
				result: await Promise.race([this.run(command), tooLong]),
			};
		} catch (error) {
			answer = { ok: false, error: (error as Error).message.slice(0, 900) };
		} finally {
			if (timer) clearTimeout(timer);
		}
		const took = Date.now() - started;
		if (!answer.ok || took > 10_000)
			this.options.log?.(
				`slack ${command.kind}: ${answer.ok ? "done" : `failed: ${answer.error}`} in ${Math.round(took / 1000)}s`,
			);
		await this.call(`/v1/slack/inbox/${command.id}`, {
			method: "POST",
			body: answer,
		}).catch((error) =>
			this.options.log?.(`slack answer: ${(error as Error).message}`),
		);
	}

	private async request(kind: string, params: Record<string, unknown>) {
		const answer = await dispatchRemote(
			this.options.handlers,
			{ kind, ...params },
			this.context,
		);
		if (!answer.ok) throw new Error(answer.error);
		return answer.result;
	}

	/** The person's HitchQuill as it is now, attached to a DM chat's message
	 * as a file: the message stays what they wrote. */
	private async overviewFile(
		instructions = "",
		self?: string,
	): Promise<Array<{ name: string; content: string }>> {
		const now = await overview(
			this.options.handlers,
			this.context,
			{},
			self,
		).catch((error) => `(It could not be read: ${String(error)})`);
		return [
			{
				name: OVERVIEW_FILE,
				content: [
					instructions.trim().slice(0, 4_000),
					"What HitchQuill shows right now, read when this message came in. Answer from this; look further with hitchquill_app.",
					now.slice(0, 12_000),
				]
					.filter(Boolean)
					.join("\n\n"),
			},
		];
	}

	private async titleOf(folder: string | undefined, sessionId: string) {
		const key = folder ?? "";
		const cached = this.titles.get(key);
		if (
			cached &&
			Date.now() - cached.at < 60_000 &&
			cached.titles.has(sessionId)
		)
			return cached.titles.get(sessionId) ?? "";
		try {
			const list = (await this.request(
				"chat.list",
				folder ? { folder } : {},
			)) as Array<{
				id?: string;
				title?: string;
			}>;
			const titles = new Map(
				(Array.isArray(list) ? list : []).flatMap((chat) =>
					chat.id ? [[chat.id, chat.title ?? ""] as [string, string]] : [],
				),
			);
			this.titles.set(key, { at: Date.now(), titles });
			return titles.get(sessionId) ?? "";
		} catch {
			return "";
		}
	}

	private async runningChats() {
		return Promise.all(
			[...this.running].map(async ([sessionId, run]) => ({
				sessionId,
				...run,
				title: (await this.titleOf(run.folder, sessionId)) || "A chat",
			})),
		);
	}

	/** The model a chat started from Slack runs on: the person's default, or
	 * the provider's first model. Without one the daemon asks for a model
	 * called "default", which no provider has. */
	/** The model and effort Library → Slack chose for chats from Slack, when
	 * this computer has that model. */
	private async slackChoice(): Promise<{ model?: string; effort?: string }> {
		// Fresh: a model just picked in Library applies to the next message.
		const prefs = (await this.state(true))?.prefs;
		const model = prefs?.model?.trim();
		if (!model) return {};
		const models = (await this.request("chat.models", {}).catch(
			() => [],
		)) as Array<{ id?: string }>;
		if (!models.some((entry) => entry.id === model)) return {};
		const effort = prefs?.effort?.trim();
		return { model, ...(effort && model !== "auto" ? { effort } : {}) };
	}

	private async startModel(): Promise<string | undefined> {
		const saved = chatDefaults(this.context).model;
		if (saved) return saved;
		const models = (await this.request("chat.models", {}).catch(
			() => [],
		)) as Array<{ id?: string }>;
		return models.find((model) => model.id && model.id !== "auto")?.id;
	}

	/** The model a chat's last turn ran on, so a message from Slack goes on
	 * with it. */
	private async modelOf(
		folder: string | undefined,
		sessionId: string,
	): Promise<string | undefined> {
		const client = await this.context.client(folder).catch(() => undefined);
		const session = (await client
			?.getSession(sessionId)
			.catch(() => undefined)) as
			| { messages?: Array<Record<string, unknown>> }
			| undefined;
		for (const message of [...(session?.messages ?? [])].reverse()) {
			const model = (message.metadata as Record<string, unknown> | undefined)
				?.model;
			if (message.role === "user" && typeof model === "string" && model)
				return model;
		}
		return undefined;
	}

	/** A finished chat's last answer, for a thread it was asked for in. */
	private async answerOf(
		folder: string | undefined,
		sessionId: string,
	): Promise<string | undefined> {
		const client = await this.context.client(folder).catch(() => undefined);
		const session = (await client
			?.getSession(sessionId)
			.catch(() => undefined)) as
			| { messages?: Array<Record<string, unknown>> }
			| undefined;
		const last = [...(session?.messages ?? [])]
			.reverse()
			.find(
				(message) =>
					message.role === "assistant" &&
					!message.toolRequest &&
					typeof message.content === "string" &&
					message.content.trim() &&
					!(message.metadata as Record<string, unknown> | undefined)
						?.reasoning &&
					!(message.metadata as Record<string, unknown> | undefined)?.partial,
			);
		const text = typeof last?.content === "string" ? last.content.trim() : "";
		return text ? text.slice(0, 3500) : undefined;
	}

	private async folderNamed(words: string) {
		const folders = (await this.context.folders()) ?? [];
		const want = words.trim().toLowerCase();
		if (!want || /^(personal|no project|home|none)$/.test(want))
			return folders.find((folder) => folder.home);
		const base = (folder: { path: string; name: string }) =>
			[folder.name, folder.path.split("/").at(-1) ?? ""].map((name) =>
				name.toLowerCase(),
			);
		return (
			folders.find((folder) => base(folder).includes(want)) ??
			folders.find((folder) =>
				base(folder).some((name) => name.includes(want)),
			) ??
			folders.find((folder) =>
				base(folder).some((name) => name.length > 2 && want.includes(name)),
			)
		);
	}

	private async run(command: SlackCommand): Promise<Record<string, unknown>> {
		const input = command.input;
		const text = (key: string) =>
			typeof input[key] === "string" ? String(input[key]) : "";
		const where = text("folder") ? { folder: text("folder") } : {};
		switch (command.kind) {
			case "status": {
				const chats = await this.runningChats();
				const folders = await this.context.folders();
				const nameOf = (folder?: string) =>
					folders.find((entry) => entry.path === folder)?.name ?? "";
				return {
					chats: chats.map((chat) => ({
						title: chat.title,
						folder: nameOf(chat.folder),
						state: chat.waiting ? "needs you" : "working",
					})),
				};
			}
			case "stop": {
				const chat = matchChat(await this.runningChats(), text("chat"));
				if (!chat)
					throw new Error(`Nothing called “${text("chat")}” is running here`);
				await this.request("chat.stop", {
					...(chat.folder ? { folder: chat.folder } : {}),
					sessionId: chat.sessionId,
					runId: chat.runId,
				});
				return { title: chat.title };
			}
			case "decide": {
				const decision = text("decision") === "approve" ? "approve" : "deny";
				if (text("requestId")) {
					await this.request("chat.decide", {
						...where,
						sessionId: text("sessionId"),
						runId: text("runId"),
						requestId: text("requestId"),
						decision,
					});
					return {};
				}
				// Typed in Slack: the approval the words (or the thread) point at.
				const waiting = (await this.runningChats()).filter(
					(chat) =>
						chat.pending &&
						(!text("sessionId") || chat.sessionId === text("sessionId")),
				);
				const chat = text("chat")
					? matchChat(waiting, text("chat"))
					: waiting.length === 1
						? waiting[0]
						: undefined;
				if (!chat?.pending) {
					if (!waiting.length) return { none: true };
					if (text("chat"))
						throw new Error(
							`Nothing called “${text("chat")}” is waiting for an approval here`,
						);
					throw new Error(
						`${waiting.length} chats are waiting: ${waiting
							.slice(0, 5)
							.map((entry) => `“${entry.title}”`)
							.join(
								", ",
							)}. Say which, like \`approve ${waiting[0]?.title.split(/\s+/).slice(0, 2).join(" ")}\``,
					);
				}
				await this.request("chat.decide", {
					...(chat.folder ? { folder: chat.folder } : {}),
					sessionId: chat.sessionId,
					runId: chat.runId,
					requestId: chat.pending.requestId,
					decision,
				});
				const run = this.running.get(chat.sessionId);
				if (run) run.pending = undefined;
				return { title: chat.title, summary: chat.pending.summary };
			}
			case "say": {
				// The server may know the chat's folder by its name (as a start
				// reported it), not its path: either finds it here.
				const named = text("folder")
					? await this.folderNamed(text("folder"))
					: undefined;
				const folders = await this.context.folders();
				const folder =
					folders.find((entry) => entry.path === text("folder")) ?? named;
				const at = folder && !folder.home ? { folder: folder.path } : {};
				// Gone (deleted here): the server starts a new chat for it. Only
				// then; a chat that is here but failed keeps its place.
				const here = await this.request("chat.get", {
					...at,
					sessionId: text("sessionId"),
				}).catch(() => undefined);
				if (here === null) throw new Error(CHAT_GONE);
				const chosen = await this.slackChoice();
				const model =
					chosen.model ??
					(await this.modelOf(at.folder, text("sessionId"))) ??
					(await this.startModel());
				await this.request("chat.send", {
					...at,
					sessionId: text("sessionId"),
					prompt: text("text"),
					...(command.input.dmChat === true
						? { files: await this.overviewFile("", text("sessionId")) }
						: {}),
					...(model ? { model } : {}),
					...(chosen.effort ? { effort: chosen.effort } : {}),
				});
				// Back in its "From Slack" folder, which keeps it out of the list,
				// should that folder have been deleted or the chat moved out (or
				// it was made before chats from Slack were filed there).
				const root = (folder ?? folders.find((entry) => entry.home))?.path;
				if (root) fileSlackChat(root, text("sessionId"), this.options.log);
				return {
					title: await this.titleOf(at.folder, text("sessionId")),
				};
			}
			case "start": {
				// Asked in a channel, the project an MR's link names is only a
				// guess: without one of that name the chat starts in Personal.
				// In a cloud workspace, the repository of a merge request in the
				// thread is cloned when it isn't there yet, so the chat has its
				// code and its skills.
				const cloned =
					this.context.cloud && text("repository")
						? await addRepository(this.context, text("repository")).catch(
								(error: unknown) => {
									this.options.log?.(
										`slack: couldn't clone ${text("repository")}: ${String(error)}`,
									);
									return undefined;
								},
							)
						: undefined;
				const folder =
					(cloned
						? (await this.context.folders()).find(
								(item) => item.path === cloned.folder,
							)
						: undefined) ??
					(await this.folderNamed(text("folder"))) ??
					(command.input.orHome === true
						? await this.folderNamed("personal")
						: undefined);
				if (!folder)
					throw new Error(`No project here is called “${text("folder")}”`);
				const at = folder.home ? {} : { folder: folder.path };
				const prompt = text("prompt");
				const title = (text("title") || prompt).slice(0, 80);
				// The person's DM chat: what HitchQuill shows right now comes with
				// each message, so its answer is the real state, not a guess.
				const files =
					command.input.keepTitle === true
						? await this.overviewFile(text("instructions"))
						: [];
				const session = (await this.request("chat.create", {
					...at,
					title,
				})) as { id?: string };
				if (!session?.id) throw new Error("The chat couldn't be made");
				const chosen = await this.slackChoice();
				const model = chosen.model ?? (await this.startModel());
				try {
					await this.request("chat.send", {
						...at,
						sessionId: session.id,
						prompt,
						...(files.length ? { files } : {}),
						...(model ? { model } : {}),
						...(chosen.effort ? { effort: chosen.effort } : {}),
					});
				} catch (error) {
					// Nothing was said in it: an empty chat left in the list helps no
					// one, and Slack is told why.
					await this.request("chat.delete", {
						...at,
						sessionId: session.id,
					}).catch(() => undefined);
					throw error;
				}
				// Out of the way of the person's own chats: its own folder, whose
				// chats archive themselves an hour after a conversation goes quiet (workspace.ts).
				if (command.input.asked === true && folder.path)
					fileSlackChat(folder.path, session.id, this.options.log);
				// Named by the model from what was asked and the thread, as a chat
				// started here is: a few words like "approve it" say little.
				// The person's own chat in their DMs keeps the name it was given.
				if (command.input.asked === true && command.input.keepTitle !== true)
					void this.request("chat.autoTitle", {
						...at,
						sessionId: session.id,
						prompt: prompt.slice(0, 20_000),
					}).catch(() => undefined);
				return {
					sessionId: session.id,
					title,
					folder: folder.home ? "Personal" : folder.name,
					// Where it is here, for a later message to the chat.
					...(folder.home ? {} : { path: folder.path }),
				};
			}
			default:
				throw new Error("This copy of HitchQuill doesn't know that request");
		}
	}

	/** Every `run` message the host sends: keeps track of running chats and
	 * tells the server what the person may want to hear about. */
	onRun(payload: Record<string, unknown>): void {
		const sessionId =
			typeof payload.sessionId === "string" ? payload.sessionId : "";
		const runId = typeof payload.runId === "string" ? payload.runId : "";
		if (!sessionId) return;
		const folder =
			typeof payload.folder === "string" ? payload.folder : undefined;
		if (payload.child) return;
		if (payload.end) {
			if (this.running.get(sessionId)?.runId === runId)
				this.running.delete(sessionId);
			if (typeof payload.error === "string")
				void this.notify(
					{ type: "error", message: payload.error },
					{ sessionId, runId, folder },
				);
			return;
		}
		const event =
			payload.event && typeof payload.event === "object"
				? (payload.event as Record<string, unknown>)
				: undefined;
		if (!event) return;
		const current = this.running.get(sessionId);
		if (runId && (!current || current.runId !== runId))
			this.running.set(sessionId, {
				runId,
				...(folder ? { folder } : {}),
				waiting: false,
				since: Date.now(),
			});
		const run = this.running.get(sessionId);
		if (
			run &&
			(event.type === "approval_request" ||
				event.type === "clarification_request")
		)
			run.waiting = true;
		if (run && event.type === "approval_request") {
			const notice = slackNotice(event);
			if (notice?.approval) run.pending = notice.approval;
		}
		if (
			run &&
			(event.type === "approval" || event.type === "clarification_response")
		) {
			run.waiting = false;
			run.pending = undefined;
		}
		if (event.type === "done" || event.type === "error")
			this.running.delete(sessionId);
		if (payload.late) return;
		void this.notify(event, { sessionId, runId, folder });
	}

	private async notify(
		event: Record<string, unknown>,
		chat: { sessionId: string; runId: string; folder?: string },
	): Promise<void> {
		const notice = slackNotice(event);
		if (!notice) return;
		const me = await this.state();
		if (!this.linked(me) || !me.policy?.notifications) return;
		if (me.prefs?.notify && me.prefs.notify[notice.kind] === false) return;
		const place = this.place();
		await this.call("/v1/slack/notify", {
			method: "POST",
			body: {
				placeId: place.placeId,
				placeName: place.name,
				placeKind: place.kind,
				away: !this.options.focused(),
				kind: notice.kind,
				sessionId: chat.sessionId,
				...(chat.folder ? { folder: chat.folder } : {}),
				...(chat.runId ? { runId: chat.runId } : {}),
				title: (await this.titleOf(chat.folder, chat.sessionId)).slice(0, 300),
				text: notice.text,
				...(notice.kind === "done"
					? await this.answerOf(chat.folder, chat.sessionId).then((answer) =>
							answer ? { answer } : {},
						)
					: {}),
				...(notice.approval && chat.runId
					? { approval: { ...notice.approval, runId: chat.runId } }
					: {}),
			},
		}).catch((error) =>
			this.options.log?.(`slack notify: ${(error as Error).message}`),
		);
	}
}

export const SLACK_FOLDER = "From Slack";

/** Files a chat started from Slack in its project's "From Slack" folder,
 * made the first time. A failure leaves the chat where it is. */
export function fileSlackChat(
	root: string,
	sessionId: string,
	log?: (message: string) => void,
): void {
	try {
		const layout = readChatFolders(root, true);
		const existing = layout.folders.find(
			(item) =>
				!item.parentId &&
				item.kind !== "orchestration" &&
				item.name.trim() === SLACK_FOLDER,
		);
		const id = existing?.id ?? createChatFolder(root, SLACK_FOLDER).id;
		moveChatSession(root, sessionId, id);
	} catch (error) {
		log?.(`slack: couldn't file the chat: ${String(error)}`);
	}
}
