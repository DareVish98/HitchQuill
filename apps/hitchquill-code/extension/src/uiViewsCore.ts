/**
 * What the agent's `app_view` tool does with HitchQuill's own interface, without
 * anything from the editor: the list of views, the fixed list of views it may
 * bring up, and the reading of one. `uiViews.ts` supplies the real windows.
 *
 * Read only. It never clicks, types or presses anything; a chat's transcript is
 * never read through it (the agent has its own, and other chats are reached
 * with the chat history tools); `open` only navigates, to a view on a fixed
 * list.
 */

/** Every kind of view HitchQuill registers. */
export const UI_VIEW_KINDS = [
	"chat",
	"review",
	"library",
	"home",
	"headquarters",
	"changes",
	"cloud-task",
	"jira",
	"canvas",
	"grid",
	"orchestration",
	"task-output",
	"dialog",
	"launcher",
	"pipeline",
	"admin",
] as const;
export type UiViewKind = (typeof UI_VIEW_KINDS)[number];

/** What a page reports about itself. */
export type SnapshotReply = {
	title?: string;
	text?: string;
	total?: number;
	from?: number;
	to?: number;
	matches?: number;
	outline?: string[];
	error?: string;
};

export type ViewInfo = {
	id: string;
	kind: UiViewKind;
	title: string;
	visible: boolean;
	/** Which tab or section it is on, when it has them. */
	detail?: string;
};

export type ReadOptions = {
	query?: string;
	maxChars?: number;
	offset?: number;
};

export interface AppViewHost {
	views(): ViewInfo[];
	/** Brings a view from the fixed list to the front. */
	open(kind: OpenKind, tab?: string): Promise<void>;
	/** What a view shows; nothing when it did not answer in time. */
	snapshot(
		id: string,
		options: ReadOptions,
	): Promise<SnapshotReply | undefined>;
}

export type AppViewRequest = {
	action: "list" | "open" | "read";
	view?: string;
	tab?: string;
	query?: string;
	maxChars?: number;
	offset?: number;
};

/** The only views `open` will bring up. */
export const OPEN_KINDS = [
	"usage",
	"library",
	"review",
	"cloud",
	"home",
	"settings",
] as const;
export type OpenKind = (typeof OPEN_KINDS)[number];

/** The Review panel's tabs, as the person would name them. */
export const REVIEW_TABS: Record<string, string> = {
	changes: "changes",
	files: "files",
	terminal: "terminal",
	cloud: "cloud",
	details: "details",
	"made-for-you": "made",
	made: "made",
};

const DEFAULT_MAX = 12_000;
const MAX_CAP = 24_000;

/** Hides what looks like a secret by its name or shape. */
export function maskSecrets(text: string): string {
	return (
		text
			.replace(
				/\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|KEY|AUTH|CREDENTIAL)[A-Za-z0-9_]*)=\S+/gi,
				"$1=***",
			)
			.replace(
				/(--?[A-Za-z-]*(?:token|secret|password|passwd|key|auth)[A-Za-z-]*[= ])\S+/gi,
				"$1***",
			)
			.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, "$1 ***")
			.replace(/(:\/\/[^/\s:@]+:)[^/\s@]+@/g, "$1***@")
			.replace(/\b[A-Fa-f0-9]{32,}\b/g, "***")
			// A long token has digits and both cases; a long lowercase branch name does not.
			.replace(
				/\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[a-z])[A-Za-z0-9_-]{40,}\b/g,
				"***",
			)
	);
}

const ALIASES: Record<string, UiViewKind> = {
	usage: "library",
	"usage-and-spend": "library",
	cloud: "review",
	dashboard: "home",
	workspace: "grid",
};

function describe(view: ViewInfo): string {
	return `- ${view.kind} · "${view.title}" · id ${view.id} · ${view.visible ? "visible" : "not showing"}${view.detail ? ` · ${view.detail}` : ""}`;
}

function listViews(views: ViewInfo[]): string {
	if (views.length === 0)
		return 'No HitchQuill views are open. Bring one up with action "open" (usage, library, review, cloud, home or settings).';
	return [
		`HitchQuill's views (${views.length}). Chat transcripts are listed but cannot be read here.`,
		...views.map(describe),
		"",
		'Bring one up with action "open" (view: usage, library, review, cloud, home or settings; for review, tab: changes, files, terminal, cloud, details or made-for-you). Read one with action "read" and its kind or id. Usage & Spend is a section of the library view; the Review panel shows one tab at a time.',
	].join("\n");
}

/** Which of the open views a `view` argument means: an id, or a kind (the one
 * showing, else the first). */
function resolveView(
	views: ViewInfo[],
	wanted: string,
): { view?: ViewInfo; others: ViewInfo[]; note?: string } {
	const byId = views.find((view) => view.id === wanted);
	if (byId) return { view: byId, others: [] };
	const text = wanted.toLowerCase();
	const kind = (ALIASES[text] ?? text) as UiViewKind;
	const sameKind = views.filter((view) => view.kind === kind);
	if (sameKind.length === 0) return { others: [] };
	const chosen = sameKind.find((view) => view.visible) ?? sameKind[0];
	const alias = ALIASES[text] ? `${wanted} is shown in the ${kind} view. ` : "";
	return {
		view: chosen,
		others: sameKind.filter((view) => view !== chosen),
		...(alias ? { note: alias } : {}),
	};
}

/** Answers one `app_view` request, as text for the model. */
export async function answerAppView(
	host: AppViewHost,
	request: AppViewRequest,
): Promise<string> {
	if (request.action === "list") return listViews(host.views());

	if (request.action === "open") {
		const wanted = (request.view ?? "").trim().toLowerCase();
		if (!(OPEN_KINDS as readonly string[]).includes(wanted))
			return `Cannot open ${wanted ? `"${wanted}"` : "that"}: only ${OPEN_KINDS.join(", ")} can be opened this way. Use list to see what is open.`;
		let tab = request.tab?.trim().toLowerCase();
		if (wanted === "review" || wanted === "cloud") {
			if (wanted === "cloud") tab = "cloud";
			if (tab && !REVIEW_TABS[tab])
				return `Unknown review tab "${tab}". Tabs: changes, files, terminal, cloud, details, made-for-you.`;
		} else if (tab && !/^[a-z][a-z-]{0,23}$/.test(tab)) {
			return `"${tab}" is not a tab name.`;
		}
		try {
			await host.open(
				wanted as OpenKind,
				tab && (wanted === "review" || wanted === "cloud")
					? REVIEW_TABS[tab]
					: tab,
			);
		} catch (error) {
			return `Could not open ${wanted}: ${error instanceof Error ? error.message : String(error)}`;
		}
		const reads =
			wanted === "usage"
				? "library (Usage & Spend is its section)"
				: wanted === "cloud"
					? "review"
					: wanted === "settings"
						? "(settings is not readable here)"
						: wanted;
		return `Opened ${wanted}${tab ? ` (${tab})` : ""}. It may take a moment to load. Read it with action "read", view: ${reads}.`;
	}

	// read
	const wanted = (request.view ?? "").trim();
	if (!wanted) return 'Say which view to read (a kind or id from "list").';
	const views = host.views();
	const { view, others, note } = resolveView(views, wanted);
	if (!view)
		return views.length === 0
			? `No view "${wanted}" is open, and none are. Bring it up first with action "open", then read it.`
			: `No open view matches "${wanted}". Open views:\n${views.map(describe).join("\n")}\nOpen it first with action "open" if it is not there.`;
	if (view.kind === "chat")
		return `A chat's transcript is not readable through app_view (it is the person's conversation). You have this chat already; use the chat history tools for others.`;
	const reply = await host.snapshot(view.id, {
		...(request.query ? { query: request.query } : {}),
		maxChars: Math.min(
			MAX_CAP,
			Math.max(1, Math.floor(request.maxChars ?? DEFAULT_MAX)),
		),
		offset: Math.max(0, Math.floor(request.offset ?? 0)),
	});
	if (!reply)
		return `"${view.title}" did not answer: it may still be loading, or it is not a page that can be read. Wait a moment and read it again.`;
	if (reply.error) return `"${view.title}" could not be read: ${reply.error}`;
	const text = maskSecrets(reply.text ?? "");
	const total = reply.total ?? text.length;
	const from = reply.from ?? 0;
	const to = reply.to ?? from + text.length;
	const header = [
		`${note ?? ""}View: ${reply.title || view.title} (${view.kind}, id ${view.id}${view.detail ? `, ${view.detail}` : ""})${view.visible ? "" : " — not showing right now"}`,
		request.query
			? `Lines matching "${request.query}": ${reply.matches ?? 0}${total === 0 ? " (none)" : ""}`
			: undefined,
		total > to
			? `Showing characters ${from}-${to} of ${total}. Read on with offset ${to}.`
			: total > 0
				? `Showing everything (${total} characters).`
				: "Nothing is showing in it.",
		others.length
			? `(${others.length} other ${view.kind} view${others.length === 1 ? "" : "s"}: ${others.map((other) => other.id).join(", ")})`
			: undefined,
		!request.query && from === 0 && reply.outline?.length
			? `Outline:\n${reply.outline.map((line) => `  ${maskSecrets(line)}`).join("\n")}`
			: undefined,
	]
		.filter(Boolean)
		.join("\n");
	return `${header}\n\n${text}`;
}

export type ChatListRequest = {
	op:
		| "archive"
		| "unarchive"
		| "pin"
		| "unpin"
		| "mark_read"
		| "mark_unread"
		| "move_to_folder"
		| "remove_from_folder";
	chatId: string;
	folder?: string;
};

/** The workbench command that applies a chat-list change with the sidebar's own services. */
export const CHAT_LIST_COMMAND = "sessionsViewPane.agentChatOp";

/**
 * Answers one `app_chat_request` as text for the model. The sidebar owns the
 * state (archive, pin, read, folders), so this only forwards to it and reports
 * what happened; it never claims a change the sidebar did not confirm.
 */
export async function answerChatList(
	run: (command: string, ...args: unknown[]) => PromiseLike<unknown>,
	request: ChatListRequest,
): Promise<string> {
	try {
		const outcome = await run(
			CHAT_LIST_COMMAND,
			request.chatId,
			request.op,
			request.folder,
		);
		return typeof outcome === "string" && outcome
			? outcome
			: `The chat list did not confirm "${request.op}".`;
	} catch (error) {
		return `Could not ${request.op.replace(/_/g, " ")}: ${error instanceof Error ? error.message : String(error)}`;
	}
}
