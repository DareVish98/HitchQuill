/**
 * What the daemon sent to each connected window recently, by kind of message.
 *
 * The daemon closes a window that has more than 64 MB waiting (see
 * `writeWithinBacklog`), and every chat in that window then loses its
 * connection. That line used to say only how much was waiting, not what it was
 * made of, so there was nothing to say which events to stop sending. This keeps
 * a minute of per-kind totals for each window so the line can.
 */

const WINDOW_MS = 60_000;
const BUCKET_MS = 5_000;
const MAX_KINDS = 64;
const OTHER = "other";

type Tally = { bytes: number; messages: number };
type Bucket = { startedAt: number; kinds: Map<string, Tally> };
type Window = { buckets: Bucket[]; largest?: { kind: string; bytes: number } };

export type KindTotal = { kind: string; bytes: number; messages: number };
export type BacklogSummary = {
	bytes: number;
	messages: number;
	kinds: KindTotal[];
	largest?: { kind: string; bytes: number };
};

/** A short, stable name for a message: its method, the event inside a session
 * update, or a reply named after the request it answers. */
export function describeMessage(
	message: unknown,
	requestMethod?: string,
): string {
	if (!message || typeof message !== "object") return OTHER;
	const value = message as {
		id?: unknown;
		method?: unknown;
		params?: { event?: { type?: unknown; event?: { type?: unknown } } };
	};
	if (typeof value.method !== "string")
		return value.id !== undefined
			? `reply:${requestMethod ?? "unknown request"}`
			: OTHER;
	if (value.method !== "session/update") return value.method;
	const event = value.params?.event;
	const type = typeof event?.type === "string" ? event.type : "unknown";
	// A sub-agent task update names what happened to the task.
	const inner =
		type === "task" && typeof event?.event?.type === "string"
			? `:${event.event.type}`
			: "";
	return `session/update:${type}${inner}`;
}

export class BacklogLedger {
	private readonly windows = new WeakMap<object, Window>();

	record(
		client: object,
		kind: string,
		bytes: number,
		now: number = Date.now(),
	): void {
		let window = this.windows.get(client);
		if (!window) {
			window = { buckets: [] };
			this.windows.set(client, window);
		}
		const last = window.buckets.at(-1);
		let bucket = last;
		if (!bucket || now - bucket.startedAt >= BUCKET_MS) {
			bucket = { startedAt: now, kinds: new Map() };
			window.buckets.push(bucket);
		}
		while (
			window.buckets.length > 0 &&
			now - (window.buckets[0] as Bucket).startedAt > WINDOW_MS
		)
			window.buckets.shift();
		const name =
			bucket.kinds.has(kind) || bucket.kinds.size < MAX_KINDS ? kind : OTHER;
		const tally = bucket.kinds.get(name) ?? { bytes: 0, messages: 0 };
		tally.bytes += bytes;
		tally.messages += 1;
		bucket.kinds.set(name, tally);
		if (!window.largest || bytes > window.largest.bytes)
			window.largest = { kind, bytes };
	}

	summary(client: object, now: number = Date.now()): BacklogSummary {
		const window = this.windows.get(client);
		const totals = new Map<string, Tally>();
		let bytes = 0;
		let messages = 0;
		for (const bucket of window?.buckets ?? []) {
			if (now - bucket.startedAt > WINDOW_MS) continue;
			for (const [kind, tally] of bucket.kinds) {
				const total = totals.get(kind) ?? { bytes: 0, messages: 0 };
				total.bytes += tally.bytes;
				total.messages += tally.messages;
				totals.set(kind, total);
				bytes += tally.bytes;
				messages += tally.messages;
			}
		}
		return {
			bytes,
			messages,
			kinds: [...totals.entries()]
				.map(([kind, tally]) => ({ kind, ...tally }))
				.sort((a, b) => b.bytes - a.bytes),
			...(window?.largest ? { largest: window.largest } : {}),
		};
	}
}

const megabytes = (bytes: number) =>
	bytes >= 1_048_576
		? `${(bytes / 1_048_576).toFixed(1)} MB`
		: `${Math.max(1, Math.round(bytes / 1024))} KB`;

/** One line saying what a window was sent in the last minute. */
export function formatBacklogSummary(summary: BacklogSummary, top = 6): string {
	if (summary.messages === 0) return "nothing sent in the last minute";
	const parts = summary.kinds
		.slice(0, top)
		.map(
			(item) =>
				`${item.kind} ${megabytes(item.bytes)} (${item.messages.toLocaleString("en-US")})`,
		);
	const largest = summary.largest
		? `; largest single message ${summary.largest.kind} ${megabytes(summary.largest.bytes)}`
		: "";
	return `last minute sent ${megabytes(summary.bytes)} in ${summary.messages.toLocaleString("en-US")} messages: ${parts.join(", ")}${largest}`;
}
