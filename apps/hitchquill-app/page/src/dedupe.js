// One request to the host for many askers: while a read is on its way, the
// same read again (same kind, same fields) waits for that answer instead of
// asking the host a second time. Each asker gets a copy of its own, so one
// that changes its answer never changes another's. Only reads are shared;
// anything that changes something always goes to the host.

/** Reads that answer the same to everyone who asks at the same moment. */
export const SHARED_READS = new Set([
	"account.connection",
	"admin.status",
	"chat.list",
	"chat.open",
	"chat.settings",
	"chat.skills",
	"chat.usage",
	"headquarters.attention",
	"headquarters.world",
	"orchestrations.list",
	"review.snapshot",
	"scheduled.snapshot",
	"workspace.list",
]);

/**
 * @param {(kind: string, fields: Record<string, unknown>) => Promise<any>} send
 * @param {Set<string>} [shared]
 */
export function sharedReads(send, shared = SHARED_READS) {
	/** The askers waiting on each read on its way.
	 * @type {Map<string, Array<{ resolve: (value: any) => void, reject: (error: unknown) => void }>>} */
	const waiting = new Map();
	/** @param {string} kind @param {Record<string, unknown>} [fields] */
	return (kind, fields = {}) => {
		if (!shared.has(kind)) return send(kind, fields);
		let key;
		try {
			key = `${kind}\n${JSON.stringify(fields)}`;
		} catch {
			return send(kind, fields);
		}
		const askers = waiting.get(key);
		/** @type {Promise<any>} */
		const mine = new Promise((resolve, reject) => {
			if (askers) askers.push({ resolve, reject });
			else waiting.set(key, [{ resolve, reject }]);
		});
		if (askers) return mine;
		send(kind, fields).then(
			(value) => {
				const all = waiting.get(key) ?? [];
				waiting.delete(key);
				// Copies made before anyone sees the answer: the first asker
				// has the answer itself, every other one a copy.
				const answers = all.map((_, index) => (index ? copy(value) : value));
				for (const [index, asker] of all.entries())
					asker.resolve(answers[index]);
			},
			(error) => {
				const all = waiting.get(key) ?? [];
				waiting.delete(key);
				for (const asker of all) asker.reject(error);
			},
		);
		return mine;
	};
}

/** @param {any} value */
function copy(value) {
	if (value === null || typeof value !== "object") return value;
	try {
		return structuredClone(value);
	} catch {
		return value;
	}
}
