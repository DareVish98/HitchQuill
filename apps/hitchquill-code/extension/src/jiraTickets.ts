/**
 * The Jira tickets a chat works on or creates, shown in the Review panel
 * beside its merge requests: who has it, its status, sprint and type, and a
 * card with more on hover.
 */

export type JiraStatusCategory = "todo" | "inprogress" | "done";

export type JiraTicket = {
	/** "PROJ-1856". */
	key: string;
	/** The ticket's page, when its site is known. */
	url?: string;
	title?: string;
	status?: string;
	statusCategory?: JiraStatusCategory;
	/** "Story", "Bug", "Task", "Epic"... */
	type?: string;
	/** A name; null when the ticket is known to be unassigned, undefined until read. */
	assignee?: string | null;
	sprint?: string;
	priority?: string;
	reporter?: string;
	/** The start of the description as plain text. */
	description?: string;
	/** True once the ticket has been read from Jira. */
	read?: boolean;
	/** Why the last read failed, when it did. */
	error?: string;
	/** When it was last read, in ms since the epoch. */
	checkedAt?: number;
};

const KEY = /\b[A-Z][A-Z0-9]{1,9}-\d{1,6}\b/g;
const BROWSE_URL =
	/https?:\/\/[^\s"'<>)\]]+?\/browse\/([A-Z][A-Z0-9]{1,9}-\d{1,6})\b/g;
/** Things that look like a ticket key and are not one. */
const NOT_A_PROJECT = new Set([
	"UTF",
	"SHA",
	"ISO",
	"HTTP",
	"TLS",
	"AES",
	"RFC",
	"CVE",
	"MD",
	"GPT",
	"EC",
	"RSA",
	"PBKDF",
	"HS",
	"RS",
	"ES",
	"CP",
	"IEEE",
	"WCAG",
	"X",
]);
const TICKET_WORDS =
	/\b(?:jira|tickets?|issues?|stor(?:y|ies)|epics?|bugs?)\b/i;
const MAX_DESCRIPTION = 600;

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function looksLikeKey(key: string): boolean {
	return !NOT_A_PROJECT.has(key.slice(0, key.lastIndexOf("-")));
}

/** Bare keys in free text, minus the ones that are really something else. */
function bareKeysIn(text: string): string[] {
	return (text.match(KEY) ?? []).filter(looksLikeKey);
}

/** The ticket links in text, as key → page. */
export function jiraBrowseLinksIn(text: string): Map<string, string> {
	const found = new Map<string, string>();
	for (const match of text.matchAll(BROWSE_URL)) {
		const key = match[1];
		if (!key) continue;
		const url = match[0].replace(/[.,;:!?]+$/, "");
		if (!found.has(key)) found.set(key, url);
	}
	return found;
}

export type JiraRef = { key: string; url?: string };

/** The tickets a person's message names: any ticket link, and a bare key when
 * the message is about a ticket ("we are implementing PROJ-1856"). */
export function jiraTicketsInPrompt(text: string): JiraRef[] {
	const links = jiraBrowseLinksIn(text);
	const refs = new Map<string, JiraRef>(
		[...links].map(([key, url]) => [key, { key, url }]),
	);
	if (TICKET_WORDS.test(text))
		for (const key of bareKeysIn(text))
			if (!refs.has(key)) refs.set(key, { key });
	return [...refs.values()];
}

/** The Atlassian tools that read or change one ticket, by its key. */
const ISSUE_TOOLS = new Set([
	"getJiraIssue",
	"editJiraIssue",
	"transitionJiraIssue",
	"addOrEditJiraIssueComment",
	"listJiraIssueComments",
]);

function extractedText(value: unknown): string {
	if (typeof value === "string") return value;
	const parts = record(value)?.content;
	if (Array.isArray(parts))
		return parts
			.map((part) => {
				const text = record(part)?.text;
				return typeof text === "string" ? text : "";
			})
			.join("\n");
	try {
		return JSON.stringify(value) ?? "";
	} catch {
		return "";
	}
}

/** The ticket a Jira tool call was about. `fields` is the request itself (a
 * live event) or its saved arguments. */
export function workedOnJiraKeys(tool: unknown, fields: unknown): JiraRef[] {
	if (tool !== "mcpTool") return [];
	const request = record(fields);
	const name = request?.name;
	if (typeof name !== "string" || !ISSUE_TOOLS.has(name)) return [];
	const args = record(request?.arguments);
	const key = args?.issueIdOrKey ?? args?.issueKey;
	return typeof key === "string" && /^[A-Z][A-Z0-9]{1,9}-\d{1,6}$/.test(key)
		? [{ key }]
		: [];
}

/** True for a command whose output may name a ticket it made (the Atlassian
 * CLI, or a `jira` command). */
export function mayCreateJiraTicket(command: unknown, args: unknown): boolean {
	if (typeof command !== "string") return false;
	const words = Array.isArray(args) ? args.map(String) : [];
	const text = [command, ...words].join(" ");
	return /(?:^|[\s/])(?:acli|jira)(?:\s|$)/.test(text);
}

/** The ticket a finished call made: the Atlassian `createJiraIssue` result,
 * or what a Jira command printed. */
export function createdJiraTickets(
	tool: unknown,
	fields: unknown,
	result: unknown,
): JiraRef[] {
	const text = extractedText(result);
	if (!text || text.startsWith("Tool failed")) return [];
	if (tool === "mcpTool") {
		if (record(fields)?.name !== "createJiraIssue") return [];
		const links = jiraBrowseLinksIn(text);
		if (links.size) return [...links].map(([key, url]) => ({ key, url }));
		const key = /"key"\s*:\s*"([A-Z][A-Z0-9]{1,9}-\d{1,6})"/.exec(text)?.[1];
		return key ? [{ key }] : [];
	}
	if (tool === "run") {
		const request = record(fields);
		if (!mayCreateJiraTicket(request?.command, request?.args)) return [];
		const links = jiraBrowseLinksIn(text);
		const refs = new Map<string, JiraRef>(
			[...links].map(([key, url]) => [key, { key, url }]),
		);
		for (const key of bareKeysIn(text))
			if (!refs.has(key)) refs.set(key, { key });
		return [...refs.values()].slice(0, 5);
	}
	return [];
}

type SavedMessage = {
	role: string;
	content?: string;
	toolCallId?: string;
	toolRequest?: { id: string; tool: string; arguments?: unknown };
};

/** The tickets a saved transcript worked on or created. */
export function jiraTicketsInTranscript(messages: SavedMessage[]): JiraRef[] {
	const requests = new Map<string, SavedMessage["toolRequest"]>();
	const refs: JiraRef[] = [];
	for (const message of messages) {
		if (message.toolRequest) {
			requests.set(message.toolRequest.id, message.toolRequest);
			refs.push(
				...workedOnJiraKeys(
					message.toolRequest.tool,
					message.toolRequest.arguments,
				),
			);
		}
		if (message.role === "user" && message.content)
			refs.push(...jiraTicketsInPrompt(message.content));
		if (message.role !== "tool" || !message.toolCallId || !message.content)
			continue;
		const request = requests.get(message.toolCallId);
		if (request)
			refs.push(
				...createdJiraTickets(request.tool, request.arguments, message.content),
			);
	}
	return refs;
}

// ---------------------------------------------------------------------------
// Reading a ticket from what Jira returned.

/** Jira's JSON from an MCP tool result: the structured content, or the JSON
 * the server printed as text. */
export function jsonFromToolResult(result: unknown): unknown {
	const structured = record(result)?.structuredContent;
	if (structured !== undefined) return structured;
	const text = extractedText(result).trim();
	if (!text) return undefined;
	try {
		return JSON.parse(text) as unknown;
	} catch {
		const start = text.search(/[[{]/);
		if (start < 0) return undefined;
		try {
			return JSON.parse(text.slice(start)) as unknown;
		} catch {
			return undefined;
		}
	}
}

function nameOf(value: unknown): string | undefined {
	if (typeof value === "string") return value.trim() || undefined;
	const object = record(value);
	for (const field of ["displayName", "name", "value", "emailAddress"]) {
		const text = object?.[field];
		if (typeof text === "string" && text.trim()) return text.trim();
	}
	return undefined;
}

/** Atlassian's rich text, flattened to plain words. */
function plainText(value: unknown, depth = 0): string {
	if (typeof value === "string") return value;
	if (depth > 12) return "";
	if (Array.isArray(value))
		return value.map((item) => plainText(item, depth + 1)).join("");
	const node = record(value);
	if (!node) return "";
	if (typeof node.text === "string") return node.text;
	const inner = plainText(node.content, depth + 1);
	return /^(?:paragraph|heading|listItem|bulletList|orderedList|codeBlock)$/.test(
		String(node.type),
	)
		? `${inner}\n`
		: inner;
}

const SPRINT_STATES = new Set(["active", "closed", "future"]);

export type JiraSprintRef = { id?: number; name: string };

/** A sprint in whichever shape Jira gives it: a list of sprint objects (the
 * active one wins over finished ones), or the old text form. */
function sprintRefFrom(value: unknown): JiraSprintRef | undefined {
	const list = Array.isArray(value) ? value : [value];
	const sprints: Array<JiraSprintRef & { state?: string }> = [];
	for (const item of list) {
		if (typeof item === "string") {
			const name = /\bname=([^,\]]+)/.exec(item)?.[1];
			const state = /\bstate=([A-Za-z]+)/.exec(item)?.[1]?.toLowerCase();
			const id = Number(/\bid=(\d+)/.exec(item)?.[1]);
			if (name && state && SPRINT_STATES.has(state))
				sprints.push({
					name: name.trim(),
					state,
					...(Number.isFinite(id) ? { id } : {}),
				});
			continue;
		}
		const sprint = record(item);
		const name = sprint?.name;
		const state =
			typeof sprint?.state === "string" ? sprint.state.toLowerCase() : "";
		if (
			typeof name === "string" &&
			name.trim() &&
			(SPRINT_STATES.has(state) || "boardId" in (sprint ?? {}))
		)
			sprints.push({
				name: name.trim(),
				state,
				...(typeof sprint?.id === "number" ? { id: sprint.id } : {}),
			});
	}
	const chosen =
		sprints.find((sprint) => sprint.state === "active") ?? sprints.at(-1);
	return chosen
		? {
				name: chosen.name,
				...(chosen.id === undefined ? {} : { id: chosen.id }),
			}
		: undefined;
}

/** The ticket's sprint: Jira keeps it in a custom field whose id differs per
 * site, so every field is checked. */
export function jiraSprintOf(
	fields: Record<string, unknown>,
): JiraSprintRef | undefined {
	const direct = sprintRefFrom(fields.sprint);
	if (direct) return direct;
	const pools = [fields, record(fields.customFields)];
	for (const pool of pools)
		for (const value of Object.values(pool ?? {})) {
			if (value === null || typeof value !== "object") continue;
			// A custom field may be the list itself, or { id, value: list }.
			const found = sprintRefFrom(value) ?? sprintRefFrom(record(value)?.value);
			if (found) return found;
		}
	return undefined;
}

const CATEGORY_KEYS: Record<string, JiraStatusCategory> = {
	new: "todo",
	todo: "todo",
	"to do": "todo",
	indeterminate: "inprogress",
	"in progress": "inprogress",
	inprogress: "inprogress",
	done: "done",
	complete: "done",
};

/** A ticket as Jira's issue JSON describes it, or undefined when the JSON is
 * not an issue. */
export function jiraTicketFromIssue(
	json: unknown,
	key: string,
): Omit<JiraTicket, "key" | "checkedAt"> | undefined {
	let issue = record(json);
	// The Atlassian server wraps the ticket as { issues: { nodes: [ticket] } }.
	const nodes = record(issue?.issues)?.nodes ?? issue?.issues;
	const wrapped = Array.isArray(nodes)
		? record(nodes[0])
		: record(issue?.issue);
	if (wrapped) issue = wrapped;
	// ...or, from the tool server itself, as { data: ticket }.
	const data = record(issue?.data);
	if (data && (data.fields !== undefined || data.key !== undefined))
		issue = data;
	const fields = record(issue?.fields) ?? issue;
	if (!fields || (fields.summary === undefined && !record(fields.status)))
		return undefined;
	const status = record(fields.status);
	const category = record(status?.statusCategory);
	const category_ = String(category?.key ?? category?.name ?? "").toLowerCase();
	const assigneeField = fields.assignee;
	const description = plainText(fields.description)
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	let url: string | undefined;
	const self = typeof issue?.self === "string" ? issue.self : undefined;
	if (typeof issue?.webUrl === "string" && /^https?:\/\//.test(issue.webUrl))
		url = issue.webUrl;
	else if (self) {
		try {
			url = `${new URL(self).origin}/browse/${key}`;
		} catch {
			url = undefined;
		}
	}
	const sprint = jiraSprintOf(fields)?.name;
	const priority = nameOf(fields.priority);
	const reporter = nameOf(fields.reporter);
	return {
		title: typeof fields.summary === "string" ? fields.summary : undefined,
		status: nameOf(status),
		statusCategory: CATEGORY_KEYS[category_],
		type: nameOf(fields.issuetype),
		assignee:
			assigneeField === null
				? null
				: assigneeField === undefined
					? undefined
					: nameOf(assigneeField),
		...(sprint ? { sprint } : {}),
		...(priority ? { priority } : {}),
		...(reporter ? { reporter } : {}),
		...(description
			? {
					description:
						description.length > MAX_DESCRIPTION
							? `${description.slice(0, MAX_DESCRIPTION).trimEnd()}…`
							: description,
				}
			: {}),
		...(url ? { url } : {}),
		read: true,
	};
}
