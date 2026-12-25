// Timings for the page, so a slow tab or chat can be measured instead of
// guessed: every request to the host (kind, how long it took) and every
// screen shown (how long until no request it started is still waiting).
// Nothing is sent anywhere; scripts/perf.mjs reads `window.hqPerf`.

/** @typedef {{ kind: string, started: number, ms?: number, cached?: boolean }} RequestTiming */

const MAX = 2000;
/** @type {RequestTiming[]} */
const requests = [];
let inFlight = 0;
/** @type {Set<() => void>} */
const idleWaiters = new Set();

/** A request to the host starts; call the returned function when it ends.
 * @param {string} kind */
export function timeRequest(kind) {
	/** @type {RequestTiming} */
	const entry = { kind, started: performance.now() };
	requests.push(entry);
	if (requests.length > MAX) requests.shift();
	inFlight++;
	return () => {
		entry.ms = Math.round(performance.now() - entry.started);
		inFlight--;
		if (inFlight === 0) for (const waiter of [...idleWaiters]) waiter();
	};
}

/** A request answered from the page's own copy, without going to the host.
 * @param {string} kind */
export function noteCached(kind) {
	requests.push({ kind, started: performance.now(), ms: 0, cached: true });
	if (requests.length > MAX) requests.shift();
}

/** Resolves once no request is waiting and the page has drawn twice. */
export function settled() {
	return new Promise((resolve) => {
		const done = () => {
			idleWaiters.delete(done);
			// Answers draw in the frame after they arrive; a request that
			// answer starts counts too.
			requestAnimationFrame(() =>
				requestAnimationFrame(() => {
					if (inFlight > 0) idleWaiters.add(done);
					else resolve(undefined);
				}),
			);
		};
		if (inFlight === 0) done();
		else idleWaiters.add(done);
	});
}

/** Requests since `from` (a performance.now() time). @param {number} from */
export function requestsSince(from) {
	return requests.filter((entry) => entry.started >= from);
}

/** @type {any} */ (window).hqPerf = {
	requests,
	settled,
	requestsSince,
	get inFlight() {
		return inFlight;
	},
};
