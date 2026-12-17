/** A message as a tile reads it: its role and what was said. */
export interface SaidMessage {
	role: string;
	content?: string;
}

export interface TileExchange {
	user: string;
	assistant: string;
	/** The recent conversation, oldest first, so a tile can be read back through
	 * (the last prompt and answer are also its end). */
	turns?: Array<{ role: "user" | "assistant"; text: string }>;
}

/** How much of the chat a tile carries: its newest messages, each cut. */
const TURNS_KEPT = 16;
const TURN_USER_LIMIT = 600;
const TURN_ASSISTANT_LIMIT = 2_500;

/**
 * The last prompt and the answer to it, as written (paragraphs and lists kept),
 * cut to what a tile can show: the prompt to 400 characters, the answer to 3,000,
 * with the recent conversation (the newest 16 messages) alongside.
 * Messages with nothing said (a turn that only ran tools) and roles other than
 * the two people talk in are skipped.
 */
function exchangeOf(
	messages: ReadonlyArray<SaidMessage> | undefined,
): TileExchange | undefined {
	if (!messages?.length) return undefined;
	const said = messages.filter(
		(message) =>
			(message.role === "assistant" || message.role === "user") &&
			message.content?.trim(),
	);
	let assistant = -1;
	for (let index = said.length - 1; index >= 0; index -= 1) {
		if (said[index]?.role === "assistant") {
			assistant = index;
			break;
		}
	}
	let user = -1;
	for (
		let index = (assistant < 0 ? said.length : assistant) - 1;
		index >= 0;
		index -= 1
	) {
		if (said[index]?.role === "user") {
			user = index;
			break;
		}
	}
	if (assistant < 0 && user < 0) return undefined;
	const cut = (text: string | undefined, limit: number) => {
		const value = (text ?? "").trim();
		return value.length > limit
			? `${value.slice(0, limit - 1).trimEnd()}…`
			: value;
	};
	const turns = said.slice(-TURNS_KEPT).map((message) => ({
		role: message.role as "user" | "assistant",
		text: cut(
			message.content,
			message.role === "user" ? TURN_USER_LIMIT : TURN_ASSISTANT_LIMIT,
		),
	}));
	return {
		user: cut(said[user]?.content, 400),
		assistant: cut(said[assistant]?.content, 3_000),
		turns,
	};
}

/** From the daemon's saved session. */
export function lastExchange(
	session: { messages?: ReadonlyArray<SaidMessage> } | undefined,
): TileExchange | undefined {
	return exchangeOf(session?.messages);
}

/** From the chat's own record, for when the daemon's session is not loaded yet. */
export function exchangeOfHistory(
	history: ReadonlyArray<{ role: string; text: string }> | undefined,
): TileExchange | undefined {
	return exchangeOf(
		history?.map((entry) => ({ role: entry.role, content: entry.text })),
	);
}
