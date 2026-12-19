import { isBusiness } from "./edition";
import { shellOn } from "./windows";

/**
 * A status item's name. The app layout keeps only footer entries in its
 * status bar; in the developer view these tools (branch, cloud, provider,
 * memory, keep-awake) belong there too, so they are named as footer entries.
 */
export function statusName(label: string): string {
	return !isBusiness() && shellOn()
		? `HitchQuill: footer ${label}`
		: `HitchQuill ${label}`;
}
