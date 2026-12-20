/**
 * What the cloud task detail tab may ask of the host, checked. The page is
 * not trusted with anything but what is listed here: it names no task (the tab
 * is bound to one), and everything else is a number, a flag, a short search
 * text or one of a few words.
 */

export type LogStreamName = "activity" | "pod";

export type TabLogRequest = {
	reqId: number;
	stream: LogStreamName;
	after?: number;
	limit?: number;
	tail?: boolean;
	q?: string;
};

/** The words a page may use for what to do with its task. */
export type TabActKind =
	| "openMergeRequest"
	| "openBranch"
	| "cancel"
	| "approve"
	| "deny"
	| "always"
	| "openResults"
	| "terminal"
	| "copyBranch"
	| "model";

const KINDS = new Set<string>([
	"openMergeRequest",
	"openBranch",
	"cancel",
	"approve",
	"deny",
	"always",
	"openResults",
	"terminal",
	"copyBranch",
	"model",
]);

/** A log read from the page, or nothing when it is not one. */
export function cleanLogRequest(message: unknown): TabLogRequest | undefined {
	if (!message || typeof message !== "object") return undefined;
	const input = message as Record<string, unknown>;
	const reqId = input.reqId;
	if (typeof reqId !== "number" || !Number.isSafeInteger(reqId) || reqId < 0)
		return undefined;
	if (input.stream !== "activity" && input.stream !== "pod") return undefined;
	const whole = (value: unknown): number | undefined =>
		typeof value === "number" && Number.isFinite(value)
			? Math.max(0, Math.floor(value))
			: undefined;
	const after = whole(input.after);
	const limit = whole(input.limit);
	const q =
		typeof input.q === "string" && input.q.trim()
			? input.q.trim().slice(0, 200)
			: undefined;
	return {
		reqId,
		stream: input.stream,
		...(after !== undefined ? { after } : {}),
		...(limit !== undefined && limit > 0
			? { limit: Math.min(limit, 200) }
			: {}),
		...(input.tail === true ? { tail: true } : {}),
		...(q ? { q } : {}),
	};
}

/** The word the page used for what it wants, or nothing. */
export function cleanActKind(message: unknown): TabActKind | undefined {
	if (!message || typeof message !== "object") return undefined;
	const kind = (message as Record<string, unknown>).kind;
	return typeof kind === "string" && KINDS.has(kind)
		? (kind as TabActKind)
		: undefined;
}

/** The model a "model" action asks for: a plain name, never anything else.
 * The host still checks it is one the person may pick. */
export function cleanModelId(message: unknown): string | undefined {
	if (!message || typeof message !== "object") return undefined;
	const id = (message as Record<string, unknown>).modelId;
	return typeof id === "string" && /^[\w.:/@-]{1,200}$/.test(id)
		? id
		: undefined;
}
