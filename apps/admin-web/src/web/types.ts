export type Health = {
	status: string;
	ready: boolean;
	database: { ok: boolean; latencyMs?: number; error?: string };
	databaseConfigured: boolean;
	objectStorageConfigured: boolean;
	oidcConfigured: boolean;
};

export type Identity = {
	userId: string;
	name?: string;
	tenantId: string;
	roles: string[];
	teams: string[];
	edition?: string;
	csrfToken?: string;
};

export type DayFigures = {
	day: string;
	cost_micros: string;
	requests: string;
	tokens: string;
};

export type Dashboard = {
	totals: {
		input_tokens: string;
		output_tokens: string;
		cost_micros: string;
		unpriced_requests?: string;
	};
	breakdown: Array<{
		provider_id: string;
		model_id: string;
		cost_micros: string;
		requests: string;
		unpriced_requests?: string;
		/** Added with the daily chart; an older server leaves them out. */
		input_tokens?: string;
		output_tokens?: string;
		daily?: DayFigures[];
	}>;
	daily?: DayFigures[];
	denials: string;
	privacy: string;
};

export type OwnCall = {
	at: string;
	modelId: string;
	inputTokens: number;
	outputTokens: number;
	costMicros: string;
	priceUnavailable?: boolean;
	latencyMs: number | null;
	autoRouted?: boolean;
	escalated?: boolean;
	failed?: boolean;
};

export type BudgetBump = {
	id: string;
	scope_type: string;
	scope_id: string;
	amount_micros: string;
	period_type: string;
	reason: string;
	status: string;
	version: number;
	actions: Array<{
		id: string;
		actorId: string;
		action: string;
		comment?: string;
		createdAt: string;
	}>;
};

export type HarnessCatalogEntry = {
	id: string;
	harnessId: string;
	name: string;
	version: string;
	manifestDigest: string;
	signingKeyId: string;
	transportType: string;
	capabilities: string[];
	brokeredTools: string[];
	license: string;
	revoked: boolean;
};

export type HarnessPolicy = {
	customHarnesses: "allow" | "signed-only" | "deny";
	pinnedVersions: Record<string, string>;
	minimumVersions?: Record<string, string>;
	revokedDigests: string[];
	remoteEndpoints: boolean;
};

/** The body as JSON, or null when it is empty (never throws on "no content"). */
export async function jsonOrNull<T>(response: Response): Promise<T | null> {
	const text = await response.text();
	return text.trim() ? (JSON.parse(text) as T) : null;
}
