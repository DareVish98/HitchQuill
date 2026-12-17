import type { AgentEvent } from "@hitchquill/protocol";
import { partialJsonString } from "./partial-json-string.js";

/** How much of a mockup each call has sent to the chat, and when. */
export type MockupDraftState = Map<string, { sent: number; at: number }>;

/** The least time between two live updates of one mockup. */
export const MOCKUP_DRAFT_INTERVAL_MS = 250;

/**
 * The next live piece of a show_mockup call whose arguments are still
 * arriving, or undefined when there is nothing new to send yet. Sends only the
 * characters not sent before, at most every MOCKUP_DRAFT_INTERVAL_MS: the
 * finished call carries the whole design, so a skipped piece costs nothing.
 */
export function mockupDraftEvent(
	call: { id: string; arguments: string },
	state: MockupDraftState,
	now = Date.now(),
): Extract<AgentEvent, { type: "mockup_draft" }> | undefined {
	const html = partialJsonString(call.arguments, "html");
	if (html === undefined) return undefined;
	const seen = state.get(call.id) ?? { sent: 0, at: 0 };
	if (html.length <= seen.sent) return undefined;
	if (seen.sent > 0 && now - seen.at < MOCKUP_DRAFT_INTERVAL_MS)
		return undefined;
	const title = partialJsonString(call.arguments, "title")?.trim();
	state.set(call.id, { sent: html.length, at: now });
	return {
		type: "mockup_draft",
		id: call.id,
		...(title ? { title } : {}),
		append: html.slice(seen.sent),
	};
}
