/**
 * Chats carried on somewhere else (Continue in cloud / Continue on this
 * computer, handoff.ts): kept in the host's settings by session id, so the
 * list says where the chat went and the chat takes no new message here. One
 * conversation never runs in two places.
 */
import { RequestError } from "./check.js";
import type { HostContext } from "./types.js";

export const MOVED = "chats.moved";
const MAX_MOVED = 2_000;

export type MovedTo = {
	environment: "cloud" | "computer";
	name: string;
	sessionId: string;
	at: string;
};

export function movedChats(context: HostContext): Record<string, MovedTo> {
	return context.settings.get<Record<string, MovedTo>>(MOVED) ?? {};
}

export function movedTo(
	context: HostContext,
	sessionId: string,
): MovedTo | undefined {
	const moved = movedChats(context);
	return Object.hasOwn(moved, sessionId) ? moved[sessionId] : undefined;
}

export async function markMoved(
	context: HostContext,
	sessionId: string,
	to: Omit<MovedTo, "at">,
): Promise<void> {
	const entries = Object.entries({
		...movedChats(context),
		[sessionId]: { ...to, at: new Date().toISOString() },
	})
		.sort(([, a], [, b]) => b.at.localeCompare(a.at))
		.slice(0, MAX_MOVED);
	await context.settings.set(MOVED, Object.fromEntries(entries));
}

/** Refuses a new turn in a chat that continues elsewhere. */
export function refuseIfMoved(context: HostContext, sessionId: string): void {
	const to = movedTo(context, sessionId);
	if (to) throw new RequestError(`This chat continues in ${to.name}`);
}
