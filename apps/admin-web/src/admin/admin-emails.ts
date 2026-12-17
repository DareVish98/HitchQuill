/**
 * The Admins panel's logic, apart from how it is drawn: reading the emails an
 * admin typed or pasted, and what saving would change.
 */

export type AdminsDoc = {
	/** Added on this site. */
	emails: string[];
	/** 0 until an admin saves for the first time. */
	version: number;
	updatedAt?: string;
	updatedBy?: string;
	/** Named in the server's own settings; not changed here. */
	configured: string[];
};

const EMAIL = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
export const MAX_ADMINS = 100;

/** Splits what was typed or pasted (commas, semicolons, spaces, new lines). */
export function readEmails(text: string): { good: string[]; bad: string[] } {
	const good: string[] = [];
	const bad: string[] = [];
	for (const piece of text.split(/[\s,;]+/)) {
		const word = piece.trim().replace(/^<|>$/g, "");
		if (!word) continue;
		const email = word.toLowerCase();
		if (!EMAIL.test(email) || email.length > 254) bad.push(word);
		else if (!good.includes(email)) good.push(email);
	}
	return { good, bad };
}

/** Adds addresses to a list, each once, sorted. Says how many were new. */
export function addEmails(
	list: string[],
	more: string[],
): { list: string[]; added: number } {
	const next = new Set(list);
	let added = 0;
	for (const email of more)
		if (!next.has(email)) {
			next.add(email);
			added++;
		}
	return { list: [...next].sort(), added };
}

export function removeEmail(list: string[], email: string): string[] {
	return list.filter((item) => item !== email);
}

const same = (a: string[], b: string[]) =>
	a.length === b.length &&
	[...a].sort().join("\n") === [...b].sort().join("\n");

export function isDirty(list: string[], doc: AdminsDoc): boolean {
	return !same(list, doc.emails);
}

export function changeSummary(list: string[], doc: AdminsDoc): string[] {
	return [
		...list
			.filter((email) => !doc.emails.includes(email))
			.map((email) => `Make ${email} an admin`),
		...doc.emails
			.filter((email) => !list.includes(email))
			.map((email) => `Remove ${email} as an admin`),
	];
}

export function savePayload(list: string[], doc: AdminsDoc) {
	return { emails: list, expectedVersion: doc.version };
}
