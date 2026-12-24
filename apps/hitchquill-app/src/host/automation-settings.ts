/**
 * Library → Scheduled settings and Orchestration settings: the person's defaults for scheduled
 * tasks and orchestrations, kept in the app's settings ("automation"). New
 * task and orchestration forms start from them; the scheduler reads the
 * missed-run, cost, notification and history choices; an orchestration's
 * step limit and failure choice go to the daemon in its metadata.
 */

import { keepRunsPerTask } from "@shell/scheduledTasks";
import { providerModels } from "./chat.js";
import { count, oneOf, optionalText, RequestError } from "./check.js";
import type { Reply } from "./library-common.js";
import { type Handlers, type HostContext, handler } from "./types.js";

/** The models the page's model choices offer. */
export async function automationModels(
	context: HostContext,
): Promise<Array<{ id: string; label: string }>> {
	return (await providerModels(context).catch(() => [])).map((model) => ({
		id: model.id,
		label: model.label,
	}));
}

export const PLACES = ["computer", "cloud"] as const;
export const MISSED = ["once", "skip", "ask"] as const;
export const COST_WINDOWS = ["7d", "30d"] as const;
export const NOTIFY = ["failures", "always", "changes", "never"] as const;
export const STEP_MODELS = ["parent-picks", "same", "fixed"] as const;
export const ON_FAILURE = ["continue", "stop", "ask"] as const;
export const APPROVALS = [
	"review",
	"acceptEdits",
	"sandbox",
	"allowlist",
] as const;
/** Runs each task keeps on this computer (cloud runs stay on the server). */
export const KEEP_RUNS = [30, 100, 500, 2000] as const;
/** Days before a finished orchestration leaves the list; 0 never. */
export const ARCHIVE_DAYS = [0, 7, 30, 90] as const;

export type AutomationSettings = {
	scheduled: {
		/** Where a new task runs, when the server can run cloud tasks. */
		place: (typeof PLACES)[number];
		/** A new task's model; empty means the chat default. */
		model: string;
		/** A run missed while the computer was asleep or off. */
		missed: (typeof MISSED)[number];
		/** Pause a task once its cost in the window passes this; 0 never. */
		costLimitUsd: number;
		costWindow: (typeof COST_WINDOWS)[number];
		/** When a scheduled run tells the person it ended. */
		notify: (typeof NOTIFY)[number];
		keepRuns: (typeof KEEP_RUNS)[number];
	};
	orchestrations: {
		/** Which model each step runs on. */
		stepModels: (typeof STEP_MODELS)[number];
		/** The model for every step when stepModels is "fixed". */
		stepModel: string;
		/** Steps running at once; 0 no limit. */
		maxParallel: number;
		onFailure: (typeof ON_FAILURE)[number];
		archiveDays: (typeof ARCHIVE_DAYS)[number];
		/** The permission new orchestrations' steps start with. */
		approvals: (typeof APPROVALS)[number];
	};
};

const KEY = "automation";

export const DEFAULTS: AutomationSettings = {
	scheduled: {
		place: "computer",
		model: "",
		missed: "once",
		costLimitUsd: 0,
		costWindow: "30d",
		notify: "failures",
		keepRuns: 30,
	},
	orchestrations: {
		stepModels: "parent-picks",
		stepModel: "",
		maxParallel: 0,
		onFailure: "continue",
		archiveDays: 0,
		approvals: "review",
	},
};

const pick = <T extends readonly unknown[]>(
	list: T,
	value: unknown,
	fallback: T[number],
): T[number] => (list.includes(value) ? (value as T[number]) : fallback);

const amount = (value: unknown, max: number): number =>
	typeof value === "number" &&
	Number.isFinite(value) &&
	value >= 0 &&
	value <= max
		? value
		: 0;

export function automationSettings(
	context: Pick<HostContext, "settings">,
): AutomationSettings {
	const saved =
		context.settings.get<{
			scheduled?: Partial<AutomationSettings["scheduled"]>;
			orchestrations?: Partial<AutomationSettings["orchestrations"]>;
		}>(KEY) ?? {};
	const s = saved.scheduled ?? {};
	const o = saved.orchestrations ?? {};
	const d = DEFAULTS;
	return {
		scheduled: {
			place: pick(PLACES, s.place, d.scheduled.place),
			model: typeof s.model === "string" ? s.model.slice(0, 200) : "",
			missed: pick(MISSED, s.missed, d.scheduled.missed),
			costLimitUsd: amount(s.costLimitUsd, 100_000),
			costWindow: pick(COST_WINDOWS, s.costWindow, d.scheduled.costWindow),
			notify: pick(NOTIFY, s.notify, d.scheduled.notify),
			keepRuns: pick(KEEP_RUNS, s.keepRuns, d.scheduled.keepRuns),
		},
		orchestrations: {
			stepModels: pick(STEP_MODELS, o.stepModels, d.orchestrations.stepModels),
			stepModel:
				typeof o.stepModel === "string" ? o.stepModel.slice(0, 200) : "",
			maxParallel: Math.round(amount(o.maxParallel, 16)),
			onFailure: pick(ON_FAILURE, o.onFailure, d.orchestrations.onFailure),
			archiveDays: pick(
				ARCHIVE_DAYS,
				o.archiveDays,
				d.orchestrations.archiveDays,
			),
			approvals: pick(APPROVALS, o.approvals, d.orchestrations.approvals),
		},
	};
}

/** One of a few numbers. */
function choice<T extends readonly number[]>(
	value: unknown,
	list: T,
): T[number] {
	const number = Number(value);
	if (!list.includes(number))
		throw new RequestError("That choice is not offered");
	return number as T[number];
}

/** The fields the page may set, and how each is checked. */
const FIELDS = {
	"scheduled.place": (value: unknown) => oneOf(value, "value", PLACES),
	"scheduled.model": (value: unknown) =>
		optionalText(value, "value", 200) ?? "",
	"scheduled.missed": (value: unknown) => oneOf(value, "value", MISSED),
	"scheduled.costLimitUsd": (value: unknown) =>
		count(Math.round(Number(value) || 0), "value", 0, 100_000),
	"scheduled.costWindow": (value: unknown) =>
		oneOf(value, "value", COST_WINDOWS),
	"scheduled.notify": (value: unknown) => oneOf(value, "value", NOTIFY),
	"scheduled.keepRuns": (value: unknown) => choice(value, KEEP_RUNS),
	"orchestrations.stepModels": (value: unknown) =>
		oneOf(value, "value", STEP_MODELS),
	"orchestrations.stepModel": (value: unknown) =>
		optionalText(value, "value", 200) ?? "",
	"orchestrations.maxParallel": (value: unknown) =>
		count(Number(value) || 0, "value", 0, 16),
	"orchestrations.onFailure": (value: unknown) =>
		oneOf(value, "value", ON_FAILURE),
	"orchestrations.archiveDays": (value: unknown) => choice(value, ARCHIVE_DAYS),
	"orchestrations.approvals": (value: unknown) =>
		oneOf(value, "value", APPROVALS),
} as const;
type Field = keyof typeof FIELDS;

export async function setAutomationSetting(
	context: Pick<HostContext, "settings">,
	field: Field,
	value: unknown,
): Promise<AutomationSettings> {
	const current = automationSettings(context);
	const [group, name] = field.split(".") as [keyof AutomationSettings, string];
	const next = {
		...current,
		[group]: { ...current[group], [name]: FIELDS[field](value) },
	} as AutomationSettings;
	await context.settings.set(KEY, next);
	const saved = automationSettings(context);
	keepRunsPerTask(saved.scheduled.keepRuns);
	return saved;
}

export const automationHandlers: Handlers = {
	"library.setAutomation": handler(
		(input) => {
			const field = oneOf(input.field, "field", Object.keys(FIELDS) as Field[]);
			return { field, value: FIELDS[field](input.value) };
		},
		async ({ field, value }, context): Promise<Reply> => {
			await setAutomationSetting(context, field, value);
			return { refresh: ["scheduledSettings", "orchestrationSettings"] };
		},
	),
	/** What new task and orchestration forms start from. */
	"automation.defaults": handler(
		() => ({}),
		async (_params, context) => automationSettings(context),
	),
};
