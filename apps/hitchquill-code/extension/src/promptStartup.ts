/** Optional discovery must not hold a submitted message behind a network
 * probe. The daemon still validates the actual run and reports any failure.
 * Immediate errors remain actionable; late rejections are consumed too. */
export function optionalPromptDiscovery<T>(
	discovery: Promise<T>,
	waitMs = 100,
): Promise<T | undefined> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => resolve(undefined), waitMs);
		discovery.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}
