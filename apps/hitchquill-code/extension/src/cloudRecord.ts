/**
 * Which lines of a chat's local record belong to a cloud task. New ones carry a
 * flag; ones written before it existed are recognised by what they say, so a
 * chat that already ran a cloud task gets its lines back too.
 */

type Entry = { role: string; text: string; cloud?: boolean };

export function isCloudEntry(item: Entry): boolean {
	if (item.cloud === true) return true;
	// What the person typed: "/cloud --budget 10 …".
	if (item.role === "user") return /^\/cloud(\s|$)/.test(item.text);
	// What HitchQuill said about it.
	if (item.role === "notice")
		return /^(Cloud task\b|Started a cloud task\b)/.test(item.text);
	return false;
}
