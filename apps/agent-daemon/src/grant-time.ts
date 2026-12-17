/** How long a chat keeps what the person allowed for another app or browser
 * tab (control, screenshots, recordings) and its picked tab, counted from the
 * last use. The person sets it in HitchQuill's settings; the extension passes it
 * to the daemon as HITCHQUILL_APP_GRANT_MINUTES. */
export const DEFAULT_GRANT_MINUTES = 30;
export const MIN_GRANT_MINUTES = 5;
export const MAX_GRANT_MINUTES = 480;

/** The configured time in whole minutes, kept within the allowed range; the
 * default when it is missing or not a number. */
export function grantMinutes(
	env: Record<string, string | undefined> = process.env,
): number {
	const raw = env.HITCHQUILL_APP_GRANT_MINUTES;
	if (raw === undefined || raw.trim() === "") return DEFAULT_GRANT_MINUTES;
	const value = Number(raw);
	if (!Number.isFinite(value)) return DEFAULT_GRANT_MINUTES;
	return Math.min(
		MAX_GRANT_MINUTES,
		Math.max(MIN_GRANT_MINUTES, Math.round(value)),
	);
}
