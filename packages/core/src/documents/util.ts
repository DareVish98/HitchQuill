/** The largest of `values`, or `floor` when there are none. Unlike
 * `Math.max(...values)` it never overflows the call stack on a huge list. */
export function maxOf(values: Iterable<number>, floor = 0): number {
	let best = Number.NEGATIVE_INFINITY;
	for (const value of values) if (value > best) best = value;
	return best === Number.NEGATIVE_INFINITY ? floor : best;
}

/** `target.push(...items)` without passing every item as a call argument. */
export function pushAll<T>(target: T[], items: Iterable<T>): void {
	for (const item of items) target.push(item);
}
