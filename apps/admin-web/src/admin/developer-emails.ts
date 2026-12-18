/**
 * The Developers panel's logic. The list works like the admin list, so
 * reading and editing addresses is shared; only the wording differs.
 */
import type { AdminsDoc } from "./admin-emails";

export type DevelopersDoc = Pick<
	AdminsDoc,
	"emails" | "version" | "updatedAt" | "updatedBy"
>;

export const MAX_DEVELOPERS = 100;

export function developerChanges(list: string[], doc: DevelopersDoc): string[] {
	return [
		...list
			.filter((email) => !doc.emails.includes(email))
			.map((email) => `Make ${email} a developer`),
		...doc.emails
			.filter((email) => !list.includes(email))
			.map((email) => `Put ${email} back on their groups' edition`),
	];
}
