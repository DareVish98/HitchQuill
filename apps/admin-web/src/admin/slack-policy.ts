/** What HitchQuill may do in Slack, for the whole team. */
export type SlackSwitches = {
	/** Master switch: off means nothing reaches Slack and Slack can't reach HitchQuill. */
	enabled: boolean;
	asks: boolean;
	notifications: boolean;
	approvals: boolean;
	remoteControl: boolean;
	/** Needs remoteControl. */
	startChats: boolean;
};

export type SlackPolicyDoc = SlackSwitches & {
	/** 0 until an admin saves for the first time. */
	version: number;
	updatedAt?: string;
	updatedBy?: string;
	/** Whether the server has its Slack tokens. */
	configured: { bot: boolean; socket: boolean };
	/** What applies while nothing has been saved. */
	defaults: SlackSwitches;
};

export const SWITCH_KEYS = [
	"enabled",
	"asks",
	"notifications",
	"approvals",
	"remoteControl",
	"startChats",
] as const satisfies readonly (keyof SlackSwitches)[];

const FALLBACK: SlackSwitches = {
	enabled: true,
	asks: true,
	notifications: true,
	approvals: true,
	remoteControl: true,
	startChats: true,
};

const switchesFrom = (
	value: unknown,
	fallback: SlackSwitches,
): SlackSwitches => {
	const source = (value && typeof value === "object" ? value : {}) as Record<
		string,
		unknown
	>;
	const out = { ...fallback };
	for (const key of SWITCH_KEYS)
		if (typeof source[key] === "boolean") out[key] = source[key] as boolean;
	return out;
};

/** The server's answer, with anything missing or odd filled in safely. */
export function normaliseDoc(raw: unknown): SlackPolicyDoc {
	const source = (raw && typeof raw === "object" ? raw : {}) as Record<
		string,
		unknown
	>;
	const defaults = switchesFrom(source.defaults, FALLBACK);
	const configured = (
		source.configured && typeof source.configured === "object"
			? source.configured
			: {}
	) as Record<string, unknown>;
	return {
		...switchesFrom(source, defaults),
		version:
			typeof source.version === "number" && Number.isFinite(source.version)
				? source.version
				: 0,
		...(typeof source.updatedAt === "string" && source.updatedAt
			? { updatedAt: source.updatedAt }
			: {}),
		...(typeof source.updatedBy === "string" && source.updatedBy
			? { updatedBy: source.updatedBy }
			: {}),
		configured: {
			bot: configured.bot === true,
			socket: configured.socket === true,
		},
		defaults,
	};
}

export const isConnected = (doc: SlackPolicyDoc) =>
	doc.configured.bot && doc.configured.socket;

export const draftFromDoc = (doc: SlackPolicyDoc): SlackSwitches => ({
	enabled: doc.enabled,
	asks: doc.asks,
	notifications: doc.notifications,
	approvals: doc.approvals,
	remoteControl: doc.remoteControl,
	startChats: doc.startChats,
});

export const isDirty = (draft: SlackSwitches, doc: SlackPolicyDoc): boolean =>
	SWITCH_KEYS.some((key) => draft[key] !== doc[key]);

export const isDefault = (draft: SlackSwitches, doc: SlackPolicyDoc): boolean =>
	SWITCH_KEYS.every((key) => draft[key] === doc.defaults[key]);

/** Starting new chats needs remote control, so turning that off turns it off too. */
export function setSwitch(
	draft: SlackSwitches,
	key: keyof SlackSwitches,
	on: boolean,
): SlackSwitches {
	const next = { ...draft, [key]: on };
	if (key === "remoteControl" && !on) next.startChats = false;
	return next;
}

export const savePayload = (draft: SlackSwitches, doc: SlackPolicyDoc) => ({
	enabled: draft.enabled,
	asks: draft.asks,
	notifications: draft.notifications,
	approvals: draft.approvals,
	remoteControl: draft.remoteControl,
	startChats: draft.remoteControl && draft.startChats,
	expectedVersion: doc.version,
});

export const LABELS: Record<keyof SlackSwitches, string> = {
	enabled: "Slack for everyone",
	asks: "Ask for tasks",
	notifications: "Notifications",
	approvals: "Approvals from Slack",
	remoteControl: "Remote control",
	startChats: "Start new chats from Slack",
};

const word = (on: boolean) => (on ? "on" : "off");

export function changeSummary(draft: SlackSwitches, doc: SlackPolicyDoc) {
	return SWITCH_KEYS.filter((key) => draft[key] !== doc[key]).map(
		(key) => `${LABELS[key]}: ${word(doc[key])} → ${word(draft[key])}`,
	);
}
