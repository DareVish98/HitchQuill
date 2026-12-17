import { createHash } from "node:crypto";

/**
 * A daemon that cannot start (its saved history was encrypted with another key)
 * leaves a marker in its registry so the app doesn't start it again every few
 * seconds. The marker used to last until someone pressed "Try again": a failure
 * from a key that no longer exists kept a window from ever starting, long after
 * the key it needed was back.
 *
 * The marker now records which key the failure happened with (a hash, never the
 * key), and stops a launch only while that same key is in use.
 */
export function historyKeyFingerprint(key?: string): string {
	return key
		? createHash("sha256")
				.update("hitchquill-startup-failure-key\0")
				.update(key)
				.digest("hex")
				.slice(0, 24)
		: "none";
}

/** Whether a recorded startup failure should still stop a launch. A marker
 * written before keys were recorded never does: it gets one more try, and if
 * that fails too, the new marker carries its key. */
export function startupFailureApplies(
	record: { startupFailureCode?: string; startupFailureKeyId?: string },
	currentKey?: string,
): boolean {
	if (!record.startupFailureCode) return false;
	if (!record.startupFailureKeyId) return false;
	return record.startupFailureKeyId === historyKeyFingerprint(currentKey);
}
