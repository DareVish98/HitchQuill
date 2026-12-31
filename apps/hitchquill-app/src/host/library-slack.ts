/**
 * Library → Slack: linking the person's Slack account to HitchQuill, and what
 * HitchQuill may do there for them (messages, approvals, remote control).
 * Every call goes to the team server with the person's own sign-in; the
 * server holds the Slack side and the admin's policy. Only `state` may be
 * asked from a browser tab (remote.ts): linking and settings are decided at
 * the computer.
 */
import { oneOf, RequestError, record, text } from "./check.js";
import { errorText, serverUrl } from "./library-common.js";
import { serverFetch, signedIn } from "./library-server.js";
import {
	type Handlers,
	type HostContext,
	handler,
	partialHandler,
} from "./types.js";

export const START_WHERE = [
	"computer",
	"cloud",
	"computer-then-cloud",
] as const;

export const NOTIFY_KINDS = [
	"done",
	"error",
	"approval",
	"input",
	"plan",
	"scheduled",
] as const;

export type SlackPrefs = {
	notify: Record<(typeof NOTIFY_KINDS)[number], boolean>;
	onlyWhenAway: boolean;
	quiet: { enabled: boolean; from: string; to: string; timeZone: string };
	approvals: boolean;
	remoteControl: boolean;
	startWhere: (typeof START_WHERE)[number];
	/** The model chats from Slack run on; "" is as new chats do. */
	model: string;
	/** Its effort, when the model takes one; "" is the model's own. */
	effort: string;
};

/** A model's id, as chat.models gives it. */
const MODEL_ID = /^[\w.:/@+-]{0,200}$/;
export const SLACK_EFFORTS = [
	"",
	"none",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const;

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
const ZONE = /^[A-Za-z0-9_+\-/]{1,64}$/;

/** A yes or no that must be there. */
function yes(value: unknown, name: string): boolean {
	if (typeof value !== "boolean")
		throw new RequestError(`${name} is not yes or no`);
	return value;
}

function clock(value: unknown, name: string): string {
	const time = text(value, name, { max: 5 });
	if (!CLOCK.test(time)) throw new RequestError(`${name} is not a time`);
	return time;
}

/** The person's Slack settings, every field checked; anything else dropped. */
export function slackPrefs(value: unknown): SlackPrefs {
	const prefs = record(value, "prefs");
	const notify = record(prefs.notify, "prefs.notify");
	const quiet = record(prefs.quiet, "prefs.quiet");
	const timeZone = text(quiet.timeZone, "prefs.quiet.timeZone", { max: 64 });
	if (!ZONE.test(timeZone))
		throw new RequestError("prefs.quiet.timeZone is not a time zone");
	return {
		notify: Object.fromEntries(
			NOTIFY_KINDS.map((kind) => [
				kind,
				yes(notify[kind], `prefs.notify.${kind}`),
			]),
		) as SlackPrefs["notify"],
		onlyWhenAway: yes(prefs.onlyWhenAway, "prefs.onlyWhenAway"),
		quiet: {
			enabled: yes(quiet.enabled, "prefs.quiet.enabled"),
			from: clock(quiet.from, "prefs.quiet.from"),
			to: clock(quiet.to, "prefs.quiet.to"),
			timeZone,
		},
		approvals: yes(prefs.approvals, "prefs.approvals"),
		remoteControl: yes(prefs.remoteControl, "prefs.remoteControl"),
		startWhere: oneOf(prefs.startWhere, "prefs.startWhere", START_WHERE),
		model: modelId(prefs.model),
		effort:
			prefs.effort === undefined
				? ""
				: oneOf(prefs.effort, "prefs.effort", SLACK_EFFORTS),
	};
}

function modelId(value: unknown): string {
	if (value === undefined) return "";
	const id = text(value, "prefs.model", { max: 200, empty: true });
	if (!MODEL_ID.test(id)) throw new RequestError("prefs.model is not a model");
	return id;
}

/** The server's own words for a refusal ({ error }), or plain ones. */
function refusal(error: unknown): Error {
	const status = (error as { status?: number }).status;
	try {
		const body: unknown = JSON.parse((error as { body?: string }).body ?? "");
		const words = (body as { error?: unknown })?.error;
		if (typeof words === "string" && words.trim())
			return new Error(words.trim().slice(0, 300));
	} catch {
		// Not JSON: the status says enough.
	}
	if (status === 401 || status === 403)
		return new Error("Sign in to HitchQuill again.");
	if (status === 404)
		return new Error("Your team's server doesn't have Slack yet.");
	return new Error(`Couldn't reach Slack settings. ${errorText(error)}`);
}

/** What the Library shows: the server's answer, or why there is none. */
export async function slackState(context: HostContext): Promise<unknown> {
	if (!(await serverUrl(context)))
		return { available: false, signedIn: false, server: false };
	if (!(await signedIn(context))) return { available: false, signedIn: false };
	try {
		return await serverFetch(context, "/v1/slack/me");
	} catch (error) {
		const status = (error as { status?: number }).status;
		// An older server without Slack: nothing to set up here.
		if (status === 404) return { available: false };
		if (status === 401 || status === 403)
			return { available: false, signedIn: false };
		return {
			available: false,
			problem: `Couldn't reach your team's server. ${errorText(error)}`,
		};
	}
}

async function call(
	context: HostContext,
	path: string,
	method: string,
	body?: unknown,
): Promise<unknown> {
	if (!(await signedIn(context)))
		throw new Error("Sign in to HitchQuill first.");
	try {
		return await serverFetch(context, path, {
			method,
			...(body === undefined ? {} : { body }),
			timeoutMs: 15_000,
		});
	} catch (error) {
		throw refusal(error);
	}
}

export const slackHandlers: Handlers = {
	"library.slack.state": handler(
		() => ({}),
		(_params, context) => slackState(context),
	),
	"library.slack.link": handler(
		() => ({}),
		(_params, context) => call(context, "/v1/slack/link", "POST", {}),
	),
	"library.slack.confirm": handler(
		(input) => {
			const code = text(input.code, "code", { max: 20 }).replace(/\s+/g, "");
			if (!/^\d{6}$/.test(code))
				throw new RequestError("The code is 6 digits.");
			return { code };
		},
		({ code }, context) =>
			call(context, "/v1/slack/link/confirm", "POST", { code }),
	),
	"library.slack.unlink": handler(
		() => ({}),
		(_params, context) => call(context, "/v1/slack/link", "DELETE"),
	),
	"library.slack.setPrefs": partialHandler(
		async (context) => {
			const state = (await slackState(context)) as { prefs?: unknown };
			return state.prefs && typeof state.prefs === "object"
				? { prefs: state.prefs as Record<string, unknown> }
				: undefined;
		},
		(input) => ({ prefs: slackPrefs(input.prefs) }),
		({ prefs }, context) => call(context, "/v1/slack/prefs", "PUT", { prefs }),
		"prefs",
	),
};
