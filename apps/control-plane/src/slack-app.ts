/**
 * Asking for a task in Slack: a person tags the Slack app in a thread (or
 * writes to it directly), in plain words; a small model works out which
 * on-demand task and which merge request they mean (slack-intent.ts), the
 * server starts a cloud run of the task as its owner, and the result is posted
 * back in the thread when the run ends.
 *
 * Events arrive one of two ways. With SLACK_APP_TOKEN (an xapp- token with
 * connections:write) the server opens a Socket Mode connection to Slack
 * (slack-socket.ts) and needs no public address. With SLACK_SIGNING_SECRET
 * Slack posts to /v1/slack/events and /v1/slack/actions, and each request
 * must carry the app's signature; nothing else is trusted. Off unless
 * SLACK_BOT_TOKEN and one of the two are set; the routes answer 404 without
 * a signing secret.
 *
 * Bot scopes used: app_mentions:read, chat:write, reactions:write (optional:
 * the 👀 on a request is left out without it),
 * users:read (users:read.email for the address), channels:history,
 * groups:history, im:history, mpim:history (to read the thread).
 * Events: app_mention, message.im. Interactivity: on, to /v1/slack/actions.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { SlackRunContext } from "./scheduled-task-store.js";
import type { SlackHub } from "./slack-hub.js";
import {
	type ChatMessage,
	decideIntent,
	type Intent,
	type IntentCandidate,
	type IntentChoice,
} from "./slack-intent.js";

export const DEFAULT_SLACK_INTENT_MODEL = "databricks-claude-haiku-5-5";
/** A signed request older than this is refused (a replay). */
export const SLACK_MAX_AGE_SECONDS = 5 * 60;
/** Requests one person may make in an hour. */
export const SLACK_REQUESTS_PER_HOUR = 5;
/** Thread messages read for links and context. */
const THREAD_MESSAGES = 20;
/** The most of a run's result posted back. */
export const SLACK_RESULT_MAX_CHARS = 2500;
const ACTION_PREFIX = "hq_run";

export type SlackConfig = {
	botToken: string;
	/** Checks requests posted to the HTTP routes (off without it). */
	signingSecret?: string;
	/** An app-level token: events come over a Socket Mode connection. */
	appToken?: string;
	/** The serving endpoint the intent is worked out with. */
	intentModel: string;
	/** Only this tenant's tasks may be asked for (default: every tenant's). */
	tenantId?: string;
};

/** Slack's settings from the environment, or undefined when it is off. */
export function slackConfigFromEnvironment(
	env: NodeJS.ProcessEnv = process.env,
): SlackConfig | undefined {
	const botToken = env.SLACK_BOT_TOKEN?.trim();
	const signingSecret = env.SLACK_SIGNING_SECRET?.trim();
	const appToken = env.SLACK_APP_TOKEN?.trim();
	if (!botToken || (!signingSecret && !appToken)) return undefined;
	return {
		botToken,
		...(signingSecret ? { signingSecret } : {}),
		...(appToken ? { appToken } : {}),
		intentModel: env.SLACK_INTENT_MODEL?.trim() || DEFAULT_SLACK_INTENT_MODEL,
		...(env.SLACK_TENANT_ID?.trim()
			? { tenantId: env.SLACK_TENANT_ID.trim() }
			: {}),
	};
}

/** Slack's v0 signature: HMAC-SHA256 of `v0:{timestamp}:{body}` with the
 * signing secret, compared in constant time; stale timestamps are refused. */
export function verifySlackSignature(input: {
	signingSecret: string;
	timestamp: string | undefined;
	signature: string | undefined;
	rawBody: Buffer | string;
	nowMs: number;
}): boolean {
	const { timestamp, signature } = input;
	if (!timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) return false;
	if (Math.abs(input.nowMs / 1000 - Number(timestamp)) > SLACK_MAX_AGE_SECONDS)
		return false;
	const body = Buffer.isBuffer(input.rawBody)
		? input.rawBody
		: Buffer.from(input.rawBody, "utf8");
	const expected = `v0=${createHmac("sha256", input.signingSecret)
		.update(`v0:${timestamp}:`)
		.update(body)
		.digest("hex")}`;
	const given = Buffer.from(signature, "utf8");
	const wanted = Buffer.from(expected, "utf8");
	return given.length === wanted.length && timingSafeEqual(given, wanted);
}

/** Remembers keys for a while, at most `max` of them (oldest go first). */
export class RecentKeys {
	private readonly seen = new Map<string, number>();
	constructor(
		private readonly ttlMs = 60 * 60_000,
		private readonly max = 10_000,
	) {}
	/** True the first time a key is seen within the window. */
	add(key: string, nowMs: number): boolean {
		const at = this.seen.get(key);
		if (at !== undefined && nowMs - at < this.ttlMs) return false;
		this.seen.delete(key);
		this.seen.set(key, nowMs);
		while (this.seen.size > this.max) {
			const oldest = this.seen.keys().next().value as string;
			this.seen.delete(oldest);
		}
		return true;
	}
}

/** Who asked, as far as Slack says. */
export type SlackUser = { id: string; name: string; email?: string };

/** The few Slack Web API methods used. Every call is best effort for the
 * caller: an error is thrown, with Slack's own error code. */
export class SlackClient {
	constructor(
		private readonly token: string,
		private readonly fetchImpl: typeof fetch = globalThis.fetch,
	) {}

	private async call(
		method: string,
		args: Record<string, unknown>,
		read = false,
	): Promise<Record<string, unknown>> {
		const url = `https://slack.com/api/${method}`;
		const response = read
			? await this.fetchImpl(
					`${url}?${new URLSearchParams(
						Object.entries(args).map(([key, value]) => [key, String(value)]),
					)}`,
					{
						method: "GET",
						headers: { authorization: `Bearer ${this.token}` },
						signal: AbortSignal.timeout(10_000),
					},
				)
			: await this.fetchImpl(url, {
					method: "POST",
					headers: {
						authorization: `Bearer ${this.token}`,
						"content-type": "application/json; charset=utf-8",
					},
					body: JSON.stringify(args),
					signal: AbortSignal.timeout(10_000),
				});
		if (!response.ok)
			throw new Error(`Slack ${method} returned ${response.status}`);
		const body = (await response.json()) as Record<string, unknown>;
		if (body.ok !== true)
			throw new Error(
				`Slack ${method}: ${String(body.error ?? "failed")}${
					typeof body.needed === "string" ? ` (needs ${body.needed})` : ""
				}`,
			);
		return body;
	}

	async postMessage(message: {
		channel: string;
		threadTs?: string;
		text: string;
		blocks?: unknown[];
	}): Promise<string | undefined> {
		const body = await this.call("chat.postMessage", {
			channel: message.channel,
			...(message.threadTs ? { thread_ts: message.threadTs } : {}),
			text: message.text,
			unfurl_links: false,
			...(message.blocks ? { blocks: message.blocks } : {}),
		});
		return typeof body.ts === "string" ? body.ts : undefined;
	}

	async update(message: {
		channel: string;
		ts: string;
		text: string;
		blocks?: unknown[];
	}): Promise<void> {
		await this.call("chat.update", {
			channel: message.channel,
			ts: message.ts,
			text: message.text,
			blocks: message.blocks ?? [],
		});
	}

	/** A message in the app's DM with a person (chat:write: a user id as
	 * the channel posts in their Messages tab), and where it went. */
	async postDirect(
		user: string,
		text: string,
		blocks?: unknown[],
		threadTs?: string,
	): Promise<{ ts?: string; channel?: string }> {
		const body = await this.call("chat.postMessage", {
			channel: user,
			text,
			unfurl_links: false,
			...(threadTs ? { thread_ts: threadTs } : {}),
			...(blocks ? { blocks } : {}),
		});
		return {
			...(typeof body.ts === "string" ? { ts: body.ts } : {}),
			...(typeof body.channel === "string" ? { channel: body.channel } : {}),
		};
	}

	/** The Slack account with this email (users:read.email), if any. */
	async lookupByEmail(
		email: string,
	): Promise<{ id: string; name: string } | undefined> {
		try {
			const body = await this.call("users.lookupByEmail", { email }, true);
			const user = (body.user ?? {}) as Record<string, unknown>;
			const profile = (user.profile ?? {}) as Record<string, unknown>;
			if (typeof user.id !== "string") return undefined;
			const name = [profile.display_name, profile.real_name, user.name].find(
				(value): value is string => typeof value === "string" && !!value.trim(),
			);
			return { id: user.id, name: name ?? user.id };
		} catch (error) {
			if (error instanceof Error && /users_not_found/.test(error.message))
				return undefined;
			throw error;
		}
	}

	/** Answers a slash command through its response URL (no token). */
	async respond(responseUrl: string, body: Record<string, unknown>) {
		if (!/^https:\/\/hooks\.slack\.com\//.test(responseUrl)) return;
		await this.fetchImpl(responseUrl, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(10_000),
		});
	}

	async react(channel: string, ts: string, name: string): Promise<void> {
		await this.call("reactions.add", { channel, timestamp: ts, name });
	}

	async unreact(channel: string, ts: string, name: string): Promise<void> {
		await this.call("reactions.remove", { channel, timestamp: ts, name });
	}

	/** The latest messages in a DM (or a thread's) that carry this reaction. */
	async reacted(
		channel: string,
		name: string,
		threadTs?: string,
	): Promise<string[]> {
		const body = threadTs
			? await this.call(
					"conversations.replies",
					{ channel, ts: threadTs, limit: 30 },
					true,
				)
			: await this.call("conversations.history", { channel, limit: 30 }, true);
		const messages = Array.isArray(body.messages) ? body.messages : [];
		return messages
			.filter(
				(message): message is Record<string, unknown> =>
					typeof message === "object" &&
					message !== null &&
					typeof message.ts === "string" &&
					Array.isArray(message.reactions) &&
					message.reactions.some(
						(reaction: unknown) =>
							typeof reaction === "object" &&
							reaction !== null &&
							(reaction as { name?: unknown }).name === name,
					),
			)
			.map((message) => String(message.ts));
	}

	async user(id: string): Promise<SlackUser> {
		const body = await this.call("users.info", { user: id }, true);
		const user = (body.user ?? {}) as Record<string, unknown>;
		const profile = (user.profile ?? {}) as Record<string, unknown>;
		const pick = (...values: unknown[]) =>
			values.find(
				(value): value is string => typeof value === "string" && !!value.trim(),
			);
		const email = pick(profile.email);
		return {
			id,
			name:
				pick(
					profile.display_name,
					profile.real_name,
					user.real_name,
					user.name,
				) ?? id,
			...(email ? { email } : {}),
		};
	}

	/** The thread's messages, oldest first (text only). */
	async thread(channel: string, ts: string): Promise<SlackMessage[]> {
		const body = await this.call(
			"conversations.replies",
			{ channel, ts, limit: 100 },
			true,
		);
		const messages = Array.isArray(body.messages) ? body.messages : [];
		return messages
			.filter(
				(message): message is Record<string, unknown> =>
					typeof message === "object" && message !== null,
			)
			.map((message) => ({
				ts: typeof message.ts === "string" ? message.ts : "",
				text: messageText(message),
				...(typeof message.user === "string" ? { user: message.user } : {}),
				...(typeof message.bot_id === "string" ? { bot: true } : {}),
			}));
	}

	async botUserId(): Promise<string | undefined> {
		const body = await this.call("auth.test", {});
		return typeof body.user_id === "string" ? body.user_id : undefined;
	}
}

/** Everything a person sees in a message, as text: its own text, and what
 * apps put in attachments and blocks (a bot's post often has no text of its
 * own: its title, link and fields are all in an attachment). Links keep
 * their address, as Slack writes them (`<url|label>`). */
export function messageText(message: Record<string, unknown>): string {
	const parts: string[] = [];
	const add = (value: unknown) => {
		if (typeof value !== "string") return;
		const text = value.trim();
		if (text && !parts.some((part) => part.includes(text))) parts.push(text);
	};
	const record = (value: unknown): Record<string, unknown> | undefined =>
		typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: undefined;
	const list = (value: unknown): unknown[] =>
		Array.isArray(value) ? value : [];
	const textOf = (value: unknown) => add(record(value)?.text);
	/** Rich text: runs of text, links (with their address), mentions. */
	const rich = (value: unknown): string => {
		const item = record(value);
		if (!item) return "";
		if (item.type === "text") return String(item.text ?? "");
		if (item.type === "link")
			return item.text
				? `<${String(item.url ?? "")}|${String(item.text)}>`
				: `<${String(item.url ?? "")}>`;
		if (item.type === "user") return `<@${String(item.user_id ?? "")}>`;
		if (item.type === "channel") return `<#${String(item.channel_id ?? "")}>`;
		if (item.type === "emoji") return `:${String(item.name ?? "")}:`;
		const inner = list(item.elements).map(rich).join("");
		return item.type === "rich_text_list" ||
			item.type === "rich_text_section" ||
			item.type === "rich_text_preformatted" ||
			item.type === "rich_text_quote"
			? `${inner}\n`
			: inner;
	};
	const blocks = (value: unknown) => {
		for (const raw of list(value)) {
			const block = record(raw);
			if (!block) continue;
			if (block.type === "rich_text") add(rich(block));
			textOf(block.text);
			for (const field of list(block.fields)) textOf(field);
			if (block.type === "context")
				for (const element of list(block.elements)) textOf(element);
			if (block.type === "header") textOf(block.text);
		}
	};
	add(message.text);
	blocks(message.blocks);
	for (const raw of list(message.attachments)) {
		const attachment = record(raw);
		if (!attachment) continue;
		add(attachment.pretext);
		add(attachment.author_name);
		const title = typeof attachment.title === "string" ? attachment.title : "";
		const link =
			typeof attachment.title_link === "string" ? attachment.title_link : "";
		add(link ? `<${link}|${title || link}>` : title);
		add(attachment.text);
		for (const rawField of list(attachment.fields)) {
			const field = record(rawField);
			if (field)
				add(
					[field.title, field.value]
						.filter((part) => typeof part === "string" && part)
						.join(": "),
				);
		}
		blocks(attachment.blocks);
		add(attachment.footer);
		if (parts.length === 0) add(attachment.fallback);
	}
	return parts.join("\n");
}

/** What the thread got after the app's own last reply, before this
 * message, each with who wrote it: what a chat that answered there earlier
 * has not seen. Empty when the app never replied in it. */
export function sinceLastReply(
	thread: SlackMessage[],
	ts: string,
	botUser: string | undefined,
): string[] {
	const before = thread.filter((message) => message.ts !== ts);
	let last = -1;
	before.forEach((message, index) => {
		if (botUser && message.user === botUser) last = index;
	});
	if (last < 0) return [];
	return before
		.slice(last + 1)
		.slice(-THREAD_MESSAGES)
		.filter((message) => message.text.trim())
		.map((message) =>
			message.user ? `<@${message.user}>: ${message.text}` : message.text,
		);
}

export type SlackMessage = {
	ts: string;
	text: string;
	user?: string;
	bot?: boolean;
};

/** A task that may be asked for here. */
export type SlackTask = IntentCandidate & {
	tenantId: string;
	/** Channel ids it may be asked for in (upper case); empty means any. */
	channels: string[];
};

/** What starting a run came to. */
export type SlackStartOutcome =
	| { status: "started"; runId: string }
	/** A run of this task for this merge request is still going. */
	| { status: "going" }
	/** This very request already started one. */
	| { status: "duplicate" }
	| { status: "waiting"; reason: string }
	| { status: "refused"; reason: string };

export type SlackStartInput = {
	tenantId: string;
	taskId: string;
	mergeRequest: string;
	requestKey: string;
	slack: SlackRunContext;
};

export type SlackDeps = {
	config: SlackConfig;
	fetch?: typeof fetch;
	now: () => Date;
	log: {
		error(object: Record<string, unknown>, message: string): void;
		info?(object: Record<string, unknown>, message: string): void;
	};
	/** The tasks that may be asked for in Slack. */
	tasks(): Promise<SlackTask[]>;
	start(input: SlackStartInput): Promise<SlackStartOutcome>;
	/** One completion from the intent model. */
	complete(model: string, messages: ChatMessage[]): Promise<string>;
	/** Counts one request against a key (false when over the limit). */
	allow(key: string, max: number, windowMs: number): boolean;
	/** DMs, buttons and /hq for a person's own HitchQuill (slack-hub.ts). */
	hub?: SlackHub;
	/** Whether an admin lets people ask for tasks here (default: yes). */
	asksAllowed?(): Promise<boolean>;
};

/** Slack's mrkdwn special characters, made plain. */
export const slackEscape = (text: string) =>
	text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const link = (url: string) => `<${url.replace(/[<>|]/g, "")}>`;

/**
 * A chat's answer, written in Markdown, as Slack shows it (its own "mrkdwn"):
 * **bold** and headings become *bold*, *italic* becomes _italic_,
 * ~~struck~~ ~struck~, [text](https://…) a link, "- " lists "• ", and
 * Slack's special characters are made plain. Code, fenced or inline, is left
 * as written (only made plain), since Slack shows it the same way.
 */
/** Holds a bold mark while single-star italics are read (never in text). */
const BOLD = String.fromCharCode(1);

export function markdownToSlack(markdown: string): string {
	const pieces = markdown.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
	return pieces
		.map((piece, index) => {
			if (index % 2 === 1) return slackEscape(piece);
			return piece
				.split("\n")
				.map((line) => {
					let out = slackEscape(line);
					// A heading, a list item, a quote (escaped ">" above).
					out = out.replace(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/, "**$1**");
					out = out.replace(/^(\s*)[-*+]\s+(?=\S)/, "$1• ");
					out = out.replace(/^&gt;\s?/, "> ");
					// Links, then emphasis: **bold** and __bold__ hold a mark that
					// single-star italics would otherwise take for their own.
					out = out.replace(
						/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g,
						(_match, text: string, url: string) =>
							`<${url.replace(/[<>|]/g, "")}|${text.replace(/[<>|]/g, "")}>`,
					);
					out = out.replace(
						/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g,
						`${BOLD}$2${BOLD}`,
					);
					out = out.replace(
						/(^|[^\w*])\*(?=\S)([^*\n]+?)(?<=\S)\*(?!\w)/g,
						"$1_$2_",
					);
					out = out.replace(/~~(?=\S)(.+?)(?<=\S)~~/g, "~$1~");
					return out.replaceAll(BOLD, "*");
				})
				.join("\n");
		})
		.join("");
}

/** A stable key for a request and the merge request it is about. */
export const requestKeyFor = (source: string, mr: string) =>
	`${source.slice(0, 200)}:${createHash("sha256").update(mr).digest("hex").slice(0, 24)}`;

/** The text of a run's closing message, from the end of its activity log:
 * what the agent said after its last step, without its thinking or notes. */
export function closingTextFromLog(text: string): string {
	const lines = text.replace(/\s+$/, "").split("\n");
	let start = 0;
	for (let index = lines.length - 1; index >= 0; index--) {
		const line = lines[index] as string;
		if (/^[▶◀▷↳?!] /.test(line)) {
			start = index + 1;
			break;
		}
	}
	return lines
		.slice(start)
		.filter((line) => !/^[∴·] /.test(line) && !line.startsWith("  … "))
		.join("\n")
		.trim();
}

/** Cut to `max` characters, said so when cut. */
export const trimmed = (text: string, max = SLACK_RESULT_MAX_CHARS) =>
	text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

/** What is posted in the thread when a Slack-asked run ends. */
export function slackResultText(input: {
	taskName: string;
	mergeRequest: string | null;
	outcome: string;
	summary?: string;
	mergeRequestUrl?: string;
	artifactUrls?: string[];
}): string {
	const what = `*${slackEscape(input.taskName)}*${
		input.mergeRequest ? ` for ${link(input.mergeRequest)}` : ""
	}`;
	const how =
		input.outcome === "completed"
			? "finished"
			: input.outcome === "cancelled"
				? "was stopped"
				: input.outcome === "interrupted"
					? "was interrupted"
					: input.outcome === "startup-failed"
						? "could not start"
						: "failed";
	const parts = [`${what} ${how}.`];
	if (input.summary?.trim())
		parts.push(trimmed(slackEscape(input.summary.trim())));
	if (input.mergeRequestUrl)
		parts.push(`Merge request: ${link(input.mergeRequestUrl)}`);
	for (const url of (input.artifactUrls ?? []).slice(0, 3))
		parts.push(`Report: ${link(url)}`);
	return parts.join("\n\n");
}

type ButtonValue = { n: string; t: string; m: string; f?: string };

/** The Slack side: routes, and posting a result into a thread. */
export function registerSlackRoutes(
	app: FastifyInstance,
	deps: SlackDeps | undefined,
): {
	client?: SlackClient;
	/** Resolves when every request being worked on is done (tests). */
	idle(): Promise<void>;
	/** Works an Events API body (from either way in); never throws. */
	receiveEvent(body: Record<string, unknown>): void;
	/** Works an interactivity payload (from either way in); never throws. */
	receiveAction(payload: Record<string, unknown>): void;
	/** Works a slash command; never throws. */
	receiveCommand(payload: Record<string, unknown>): void;
} {
	const pending = new Set<Promise<void>>();
	const idle = async () => {
		while (pending.size) await Promise.allSettled([...pending]);
	};
	const client = deps
		? new SlackClient(deps.config.botToken, deps.fetch)
		: undefined;
	const recent = new RecentKeys();
	let botUser: string | undefined;

	const track = (work: () => Promise<void>) => {
		const promise = work()
			.catch((error) =>
				deps?.log.error(
					{ error: error instanceof Error ? error.message : String(error) },
					"slack request failed",
				),
			)
			.finally(() => pending.delete(promise));
		pending.add(promise);
	};

	const receiveEvent = (body: Record<string, unknown>) => {
		if (!deps || !client || body.type !== "event_callback") return;
		// Slack retries a delivery it thinks failed; each is worked once.
		const eventId = typeof body.event_id === "string" ? body.event_id : "";
		if (!eventId || !recent.add(`event:${eventId}`, deps.now().getTime()))
			return;
		const event = (body.event ?? {}) as Record<string, unknown>;
		const authorizations = Array.isArray(body.authorizations)
			? (body.authorizations as Array<Record<string, unknown>>)
			: [];
		const fromAuth = authorizations.find(
			(item) => typeof item?.user_id === "string",
		)?.user_id as string | undefined;
		if (fromAuth) botUser = fromAuth;
		track(() => handleEvent(event, eventId));
	};
	const receiveAction = (payload: Record<string, unknown>) => {
		if (!deps || !client || payload.type !== "block_actions") return;
		const first = Array.isArray(payload.actions)
			? (payload.actions[0] as Record<string, unknown> | undefined)
			: undefined;
		const hub = deps.hub;
		if (hub && String(first?.action_id ?? "").startsWith("hq_hub:")) {
			track(() => hub.onAction(payload));
			return;
		}
		track(() => handleAction(payload));
	};
	/** `/hq …` (Socket Mode delivers it like an event). */
	const receiveCommand = (payload: Record<string, unknown>) => {
		const hub = deps?.hub;
		if (!hub || !client) return;
		track(() => hub.onSlash(payload));
	};

	app.register(async (scope) => {
		// Slack's signature is over the bytes as sent: keep them.
		scope.removeAllContentTypeParsers();
		scope.addContentTypeParser(
			"*",
			{ parseAs: "buffer", bodyLimit: 1024 * 1024 },
			(_request, body, done) => done(null, body),
		);
		const verified = (request: {
			headers: Record<string, unknown>;
			body: unknown;
		}): Buffer | undefined => {
			if (!deps?.config.signingSecret) return undefined;
			const raw = Buffer.isBuffer(request.body)
				? request.body
				: Buffer.from(typeof request.body === "string" ? request.body : "");
			const header = (name: string) => {
				const value = request.headers[name];
				return typeof value === "string" ? value : undefined;
			};
			return verifySlackSignature({
				signingSecret: deps.config.signingSecret,
				timestamp: header("x-slack-request-timestamp"),
				signature: header("x-slack-signature"),
				rawBody: raw,
				nowMs: deps.now().getTime(),
			})
				? raw
				: undefined;
		};

		scope.post("/v1/slack/events", async (request, reply) => {
			if (!deps?.config.signingSecret || !client)
				return reply.code(404).send({ error: "not found" });
			const raw = verified(request);
			if (!raw) return reply.code(401).send({ error: "bad signature" });
			let body: Record<string, unknown>;
			try {
				body = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
			} catch {
				return reply.code(400).send({ error: "not JSON" });
			}
			if (body.type === "url_verification")
				return reply.send({ challenge: String(body.challenge ?? "") });
			receiveEvent(body);
			return reply.code(200).send();
		});

		scope.post("/v1/slack/actions", async (request, reply) => {
			if (!deps?.config.signingSecret || !client)
				return reply.code(404).send({ error: "not found" });
			const raw = verified(request);
			if (!raw) return reply.code(401).send({ error: "bad signature" });
			let payload: Record<string, unknown>;
			try {
				payload = JSON.parse(
					new URLSearchParams(raw.toString("utf8")).get("payload") ?? "",
				) as Record<string, unknown>;
			} catch {
				return reply.code(400).send({ error: "no payload" });
			}
			receiveAction(payload);
			return reply.code(200).send();
		});
	});

	const say = async (
		channel: string,
		threadTs: string,
		text: string,
		blocks?: unknown[],
	) => {
		if (!client) return;
		await client
			.postMessage({ channel, threadTs, text, ...(blocks ? { blocks } : {}) })
			.catch((error) =>
				deps?.log.error(
					{ error: error instanceof Error ? error.message : String(error) },
					"slack reply failed",
				),
			);
	};

	const allowedHere = (task: SlackTask, channel: string) =>
		!task.channels.length || task.channels.includes(channel.toUpperCase());

	const startFor = async (
		task: SlackTask,
		mr: string,
		source: string,
		where: { channel: string; threadTs: string },
		asker: SlackUser,
		focus: string | null,
	) => {
		if (!deps) return;
		const what = `*${slackEscape(task.name)}* for ${link(mr)}`;
		let outcome: SlackStartOutcome;
		try {
			outcome = await deps.start({
				tenantId: task.tenantId,
				taskId: task.id,
				mergeRequest: mr,
				requestKey: requestKeyFor(source, mr),
				slack: {
					channel: where.channel,
					threadTs: where.threadTs,
					askedBy: asker,
					focus,
				},
			});
		} catch (error) {
			deps.log.error(
				{ error: error instanceof Error ? error.message : String(error) },
				"slack run failed to start",
			);
			outcome = { status: "refused", reason: "it could not be started" };
		}
		switch (outcome.status) {
			case "started":
				return say(
					where.channel,
					where.threadTs,
					`On it — ${what}. I'll post the result here.`,
				);
			case "going":
			case "duplicate":
				return say(
					where.channel,
					where.threadTs,
					`Already on it: ${what} is still running. I'll post the result here.`,
				);
			case "waiting":
				return say(
					where.channel,
					where.threadTs,
					`${what} is waiting: ${slackEscape(outcome.reason)}.`,
				);
			default:
				return say(
					where.channel,
					where.threadTs,
					`I could not start ${what}: ${slackEscape(outcome.reason)}.`,
				);
		}
	};

	const handleEvent = async (
		event: Record<string, unknown>,
		eventId: string,
	) => {
		if (!deps || !client) return;
		const type = event.type;
		const isMention = type === "app_mention";
		const isDirect = type === "message" && event.channel_type === "im";
		if (!isMention && !isDirect) return;
		if (event.bot_id || event.subtype) return;
		const user = typeof event.user === "string" ? event.user : "";
		const channel = typeof event.channel === "string" ? event.channel : "";
		const ts = typeof event.ts === "string" ? event.ts : "";
		if (!user || !channel || !ts) return;
		botUser ??= await client.botUserId().catch(() => undefined);
		if (user === botUser) return;
		// A message can come as a mention and as a direct message both.
		if (!recent.add(`message:${channel}:${ts}`, deps.now().getTime())) return;
		const threadTs =
			typeof event.thread_ts === "string" && event.thread_ts
				? event.thread_ts
				: ts;
		const where = { channel, threadTs };
		const text = String(event.text ?? "")
			.replace(/<@[A-Z0-9]+(?:\|[^>]*)?>/g, (mention) =>
				botUser && mention.startsWith(`<@${botUser}`) ? "" : mention,
			)
			.trim();
		// The asker's own HitchQuill does what they ask (slack-hub.ts): a DM
		// command (what's running, stop, approve) first, else a chat of theirs
		// that answers in this thread.
		if (deps.hub) {
			if (
				isDirect &&
				(await deps.hub.onDirect({
					user,
					channel,
					ts,
					...(typeof event.thread_ts === "string" && event.thread_ts
						? { threadTs: event.thread_ts }
						: {}),
					text,
				}))
			)
				return;
			let unread: string | undefined;
			const [asker, thread] = await Promise.all([
				client.user(user).catch((): SlackUser => ({ id: user, name: user })),
				threadTs !== ts
					? client.thread(channel, threadTs).catch((error): SlackMessage[] => {
							unread = error instanceof Error ? error.message : String(error);
							deps.log.error(
								{ error: unread, channel },
								"could not read the slack thread",
							);
							return [];
						})
					: Promise.resolve([] as SlackMessage[]),
			]);
			await deps.hub.onMention({
				user,
				channel,
				ts,
				...(threadTs !== ts ? { threadTs } : {}),
				text,
				earlier: thread
					.filter((message) => message.ts !== ts)
					.slice(-THREAD_MESSAGES)
					.map((message) => message.text)
					.filter(Boolean),
				since: sinceLastReply(thread, ts, botUser),
				...(unread ? { threadUnread: unread } : {}),
				...(asker.name ? { name: asker.name } : {}),
			});
			return;
		}
		// Without the hub (no store for it): the tasks the team opened to Slack.
		if (deps.asksAllowed && !(await deps.asksAllowed()))
			return say(
				channel,
				threadTs,
				"Asking for tasks in Slack is turned off by your admin.",
			);
		if (!deps.allow(`slack-ask:${user}`, SLACK_REQUESTS_PER_HOUR, 3_600_000))
			return say(
				channel,
				threadTs,
				`<@${user}> you have asked me for ${SLACK_REQUESTS_PER_HOUR} things in the last hour, which is as many as I take. Please try again a little later.`,
			);
		await client.react(channel, ts, "eyes").catch(() => undefined);
		const [asker, thread, allTasks] = await Promise.all([
			client.user(user).catch((): SlackUser => ({ id: user, name: user })),
			threadTs !== ts
				? client.thread(channel, threadTs).catch((): SlackMessage[] => [])
				: Promise.resolve([] as SlackMessage[]),
			deps.tasks(),
		]);
		const tasks = allTasks.filter((task) => allowedHere(task, channel));
		if (!tasks.length)
			return say(channel, threadTs, "There are no tasks I can run here yet.");
		const earlier = thread
			.filter((message) => message.ts !== ts)
			.slice(-THREAD_MESSAGES)
			.map((message) => message.text)
			.filter(Boolean);
		const intent = await decideIntent({
			candidates: tasks,
			request: text,
			thread: earlier,
			complete: (messages) => deps.complete(deps.config.intentModel, messages),
			onError: (error) =>
				deps.log.error(
					{ error: error instanceof Error ? error.message : String(error) },
					"slack intent model failed",
				),
		});
		await act(intent, tasks, where, asker, `event:${eventId}`);
	};

	const act = async (
		intent: Intent,
		tasks: SlackTask[],
		where: { channel: string; threadTs: string },
		asker: SlackUser,
		source: string,
	) => {
		const byId = new Map(tasks.map((task) => [task.id, task]));
		switch (intent.action) {
			case "none":
				return say(where.channel, where.threadTs, capabilities(tasks));
			case "need-mr":
				return say(where.channel, where.threadTs, intent.question);
			case "run": {
				const task = byId.get(intent.taskId);
				if (!task)
					return say(where.channel, where.threadTs, capabilities(tasks));
				return startFor(task, intent.mr, source, where, asker, intent.focus);
			}
			case "ask": {
				const choices = intent.choices.filter((choice) =>
					byId.has(choice.taskId),
				);
				if (!choices.length)
					return say(where.channel, where.threadTs, capabilities(tasks));
				return say(
					where.channel,
					where.threadTs,
					intent.question,
					questionBlocks(intent.question, choices, byId, intent.focus),
				);
			}
		}
	};

	const handleAction = async (payload: Record<string, unknown>) => {
		if (!deps || !client) return;
		const actions = Array.isArray(payload.actions)
			? (payload.actions as Array<Record<string, unknown>>)
			: [];
		const action = actions.find(
			(item) =>
				typeof item?.action_id === "string" &&
				item.action_id.startsWith(ACTION_PREFIX),
		);
		if (!action || typeof action.value !== "string") return;
		let value: ButtonValue;
		try {
			value = JSON.parse(action.value) as ButtonValue;
		} catch {
			return;
		}
		if (
			typeof value?.n !== "string" ||
			typeof value.t !== "string" ||
			typeof value.m !== "string"
		)
			return;
		const user = String(
			(payload.user as { id?: unknown } | undefined)?.id ?? "",
		);
		const channel = String(
			(payload.channel as { id?: unknown } | undefined)?.id ??
				(payload.container as { channel_id?: unknown } | undefined)
					?.channel_id ??
				"",
		);
		const message = (payload.message ?? {}) as Record<string, unknown>;
		const messageTs = String(
			message.ts ??
				(payload.container as { message_ts?: unknown } | undefined)
					?.message_ts ??
				"",
		);
		const threadTs =
			typeof message.thread_ts === "string" && message.thread_ts
				? message.thread_ts
				: messageTs;
		if (!user || !channel || !messageTs) return;
		const task = (await deps.tasks()).find(
			(candidate) =>
				candidate.tenantId === value.n &&
				candidate.id === value.t &&
				allowedHere(candidate, channel),
		);
		const where = { channel, threadTs };
		if (!task)
			return say(
				channel,
				threadTs,
				"That task can no longer be asked for here.",
			);
		// The question is answered: its buttons go, so it is not pressed twice.
		await client
			.update({
				channel,
				ts: messageTs,
				text: `<@${user}> chose *${slackEscape(task.name)}* for ${link(value.m)}.`,
				blocks: [
					{
						type: "section",
						text: {
							type: "mrkdwn",
							text: `<@${user}> chose *${slackEscape(task.name)}* for ${link(value.m)}.`,
						},
					},
				],
			})
			.catch(() => undefined);
		const asker = await client
			.user(user)
			.catch((): SlackUser => ({ id: user, name: user }));
		await startFor(
			task,
			value.m,
			`ask:${messageTs}:${task.id}`,
			where,
			asker,
			typeof value.f === "string" && value.f ? value.f : null,
		);
	};

	return {
		...(client ? { client } : {}),
		idle,
		receiveEvent,
		receiveAction,
		receiveCommand,
	};
}

/** What can be asked for here, shortly. */
export function capabilities(tasks: SlackTask[]): string {
	const lines = tasks
		.slice(0, 10)
		.map(
			(task) =>
				`• *${slackEscape(task.name)}*${
					task.description
						? `: ${slackEscape(trimmed(task.description, 200))}`
						: ""
				}`,
		);
	return [
		"Here is what I can do here. Tag me with a merge request link and say which:",
		...lines,
	].join("\n");
}

/** A question with one button per choice. */
export function questionBlocks(
	question: string,
	choices: IntentChoice[],
	tasks: Map<string, SlackTask>,
	focus: string | null,
): unknown[] {
	const several = new Set(choices.map((choice) => choice.mr)).size > 1;
	return [
		{ type: "section", text: { type: "mrkdwn", text: slackEscape(question) } },
		{
			type: "actions",
			elements: choices.map((choice, index) => {
				const task = tasks.get(choice.taskId) as SlackTask;
				const number = choice.mr.match(/(\d+)$/)?.[1];
				const label =
					several && number ? `${task.name} (!${number})` : task.name;
				const value: ButtonValue = {
					n: task.tenantId,
					t: task.id,
					m: choice.mr,
					...(focus ? { f: focus.slice(0, 300) } : {}),
				};
				return {
					type: "button",
					action_id: `${ACTION_PREFIX}_${index}`,
					text: { type: "plain_text", text: trimmed(label, 75) },
					// Slack keeps at most 2000 characters: the focus goes first.
					value:
						JSON.stringify(value).length <= 2000
							? JSON.stringify(value)
							: JSON.stringify({ ...value, f: undefined }),
				};
			}),
		},
	];
}
