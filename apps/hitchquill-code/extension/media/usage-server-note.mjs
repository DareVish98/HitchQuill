/**
 * What the Usage page says when the server counts a different amount for the
 * person than the page shows. The page can only show what this computer has
 * a record of; the server adds up every computer and everything ever reported.
 *
 * `local` is what the page shows for the period, `server` what the server
 * counts, both in US dollars. A gap smaller than a dollar or 2% of the
 * server's figure is rounding and time zones, and says nothing.
 */
export function serverGapNote(local, server) {
	const shown = Number(local);
	const counted = Number(server);
	if (!Number.isFinite(shown) || !Number.isFinite(counted)) return null;
	const gap = counted - shown;
	if (Math.abs(gap) < Math.max(1, counted * 0.02)) return null;
	const money = (value) =>
		new Intl.NumberFormat("en-US", {
			style: "currency",
			currency: "USD",
			maximumFractionDigits: value >= 100 ? 0 : 2,
		}).format(value);
	return gap > 0
		? `Your account total on the server for this period is ${money(counted)}. The ${money(gap)} not shown here is from other computers, or from chats removed before HitchQuill kept a record of them.`
		: `Your account total on the server for this period is ${money(counted)}, ${money(-gap)} less than shown here. Some spend from this computer has not reached the server yet; it is sent once a day.`;
}
