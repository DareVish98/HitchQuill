/**
 * The Library screen's requests. The page is HitchQuill Code's own Library
 * (media/library.js); this host answers what its editor host answered, with
 * the daemons' and the team server's real data. Each section lives in its
 * own library-<section>.ts; this file opens the screen, routes "data" to the
 * section, and keeps the usage-limit card (budget) and sign-out.
 */
import { parseBudgetStatus } from "@shell/budget";
import {
	automationHandlers,
	automationModels,
	automationSettings,
} from "./automation-settings.js";
import { count, flag, id, oneOf, RequestError, text } from "./check.js";
import { activityData, activityHandlers } from "./library-activity.js";
import { adminHandlers } from "./library-admin.js";
import { agentHandlers, agentsData } from "./library-agents.js";
import { canvasesData, canvasHandlers } from "./library-canvases.js";
import {
	errorText,
	type Reply,
	SECTIONS,
	type Section,
	serverUrl,
} from "./library-common.js";
import { connectorHandlers, connectorsData } from "./library-connectors.js";
import { feedbackData, feedbackHandlers } from "./library-feedback.js";
import { historyData, historyHandlers } from "./library-history.js";
import { memoryData, memoryHandlers, pendingMemory } from "./library-memory.js";
import {
	notificationHandlers,
	notificationSettings,
} from "./library-notifications.js";
import { serverFetch, signedIn, signOut } from "./library-server.js";
import { signInHandlers, signInsData } from "./library-signins.js";
import { skillHandlers, skillsData } from "./library-skills.js";
import { slackHandlers } from "./library-slack.js";
import { usageData, usageHandlers } from "./library-usage.js";
import { serverModelHandlers } from "./server-models.js";
import { type Handlers, type HostContext, handler } from "./types.js";

/** What the shell shows when Sign-ins cannot be used here. */
const NO_SIGNINS = {
	available: false,
	reason: "Sign-ins for cloud tasks are not available here.",
	connections: [],
	consent: "",
	defaultHost: "",
};

/** Sections that read many chats or folders, so they take a moment. */
const SLOW = new Set<Section>(["history", "skills", "connectors", "canvases"]);
/** What each slow section last showed, per window context. */
const shown = new WeakMap<HostContext, Map<Section, unknown>>();

async function fresh(
	section: Section,
	context: HostContext,
	refresh: boolean,
): Promise<unknown> {
	const data = await sectionData(section, context, refresh);
	if (SLOW.has(section)) {
		const sections = shown.get(context) ?? new Map<Section, unknown>();
		shown.set(context, sections);
		sections.set(section, data);
	}
	return data;
}

/** One section's data, in the shape the shell's host sends it. */
export async function sectionData(
	section: Section,
	context: HostContext,
	refresh: boolean,
): Promise<unknown> {
	switch (section) {
		case "history":
			return historyData(context);
		case "skills":
			return skillsData(context);
		case "connectors":
			return connectorsData(context);
		case "canvases":
			return canvasesData(context, refresh);
		case "usage":
			return usageData(context, new Date(), refresh);
		case "activity":
			return activityData(context);
		case "memory":
			return memoryData(context);
		case "notifications":
			return notificationSettings(context);
		case "scheduledSettings":
		case "orchestrationSettings":
			return {
				...automationSettings(context),
				models: await automationModels(context),
				cloud: Boolean(await serverUrl(context)),
			};
		case "feedback":
			return feedbackData(context);
		case "agents":
			return agentsData(context);
		case "signins":
			return (await serverUrl(context)) ? signInsData(context) : NO_SIGNINS;
		// Their own screens in the app; the page goes there instead.
		case "orchestrations":
			return { items: [] };
		case "scheduled":
		case "settings":
			return {};
	}
}

/** The usage-limit card: the team server's budget status, or none. */
async function budgetStatus(context: HostContext): Promise<unknown> {
	if (!(await signedIn(context))) return null;
	try {
		return (
			parseBudgetStatus(await serverFetch(context, "/v1/budget/status")) ?? null
		);
	} catch {
		// An older server (404) or a token without the scope (403): no card.
		return null;
	}
}

/** A budget request as the server answered it, refusals included. */
async function budgetPost(
	context: HostContext,
	path: string,
	body: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
	try {
		const answer = await serverFetch<Record<string, unknown>>(context, path, {
			method: "POST",
			body,
			timeoutMs: 15_000,
		});
		return { status: 200, body: answer ?? {} };
	} catch (error) {
		const status = (error as { status?: number }).status;
		if (!status) return { status: 0, body: {} };
		let parsed: Record<string, unknown> = {};
		try {
			const json: unknown = JSON.parse((error as { body?: string }).body ?? "");
			if (json && typeof json === "object" && !Array.isArray(json))
				parsed = json as Record<string, unknown>;
		} catch {
			// A non-JSON body: the status says enough.
		}
		return { status, body: parsed };
	}
}

const own: Handlers = {
	// What the page needs before any section: the view (business, as the
	// shell), whether a team server is set up and signed in, the memory badge
	// and the usage-limit card.
	"library.open": handler(
		() => ({}),
		async (_params, context) => {
			const server = Boolean(await serverUrl(context));
			const on = server && (await signedIn(context));
			return {
				// One view for everyone for now: every section, as a developer.
				edition: "developer",
				server,
				signedIn: on,
				memoryCount: await pendingMemory(context).catch(() => 0),
				budget: await budgetStatus(context),
			};
		},
	),
	"library.data": handler(
		(input) => ({
			section: oneOf(input.section, "section", SECTIONS),
			refresh: flag(input.refresh, "refresh"),
		}),
		async ({ section, refresh }, context) => {
			const last = SLOW.has(section)
				? shown.get(context)?.get(section)
				: undefined;
			if (last !== undefined && !refresh) {
				// Opening a section shows what it showed last at once; the
				// fresh answer follows. After a change (refresh) it waits.
				void fresh(section, context, false).then(
					(data) => context.send("library", { type: "data", section, data }),
					() => undefined,
				);
				return { data: last };
			}
			try {
				return { data: await fresh(section, context, refresh) };
			} catch (error) {
				return { error: errorText(error) };
			}
		},
	),
	"library.signOut": handler(
		() => ({}),
		async (_params, context): Promise<Reply> => {
			await signOut(context);
			return {
				signedIn: false,
				notice: { text: "Signed out of HitchQuill.", tone: "ok" },
				refresh: ["connectors", "canvases", "feedback"],
			};
		},
	),
	"library.budgetRefresh": handler(
		() => ({}),
		async (_params, context) => ({ budget: await budgetStatus(context) }),
	),
	"library.budgetDismiss": handler(
		(input) => ({ level: count(input.level, "level", 0, 1000) }),
		async ({ level }, context) => {
			await budgetPost(context, `/v1/budget/alerts/${level}/dismiss`, {});
			return {};
		},
	),
	"library.budgetRequest": handler(
		(input) => {
			const amountMicros = text(input.amountMicros, "amountMicros", {
				max: 20,
			});
			if (!/^[1-9]\d{0,17}$/.test(amountMicros))
				throw new RequestError("amountMicros is not an amount");
			return {
				amountMicros,
				reason: text(input.reason, "reason", { max: 2000 }),
				idempotencyKey: id(input.idempotencyKey, "idempotencyKey"),
			};
		},
		(params, context) => budgetPost(context, "/v1/budget/requests", params),
	),
	"library.budgetCancel": handler(
		(input) => ({
			id: id(input.id, "id"),
			version: count(input.version, "version", 0, Number.MAX_SAFE_INTEGER),
		}),
		(params, context) =>
			budgetPost(
				context,
				`/v1/budget/requests/${encodeURIComponent(params.id)}/cancel`,
				{ expectedVersion: params.version },
			),
	),
};

export const libraryHandlers: Handlers = {
	...signInHandlers,
	...serverModelHandlers,
	...historyHandlers,
	...skillHandlers,
	...connectorHandlers,
	...canvasHandlers,
	...usageHandlers,
	...activityHandlers,
	...memoryHandlers,
	...notificationHandlers,
	...slackHandlers,
	...automationHandlers,
	...feedbackHandlers,
	...agentHandlers,
	// The Admin screen's requests (admin.*), kept with the Library's.
	...adminHandlers,
	...own,
};
