import { z } from "zod";

/**
 * Whether HitchQuill may suggest memory from how people use it, per edition. A
 * person still has to switch it on for themselves; this only says whether the
 * switch is available. Left unset, developers may and business users may not
 * until the deployment turns it on (`HITCHQUILL_LEARNED_MEMORY=enabled`).
 */
export const MemoryPolicyInput = z
	.object({
		developer: z.boolean(),
		business: z.boolean(),
		/** The version the admin was looking at; a newer one means someone else saved first. */
		expectedVersion: z.number().int().nonnegative().optional(),
	})
	.strict();

export type MemoryPolicy = { developer: boolean; business: boolean };

/** The setting when an admin has not decided. */
export function defaultMemoryPolicy(
	env: NodeJS.ProcessEnv = process.env,
): MemoryPolicy {
	return {
		developer: true,
		business: env.HITCHQUILL_LEARNED_MEMORY === "enabled",
	};
}

/** A stored document read back safely: a missing or odd value is the default. */
export function readMemoryPolicy(
	document: unknown,
	env: NodeJS.ProcessEnv = process.env,
): MemoryPolicy {
	const fallback = defaultMemoryPolicy(env);
	if (!document || typeof document !== "object") return fallback;
	const value = document as Record<string, unknown>;
	return {
		developer:
			typeof value.developer === "boolean"
				? value.developer
				: fallback.developer,
		business:
			typeof value.business === "boolean" ? value.business : fallback.business,
	};
}
