export type Identity = {
	userId: string;
	tenantId: string;
	roles: string[];
	teams: string[];
	edition?: string;
	name?: string;
	csrfToken?: string;
};

export type Range = { from: string; to: string };
export type Overview = {
	range: Range;
	totals: {
		costMicros: string;
		inputTokens: number;
		outputTokens: number;
		cachedTokens: number;
		requests: number;
		/** Model calls whose model has no price (their cost is unknown). */
		unpricedRequests?: number;
		activeUsers: number;
		cacheHitRate: number;
	};
	daily: Array<{
		day: string;
		costMicros: string;
		tokens: number;
		requests: number;
		activeUsers: number;
	}>;
};
export type UserRow = {
	userId: string;
	name?: string;
	/** Holds the admin role; shown instead of the edition. */
	admin?: boolean;
	edition: string;
	costMicros: string;
	inputTokens: number;
	outputTokens: number;
	requests: number;
	unpricedRequests?: number;
	topModel: string;
	lastActive: string;
};
export type UserDetail = {
	userId: string;
	name?: string;
	daily: Array<{
		day: string;
		costMicros: string;
		tokens: number;
		requests: number;
	}>;
	models: Array<{
		modelId: string;
		providerId: string;
		costMicros: string;
		tokens: number;
		requests: number;
		unpricedRequests?: number;
	}>;
	/** What they use it for, by task type. */
	categories?: Array<{
		category: string;
		requests: number;
		costMicros: string;
	}>;
	/** Connectors, skills and tools they use, by name and count. */
	features?: Array<{ kind: string; id: string; calls: number }>;
	/** Newest events first: identifiers and counts only, never text. */
	activity?: ActivityItem[];
};
export type ActivityItem = {
	at: string;
	kind: string;
	modelId: string;
	category?: string;
	name?: string;
	tokens: number;
	costMicros: string;
	priceUnavailable?: boolean;
	latencyMs: number | null;
	autoRouted: boolean;
	escalated: boolean;
	failed: boolean;
};
export type ModelRow = {
	modelId: string;
	providerId: string;
	costMicros: string;
	tokens: number;
	tokenShare: number;
	requests: number;
	unpricedRequests?: number;
	avgLatencyMs: number | null;
	errorRate: number;
	autoRouteShare: number;
	escalations: number;
};
export type Features = {
	editions: Array<{
		edition: string;
		costMicros: string;
		requests: number;
		users: number;
	}>;
	topMcpServers: FeatureRow[];
	topSkills: FeatureRow[];
	topTools: FeatureRow[];
};
export type FeatureRow = { id: string; calls: number; users: number };
export type CatalogEntry = {
	id: string;
	kind: "mcp" | "skill";
	name?: string;
	description: string;
	command?: string;
	url?: string;
	authType: "none" | "oauth" | "token" | "databricks";
	/** For an access-token connector: the header the token travels in. */
	tokenHeader?: string;
	oauthClientId?: string;
	oauthAuthorizationUrl?: string;
	oauthTokenUrl?: string;
	oauthScopes?: string[];
	oauthRedirectUri?: string;
	defaultEnabled: boolean;
};
export const GENERAL_CATEGORIES = [
	"exploration",
	"documentation",
	"implementation",
	"planning",
] as const;
export const TASK_TYPES = [
	"quick-answer",
	"document",
	"spreadsheet",
	"presentation",
	"dashboard",
	"campaign-review",
	"plan",
	"script",
] as const;
export const CATEGORIES = [...GENERAL_CATEGORIES, ...TASK_TYPES] as const;
export type Category = (typeof CATEGORIES)[number];
/** General chains are required; a task type left out uses its general chain. */
export type RoutingTable = Record<
	(typeof GENERAL_CATEGORIES)[number],
	string[]
> &
	Partial<Record<(typeof TASK_TYPES)[number], string[]>>;
/** Where a person stands, sent with each waiting request so an approver can decide. */
export type BudgetBumpContext = {
	limitMicros: string;
	startingLimitMicros: string;
	usedMicros: string;
	usedPercent: number;
	/** The limit if this request is approved. */
	newLimitMicros: string;
	earlierApprovedMicros: string[];
	resetsAt: string;
	limitsEnabled: boolean;
};

export type BudgetBumpAction = {
	actorId: string;
	actorRole: string;
	action: string;
	stage: number;
	comment?: string | null;
	createdAt: string;
};

export type BudgetBump = {
	id: string;
	requester_id: string;
	scope_type: string;
	scope_id: string;
	amount_micros: string;
	period_type: string;
	reason: string;
	expires_at?: string;
	required_stages: number;
	current_stage: number;
	version: number;
	status?: string;
	edition?: string;
	created_at?: string;
	actions?: BudgetBumpAction[];
	/** Present on a waiting request for a person's own usage. */
	context?: BudgetBumpContext;
};

/** Where one person stands against their monthly limit, and whose limit it is. */
export type PersonLimit = {
	userId: string;
	edition: "developer" | "business";
	/** False when limits are switched off for their edition. */
	limitsEnabled: boolean;
	editionStartingLimitMicros: string;
	/** Their own starting limit, or null when they follow the edition. */
	personalLimitMicros: string | null;
	approvedBumpMicros: string;
	/** What applies this month: the starting limit plus approved bumps. */
	limitMicros: string;
	usedMicros: string;
	usedPercent: number;
	autoApproveMaxLimitMicros: string;
	resetsAt: string;
	version: number;
};

export type PersonLimitEntry = {
	userId: string;
	limitMicros: string;
	version: number;
	updatedAt: string;
};

export class ApiError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

/** JSON call to the control plane; throws a plain-language error on failure. */
export async function api<T>(
	path: string,
	init: { method?: string; body?: unknown; csrf?: string } = {},
): Promise<T> {
	const response = await fetch(`/api${path}`, {
		method: init.method ?? "GET",
		credentials: "include",
		headers: {
			...(init.body === undefined
				? {}
				: { "content-type": "application/json" }),
			...(init.csrf ? { "x-csrf-token": init.csrf } : {}),
		},
		...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
	});
	const type = response.headers.get("content-type") ?? "";
	const body = type.includes("json") ? await response.json() : undefined;
	if (!response.ok)
		throw new ApiError(
			response.status,
			(body as { error?: string } | undefined)?.error ??
				`The service answered ${response.status}`,
		);
	return body as T;
}

/**
 * Dollars for display. A single cached call costs a fraction of a cent, so
 * anything under a cent keeps four decimals ("US$0.0026"), not "US$0.00",
 * which reads as free. Under $10 shows cents; from $10 up, whole dollars.
 */
export const usd = (micros: string | number) => {
	const amount = Number(micros);
	const small = amount > 0 && amount < 10_000;
	return new Intl.NumberFormat(undefined, {
		style: "currency",
		currency: "USD",
		...(small
			? { minimumFractionDigits: 4, maximumFractionDigits: 4 }
			: { maximumFractionDigits: amount < 10_000_000 ? 2 : 0 }),
	}).format(amount / 1_000_000);
};
export const PRICE_UNAVAILABLE = "Price unavailable";

/**
 * A cost for display. A model with no price has an unknown cost, not a zero
 * one, so all-unpriced shows "Price unavailable" and a partly unpriced total
 * says how many calls it leaves out.
 */
export function costLabel(
	micros: string | number,
	unpriced = 0,
	requests = 0,
): string {
	if (unpriced > 0 && unpriced >= requests) return PRICE_UNAVAILABLE;
	return unpriced > 0 ? `${usd(micros)} + ${unpriced} unpriced` : usd(micros);
}
export const compact = (value: number) =>
	new Intl.NumberFormat("en-US", { notation: "compact" }).format(value);
export const percent = (value: number) => `${(value * 100).toFixed(1)}%`;

/** A rolling window of `days`, or with 0 this month from local midnight on
 * the 1st: the same windows the Usage page and the app's Usage count. */
export function rangeQuery(days: number): string {
	const to = new Date();
	const from = days
		? new Date(to.getTime() - days * 24 * 60 * 60 * 1000)
		: new Date(to.getFullYear(), to.getMonth(), 1);
	return `from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`;
}

export type PriceRow = {
	providerId: string;
	modelId: string;
	inputPerMillion: number;
	outputPerMillion: number;
	cacheReadPerMillion: number;
	cacheWritePerMillion: number;
	effectiveAt: string;
};

export type Health = {
	range: Range;
	totals: {
		events: number;
		crashes: number;
		startupFailures: number;
		usersAffected: number;
	};
	daily: Array<{ day: string; events: number }>;
	versions: Array<{ appVersion: string; events: number; users: number }>;
	users: Array<{
		userId: string;
		name?: string;
		admin?: boolean;
		events: number;
		lastSeen: string;
		edition: string;
	}>;
	causes: Array<{
		signal: string;
		exitCode: string;
		errorCode: string;
		phase: string;
		events: number;
	}>;
	latest: Array<{
		at: string;
		userId: string;
		type: string;
		appVersion: string;
		os: string;
		exitCode: number | null;
		signal: string | null;
		phase: string | null;
		errorCode: string | null;
	}>;
};

export const FEEDBACK_STATUSES = [
	["open", "Open"],
	["in_progress", "In progress"],
	["resolved", "Resolved"],
	["wont_fix", "Won't fix"],
] as const;
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number][0];

export type FeedbackReply = {
	id: string;
	name?: string;
	/** The sender's own follow-up, or the team's answer (absent on old ones). */
	author?: "user" | "team";
	text: string;
	createdAt: string;
};

export type FeedbackItem = {
	id: string;
	status?: FeedbackStatus;
	replies?: FeedbackReply[];
	userId: string;
	name?: string;
	edition: string;
	text: string;
	appVersion?: string;
	attachments?: Array<{
		id: string;
		name: string;
		contentType: string;
		sizeBytes: number;
	}>;
	createdAt: string;
};

/** One event in the company-wide feed: counts and identifiers only. */
export type ActivityRow = {
	at: string;
	userId: string;
	name?: string;
	admin?: boolean;
	edition?: string;
	kind: string;
	modelId: string;
	providerId: string;
	category?: string;
	/** The connector, skill or tool, for non-model events. */
	feature?: string;
	source: string;
	inputTokens: number;
	outputTokens: number;
	cachedTokens: number;
	costMicros: string;
	priceUnavailable?: boolean;
	latencyMs: number | null;
	autoRouted: boolean;
	escalated: boolean;
	failed: boolean;
};
