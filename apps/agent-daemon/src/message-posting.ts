/**
 * MCP tools that post a message to other people as the signed-in user (Slack
 * today). A post cannot be taken back, so each one is approved by the person in
 * every permission mode, "unrestricted" and "bypass" included. The one
 * exception is a scheduled task whose owner approved message posting when
 * they saved it: nobody is there to ask, and they said yes in advance.
 */

/** Tools that send now or later. Drafts are left out: a draft is not seen by
 * anyone until the person sends it themselves. */
const POSTING_TOOLS =
	/^slack_(?:send|schedule)_message$|^slack_(?:add|update)_list_comment$/;

export function isMessagePostingTool(name: string): boolean {
	return POSTING_TOOLS.test(name);
}

const BODY_KEY = /^(?:message|text|content|markdown_text|comment_text)$/i;

/** The argument that holds the message text, if the tool has one. */
export function messageBodyKey(
	args: Record<string, unknown>,
): string | undefined {
	return Object.keys(args).find(
		(key) => BODY_KEY.test(key) && typeof args[key] === "string",
	);
}

const pick = (args: Record<string, unknown>, pattern: RegExp) =>
	Object.entries(args).find(
		([key, value]) => pattern.test(key) && typeof value === "string",
	)?.[1] as string | undefined;

/** Where the message goes, as the tool names it. */
export function messageTarget(args: Record<string, unknown>) {
	return pick(args, /channel|user/i);
}

const SLACK_ID = /^[CGDU][A-Z0-9]{8,}$/;

/** Whether the target is a Slack id, which a person cannot read at a glance. */
export function isOpaqueTarget(target: string | undefined): target is string {
	return !!target && SLACK_ID.test(target);
}

/** The text a tool result carries: its text parts when it is MCP content (so
 * JSON inside them is not escaped a second time), else the value itself. */
function resultText(result: unknown): string {
	if (typeof result === "string") return result;
	const content = (result as { content?: unknown } | null)?.content;
	if (Array.isArray(content)) {
		const parts = content
			.map((part) => (part as { text?: unknown } | null)?.text)
			.filter((text): text is string => typeof text === "string");
		if (parts.length) return parts.join("\n");
	}
	return JSON.stringify(result) ?? "";
}

/**
 * Finds a channel's name in what a read tool returned, if it says one. The
 * result may be JSON (a "name" or "channel_name" field, possibly inside a
 * "channel" object) or plain text that names it ("Channel: #name",
 * "Messages in #name").
 */
export function channelNameFrom(result: unknown): string | undefined {
	const text = resultText(result);
	const name = "#?([\\w][\\w.-]{0,79})";
	const patterns = [
		new RegExp(`"channel_name"\\s*:\\s*"${name}"`, "i"),
		new RegExp(`"channel"\\s*:\\s*\\{[^{}]*?"name"\\s*:\\s*"${name}"`, "i"),
		new RegExp(`"name"\\s*:\\s*"${name}"`, "i"),
		new RegExp(`"channel"\\s*:\\s*"${name}"`, "i"),
		new RegExp(`\\bchannel(?:\\s+name)?\\s*[:=]\\s*${name}`, "i"),
		/\b(?:in|from|of|for)\s+(?:channel\s+)?#([\w][\w.-]{0,79})/i,
		/(?:^|[\s([])#([a-z][\w.-]{0,79})/i,
	];
	for (const pattern of patterns) {
		const found = pattern.exec(text)?.[1];
		// A channel id ("C03SR3VGUHW") is not a name.
		if (found && !/^[CGD][A-Z0-9]{8,}$/.test(found)) return found;
	}
	return undefined;
}

/** The line above the message: what is about to happen, and when. */
function head(
	name: string,
	args: Record<string, unknown>,
	label?: string,
): string {
	const where = label ?? messageTarget(args);
	const when = pick(args, /post_at|schedule/i);
	const verb = /list_comment/.test(name)
		? /update/.test(name)
			? "Edit a comment on a Slack list"
			: "Comment on a Slack list"
		: /schedule/.test(name)
			? "Schedule a Slack message"
			: "Post to Slack";
	return `${verb}${where ? ` in ${where}` : ""}${when ? ` for ${when}` : ""}`;
}

/**
 * What the person is asked. When the tool has a message field the text is shown
 * in an editable box, so the line says only where and when. The argument names
 * are Slack's and may change: anything unfamiliar is shown as it is rather than
 * hidden.
 */
export function describeMessagePost(
	_serverId: string,
	name: string,
	args: Record<string, unknown>,
	/** The channel's name, when it could be looked up. */
	targetName?: string,
): { reason: string; post?: { message: string; where?: string } } {
	const target = messageTarget(args);
	const label = targetName && target ? `#${targetName} (${target})` : undefined;
	const line = head(name, args, label);
	const bodyKey = messageBodyKey(args);
	if (bodyKey) {
		const where = label ?? target;
		return {
			reason: line,
			post: { message: args[bodyKey] as string, ...(where ? { where } : {}) },
		};
	}
	const shown = Object.keys(args).length ? JSON.stringify(args) : "(no text)";
	return {
		reason: `${line}: ${shown.length > 600 ? `${shown.slice(0, 600).trimEnd()}…` : shown}`,
	};
}
