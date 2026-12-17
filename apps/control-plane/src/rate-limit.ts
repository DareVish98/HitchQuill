/**
 * A small in-memory limiter (no dependencies). It is per process, so with N
 * replicas a person can do up to N times the limit; that is fine for what it is
 * for, which is stopping one account from hammering an expensive endpoint.
 */

type Window = { count: number; resetAt: number };

export class RateLimiter {
	private readonly windows = new Map<string, Window>();

	constructor(private readonly maxKeys = 20_000) {}

	/** Counts one request against `key`. `retryAfterSeconds` is set when refused. */
	take(
		key: string,
		limit: number,
		windowMs: number,
		now: number,
	): { allowed: boolean; retryAfterSeconds?: number } {
		if (limit <= 0) return { allowed: true };
		let entry = this.windows.get(key);
		if (!entry || entry.resetAt <= now) {
			if (this.windows.size >= this.maxKeys) this.prune(now);
			entry = { count: 0, resetAt: now + windowMs };
			this.windows.set(key, entry);
		}
		if (entry.count >= limit)
			return {
				allowed: false,
				retryAfterSeconds: Math.max(
					1,
					Math.ceil((entry.resetAt - now) / 1_000),
				),
			};
		entry.count += 1;
		return { allowed: true };
	}

	private prune(now: number): void {
		for (const [key, entry] of this.windows)
			if (entry.resetAt <= now) this.windows.delete(key);
		// Still full of live windows: drop the oldest so memory stays bounded.
		if (this.windows.size >= this.maxKeys) {
			let drop = Math.ceil(this.maxKeys / 10);
			for (const key of this.windows.keys()) {
				this.windows.delete(key);
				if (--drop <= 0) break;
			}
		}
	}
}

/** Per-user limits per minute; 0 turns a limit off. Overridable by environment. */
export type RateLimitConfig = {
	/** Any authenticated request. */
	perMinute: number;
	/** Publishing or updating an artifact. */
	artifactPublishPerMinute: number;
	/** Submitting feedback (each can carry 8 MiB of attachments). */
	feedbackPerHour: number;
	/** Open server-sent event streams per person. */
	eventStreamsPerUser: number;
};

export function rateLimitConfig(
	env: NodeJS.ProcessEnv = process.env,
): RateLimitConfig {
	const number = (name: string, fallback: number) => {
		const raw = env[name];
		if (raw === undefined || raw === "") return fallback;
		const value = Number(raw);
		return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
	};
	return {
		perMinute: number("HITCHQUILL_RATE_LIMIT_PER_MINUTE", 1_200),
		artifactPublishPerMinute: number(
			"HITCHQUILL_RATE_LIMIT_ARTIFACT_PUBLISH_PER_MINUTE",
			30,
		),
		feedbackPerHour: number("HITCHQUILL_RATE_LIMIT_FEEDBACK_PER_HOUR", 10),
		eventStreamsPerUser: number("HITCHQUILL_MAX_EVENT_STREAMS_PER_USER", 3),
	};
}
