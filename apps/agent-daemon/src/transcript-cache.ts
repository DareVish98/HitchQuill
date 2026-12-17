import { createHash } from "node:crypto";
import { readCacheState, writeCacheState } from "./cache-state-persist.js";

/**
 * Cross-turn prefix stability for the chat-completions loop.
 *
 * Within a run the request only ever grows. Across turns the saved history
 * is replayed, and replay does not reproduce what was sent: the turn's
 * injected context (active editor, diagnostics, …) is not stored on the user
 * message, tool results are stored raw rather than bounded/pruned as sent,
 * and parallel tool calls come back as one assistant message per call. Each
 * of those changes the prefix and forces a full cache rebuild every turn.
 *
 * This keeps the messages exactly as last sent per chat and, on the next
 * turn, reuses them verbatim for the longest prefix of the replayed history
 * that they cover (matched by identity: user/assistant text, tool call ids,
 * tool result ids, order-insensitive within a tool round). Anything after
 * that prefix (the new prompt, or history that diverged, e.g. after a
 * compaction) is sent as replay builds it. Kept in memory, and on disk when
 * the daemon turns that on (cache-state-persist.ts), so a restart does not
 * cost every open chat a cache rebuild.
 */

type Message = Record<string, unknown>;
type HistoryMessage = {
	role: string;
	content: string;
	toolCallId?: string;
	toolRequest?: { id: string };
	metadata?: Record<string, unknown>;
};

const identities = new WeakMap<object, string[]>();

function digest(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) =>
			part && typeof part === "object" && typeof part.text === "string"
				? part.text
				: "",
		)
		.join("");
}

/** Identity of a replayed history message; [] means "not sent by the
 * provider" (reasoning notes), which is skipped inside a reused prefix. */
export function historyIdentity(message: HistoryMessage): string[] {
	if (message.metadata?.reasoning) return [];
	if (message.role === "tool") return [`result:${message.toolCallId ?? ""}`];
	if (message.role === "assistant" && message.toolRequest)
		return [
			`call:${message.toolRequest.id}`,
			...(message.content ? [`asst:${digest(message.content)}`] : []),
		];
	return [`${message.role}:${digest(message.content)}`];
}

/** Identity of a message the provider built or pushed during a run. */
function liveIdentity(message: Message): string[] {
	if (message.role === "tool")
		return [`result:${String(message.tool_call_id ?? "")}`];
	const text = textOf(message.content);
	if (Array.isArray(message.tool_calls))
		return [
			...(message.tool_calls as Array<{ id?: unknown }>).map(
				(call) => `call:${String(call.id ?? "")}`,
			),
			...(text ? [`asst:${digest(text)}`] : []),
		];
	return [`${String(message.role)}:${digest(text)}`];
}

export function setIdentity(message: Message, identity: string[]): void {
	identities.set(message, identity);
}

/** Registers the user-text identity for a message whose content carries
 * the turn's injected context after `raw`. */
export function setUserIdentity(message: Message, raw: string): void {
	identities.set(message, [`user:${digest(raw)}`]);
}

function identityOf(message: Message): string[] {
	return identities.get(message) ?? liveIdentity(message);
}

function clone(message: Message): Message {
	const copy = { ...message };
	identities.set(copy, identityOf(message));
	return copy;
}

const MAX_CHATS = 64;
const transcripts = new Map<string, Message[]>();
/** Chats already looked for on disk in this daemon. */
const loaded = new Set<string>();

type SavedMessage = { message: Message; identity: string[] };

const persistName = (key: string) => `transcript\0${key}`;

/** What was last sent for this chat: in memory, else saved by an earlier
 * daemon (once per chat). */
function transcriptOf(key: string): Message[] | undefined {
	const cached = transcripts.get(key);
	if (cached || loaded.has(key)) return cached;
	loaded.add(key);
	const saved = readCacheState<SavedMessage[]>(persistName(key));
	if (!Array.isArray(saved) || !saved.length) return undefined;
	const messages = saved.map(({ message, identity }) => {
		const copy = { ...message };
		identities.set(copy, identity);
		return copy;
	});
	remember(key, messages);
	return messages;
}

function remember(key: string, messages: Message[]): void {
	transcripts.delete(key);
	transcripts.set(key, messages);
	while (transcripts.size > MAX_CHATS) {
		const oldest = transcripts.keys().next().value;
		if (oldest === undefined) break;
		transcripts.delete(oldest);
	}
}

export function transcriptKey(
	profileId: string,
	model: string | undefined,
	sessionId: string,
): string {
	return `${profileId}\0${model ?? ""}\0${sessionId}`;
}

/** Remembers `messages` (system message first) as last sent for this chat. */
export function saveTranscript(key: string, messages: Message[]): void {
	loaded.add(key);
	const saved = messages.slice(1).map(clone);
	remember(key, saved);
	// Serialized when written, which is after this request is on its way.
	writeCacheState(persistName(key), () =>
		saved.map((message) => ({ message, identity: identityOf(message) })),
	);
}

/** Test hook: forget every chat (in memory; and look on disk again). */
export function clearTranscripts(): void {
	transcripts.clear();
	loaded.clear();
}

const LOOKAHEAD = 64;

/**
 * `built` is the replay-built request (system first). Returns it with the
 * longest identity-matched prefix replaced by the messages last sent.
 */
export function reuseTranscript(key: string, built: Message[]): Message[] {
	const cached = transcriptOf(key);
	if (!cached?.length || built.length < 2) return built;
	const pending = new Map<string, number>();
	const pendingCount = () => {
		let count = 0;
		for (const value of pending.values()) count += value;
		return count;
	};
	const add = (identity: string[]) => {
		for (const id of identity) pending.set(id, (pending.get(id) ?? 0) + 1);
	};
	let cachedIndex = 0;
	let matchedCached = 0;
	let matchedBuilt = 1;
	for (let index = 1; index < built.length; index++) {
		const identity = identityOf(built[index] as Message);
		if (identity.length === 0) continue;
		if (pendingCount() === 0) {
			if (cachedIndex >= cached.length) break;
			add(identityOf(cached[cachedIndex++] as Message));
		}
		let ok = true;
		for (const id of identity) {
			let pulled = 0;
			while (
				!pending.get(id) &&
				pulled < LOOKAHEAD &&
				cachedIndex < cached.length
			) {
				add(identityOf(cached[cachedIndex++] as Message));
				pulled++;
			}
			const count = pending.get(id) ?? 0;
			if (!count) {
				ok = false;
				break;
			}
			if (count === 1) pending.delete(id);
			else pending.set(id, count - 1);
		}
		if (!ok) break;
		if (pendingCount() === 0) {
			matchedCached = cachedIndex;
			matchedBuilt = index + 1;
		}
	}
	if (matchedCached === 0) return built;
	return [
		built[0] as Message,
		...cached.slice(0, matchedCached).map(clone),
		...built.slice(matchedBuilt),
	];
}
