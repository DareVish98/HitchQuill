type ActivityItem = {
	id: string;
	activityAt?: string;
	createdAt?: string;
};

type PromptActivity = {
	createdAt: string;
	history?: ReadonlyArray<{ role: string; createdAt: string }>;
};

type SessionActivity = {
	createdAt: string;
	runs: ReadonlyArray<{ startedAt: string }>;
	messages: ReadonlyArray<{ role: string; createdAt: string }>;
};

function timestamp(value?: string): number {
	const parsed = value ? Date.parse(value) : Number.NaN;
	return Number.isFinite(parsed) ? parsed : 0;
}

/** Model, tool, and sub-agent updates change session.updatedAt, but must not
 * reshuffle chats. Only a newly submitted user prompt counts as activity. */
export function chatNavigatorActivityAt(
	draft?: PromptActivity,
	session?: SessionActivity,
): string {
	const draftPrompt = draft?.history?.findLast(
		(message) => message.role === "user",
	)?.createdAt;
	// Drafts record queued prompts immediately. Runs also cover prompts sent
	// from the native Agents window, which does not update draft.history.
	const sessionPrompt =
		session?.runs.at(-1)?.startedAt ??
		session?.messages.findLast((message) => message.role === "user")?.createdAt;
	const latestPrompt = [draftPrompt, sessionPrompt].sort(
		(left, right) => timestamp(right) - timestamp(left),
	)[0];
	return latestPrompt ?? draft?.createdAt ?? session?.createdAt ?? "";
}

/** Keep drafts and saved chats in one most-recently-active order. */
export function sortChatNavigatorItems<T extends ActivityItem>(
	items: T[],
): T[] {
	return [...items].sort(
		(left, right) =>
			timestamp(right.activityAt) - timestamp(left.activityAt) ||
			timestamp(right.createdAt) - timestamp(left.createdAt) ||
			left.id.localeCompare(right.id),
	);
}
