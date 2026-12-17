/** Whether HitchQuill may suggest memory from how people use it, per edition. */
export type MemoryPolicyDoc = {
	developer: boolean;
	business: boolean;
	/** 0 until an admin saves for the first time. */
	version: number;
	updatedAt?: string;
	updatedBy?: string;
	/** What each edition gets while nothing has been saved. */
	defaults: { developer: boolean; business: boolean };
};

export type MemoryDraft = { developer: boolean; business: boolean };

export const draftFromDoc = (doc: MemoryPolicyDoc): MemoryDraft => ({
	developer: doc.developer,
	business: doc.business,
});

export const isDirty = (draft: MemoryDraft, doc: MemoryPolicyDoc): boolean =>
	draft.developer !== doc.developer || draft.business !== doc.business;

export const savePayload = (draft: MemoryDraft, doc: MemoryPolicyDoc) => ({
	developer: draft.developer,
	business: draft.business,
	expectedVersion: doc.version,
});

const word = (on: boolean) => (on ? "on" : "off");

export function changeSummary(draft: MemoryDraft, doc: MemoryPolicyDoc) {
	const lines: string[] = [];
	if (draft.developer !== doc.developer)
		lines.push(
			`Developers: suggested memory ${word(doc.developer)} → ${word(draft.developer)}`,
		);
	if (draft.business !== doc.business)
		lines.push(
			`Business: suggested memory ${word(doc.business)} → ${word(draft.business)}`,
		);
	return lines;
}

/** What the choice means for people, in plain sentences. */
export function describeEffect(draft: MemoryDraft): string[] {
	const lines = [
		"People still have to switch suggested memory on for themselves. Until they do, HitchQuill reads nothing.",
	];
	if (!draft.developer || !draft.business)
		lines.push(
			`${[!draft.developer ? "Developers" : "", !draft.business ? "Business users" : ""].filter(Boolean).join(" and ")} cannot turn it on. Their app stops reading chats, and rules they already accepted are not used. Rules they wrote themselves are not affected.`,
		);
	return lines;
}
