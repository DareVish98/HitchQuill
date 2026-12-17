/**
 * Editing a Jira ticket from HitchQuill: what the editor needs to read (the
 * ticket, its allowed moves, priorities, sprints), suggestions as the person
 * types (assignees, parents), and the calls that save a change. Everything
 * goes through the Atlassian tool server the person has connected, as them.
 */
import { findAtlassianServer, type JiraDaemon } from "./jiraLookup";
import { jiraSprintOf, jsonFromToolResult } from "./jiraTickets";

export type JiraPerson = { accountId: string; name: string };

export type JiraTransition = {
	id: string;
	/** The status the move leads to; what the person picks. */
	to: string;
	category?: string;
};

export type JiraEditable = {
	key: string;
	url?: string;
	projectKey?: string;
	title: string;
	/** Markdown, as the tool server gives it. */
	description: string;
	assignee: JiraPerson | null;
	storyPoints: number | null;
	sprint: { id?: number; name: string } | null;
	status: { name: string; category?: string };
	priority: { id: string; name: string } | null;
	parent: { key: string; title?: string } | null;
	/** Every move the ticket's workflow allows right now. */
	transitions: JiraTransition[];
	priorities: Array<{ id: string; name: string }>;
};

/** What a save may change. Absent means untouched; null clears. */
export type JiraChanges = {
	title?: string;
	description?: string;
	assignee?: string | null;
	storyPoints?: number | null;
	priorityId?: string;
	parentKey?: string | null;
	transitionId?: string;
	/** A sprint id, or "backlog" to take the ticket out of its sprint. */
	sprint?: number | "backlog";
};

export type JiraSuggestion = { id: string; label: string; sub?: string };

type Json = Record<string, unknown>;

function record(value: unknown): Json | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Json)
		: undefined;
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

/** The tool server's answer, or an error that says what it said. */
function answer(result: unknown): unknown {
	const body = record(result);
	if (body?.isError === true) {
		const parts = Array.isArray(body.content) ? body.content : [];
		const message = parts
			.map((part) => text(record(part)?.text) ?? "")
			.join(" ")
			.trim();
		throw new Error(message.slice(0, 400) || "The Atlassian server said no.");
	}
	const json = jsonFromToolResult(result);
	const data = record(json)?.data;
	return data !== undefined ? data : json;
}

export class JiraSession {
	private constructor(
		private readonly daemon: JiraDaemon,
		private readonly serverId: string,
		readonly cloudId: string,
		readonly siteUrl: string | undefined,
	) {}

	/** Connects to the Atlassian server and finds the site a ticket is on. */
	static async open(daemon: JiraDaemon, url?: string): Promise<JiraSession> {
		const found = await findAtlassianServer(daemon);
		const serverId = found.id;
		if (!serverId) throw new Error(found.why);
		const sites = answer(
			await daemon.callMcpTool({
				id: serverId,
				name: "getAccessibleAtlassianResources",
				arguments: {},
			}),
		);
		const resources = record(sites)?.resources;
		const list = (
			Array.isArray(resources) ? resources : Array.isArray(sites) ? sites : []
		).map(record);
		let host: string | undefined;
		try {
			host = url ? new URL(url).host : undefined;
		} catch {
			host = undefined;
		}
		const site =
			list.find((item) => {
				try {
					return (
						host !== undefined &&
						typeof item?.url === "string" &&
						new URL(item.url).host === host
					);
				} catch {
					return false;
				}
			}) ?? list[0];
		const id = text(site?.cloudId) ?? text(site?.id);
		if (!id) throw new Error("No Jira site is available to this account.");
		return new JiraSession(daemon, serverId, id, text(site?.url));
	}

	private call(name: string, args: Json): Promise<unknown> {
		return this.daemon
			.callMcpTool({
				id: this.serverId,
				name,
				arguments: { cloudId: this.cloudId, ...args },
			})
			.then(answer);
	}

	/** An operation the server offers by name, through its generic reader. */
	private read(name: string, inputs: Json): Promise<unknown> {
		return this.daemon
			.callMcpTool({
				id: this.serverId,
				name: "executeRead",
				arguments: { name, cloudId: this.cloudId, inputs },
			})
			.then(answer);
	}

	/** The ticket with everything the editor shows. */
	async load(key: string): Promise<JiraEditable> {
		const issue = record(
			await this.call("getJiraIssue", { issueIdOrKey: key, view: "full" }),
		);
		const fields = record(issue?.fields);
		if (!issue || !fields)
			throw new Error(`${key} came back without any fields.`);
		const status = record(fields.status);
		const customFields = record(fields.customFields) ?? {};
		const points = record(customFields["Story Points"]);
		const assignee = record(fields.assignee);
		const priority = record(fields.priority);
		const parent = record(fields.parent);
		const parentFields = record(parent?.fields);
		const projectKey = text(record(fields.project)?.key);
		const issueTypeId = text(record(fields.issuetype)?.id);
		const [transitions, priorities] = await Promise.all([
			this.read("listJiraIssueTransitions", { issueIdOrKey: key }).then(
				(data) => {
					const raw = record(data)?.transitions;
					return (Array.isArray(raw) ? raw : [])
						.map(record)
						.filter((item) => item?.isAvailable !== false)
						.map((item) => {
							const to = record(item?.to);
							return {
								id: String(item?.id ?? ""),
								to: text(to?.name) ?? text(item?.name) ?? "",
								category: text(record(to?.statusCategory)?.key),
								screen: item?.hasScreen === true,
							};
						})
						.filter((item) => item.id && item.to)
						.reduce<Array<JiraTransition & { screen: boolean }>>(
							// Two moves can lead to one status; the one that asks for no extra
							// fields on a screen is the one that can be sent as it is.
							(all, item) => {
								const at = all.findIndex((other) => other.to === item.to);
								if (at < 0) all.push(item);
								else if (all[at]?.screen && !item.screen) all[at] = item;
								return all;
							},
							[],
						)
						.map(({ id, to, category }) => ({ id, to, category }));
				},
				() => [] as JiraTransition[],
			),
			projectKey && issueTypeId
				? this.read("getJiraIssueTypeMetaWithFields", {
						projectIdOrKey: projectKey,
						issueTypeId,
						requiredFieldsOnly: false,
						maxResults: 200,
					}).then(
						(data) => {
							const all = record(data)?.fields;
							const list = Array.isArray(all) ? all : Object.values(all ?? {});
							const field = list
								.map(record)
								.find((item) => item?.fieldId === "priority");
							const allowed = field?.allowedValues;
							return (Array.isArray(allowed) ? allowed : [])
								.map(record)
								.map((item) => ({
									id: String(item?.id ?? ""),
									name: text(item?.name) ?? "",
								}))
								.filter((item) => item.id && item.name);
						},
						() => [] as Array<{ id: string; name: string }>,
					)
				: Promise.resolve([] as Array<{ id: string; name: string }>),
		]);
		const sprint = jiraSprintOf(fields);
		const webUrl = text(issue.webUrl);
		return {
			key,
			url:
				webUrl ??
				(this.siteUrl
					? `${this.siteUrl.replace(/\/$/, "")}/browse/${key}`
					: undefined),
			projectKey,
			title: text(fields.summary) ?? "",
			description:
				typeof fields.description === "string" ? fields.description : "",
			assignee: text(assignee?.accountId)
				? {
						accountId: text(assignee?.accountId) as string,
						name:
							text(assignee?.displayName) ??
							text(assignee?.emailAddress) ??
							"Unknown",
					}
				: null,
			storyPoints: typeof points?.value === "number" ? points.value : null,
			sprint: sprint ?? null,
			status: {
				name: text(status?.name) ?? "Unknown",
				category: text(record(status?.statusCategory)?.key),
			},
			priority: text(priority?.id)
				? { id: String(priority?.id), name: text(priority?.name) ?? "" }
				: null,
			parent: text(parent?.key)
				? {
						key: String(parent?.key),
						title: text(parentFields?.summary) ?? text(parent?.summary),
					}
				: null,
			transitions,
			priorities,
		};
	}

	/** People who can be assigned this ticket, matching what was typed. */
	async assignees(key: string, query: string): Promise<JiraSuggestion[]> {
		const data = await this.read("listJiraIssueAssignableUsers", {
			issueKey: key,
			query,
		});
		return (Array.isArray(data) ? data : [])
			.map(record)
			.filter((user) => user?.active !== false && text(user?.accountId))
			.slice(0, 8)
			.map((user) => ({
				id: String(user?.accountId),
				label: text(user?.displayName) ?? text(user?.emailAddress) ?? "Unknown",
				sub: text(user?.emailAddress),
			}));
	}

	/** Epics (and an exact ticket) that could be this ticket's parent. */
	async parents(
		key: string,
		projectKey: string | undefined,
		query: string,
	): Promise<JiraSuggestion[]> {
		const found = new Map<string, JiraSuggestion>();
		const add = (data: unknown) => {
			const issues = record(data)?.issues;
			for (const raw of Array.isArray(issues) ? issues : []) {
				const issue = record(raw);
				const issueKey = text(issue?.key);
				if (!issueKey || issueKey === key) continue;
				const fields = record(issue?.fields);
				found.set(issueKey, {
					id: issueKey,
					label: text(fields?.summary) ?? issueKey,
					sub: [issueKey, text(record(fields?.status)?.name)]
						.filter(Boolean)
						.join(" · "),
				});
			}
		};
		const search = (jql: string, max: number) =>
			this.call("searchJiraIssuesUsingJql", {
				jql,
				maxResults: max,
				fields: ["summary", "status"],
			}).then(add, () => undefined);
		const scope = projectKey ? `project = ${jqlWord(projectKey)} AND ` : "";
		const q = query.trim();
		const typedKey = parentKeyFrom(q, projectKey);
		const epics = `${scope}issuetype = Epic AND statusCategory != Done`;
		const jobs: Array<Promise<void>> = [];
		if (typedKey) jobs.push(search(`key = ${jqlWord(typedKey)}`, 1));
		if (!q) {
			jobs.push(search(`${epics} ORDER BY updated DESC`, 8));
		} else {
			const words = q.replace(/[^\p{L}\p{N}\s_-]/gu, " ").trim();
			if (words.length >= 2)
				jobs.push(
					search(
						`${epics} AND summary ~ "${words.split(/\s+/).join("* ")}*" ORDER BY updated DESC`,
						8,
					),
				);
			// A partly typed key (PROJ-18, or just 18) matches epics by prefix,
			// which JQL cannot, so the recent epics are filtered here.
			if (/^[A-Za-z0-9-]*\d$/.test(q))
				jobs.push(
					this.call("searchJiraIssuesUsingJql", {
						jql: `${epics} ORDER BY updated DESC`,
						maxResults: 50,
						fields: ["summary", "status"],
					}).then(
						(data) => {
							const wanted = (typedKey ?? q).toUpperCase();
							const issues = record(data)?.issues;
							const matching = (Array.isArray(issues) ? issues : []).filter(
								(raw) =>
									text(record(raw)?.key)?.toUpperCase().startsWith(wanted),
							);
							add({ issues: matching.slice(0, 8) });
						},
						() => undefined,
					),
				);
		}
		await Promise.all(jobs);
		// What was typed in full comes first.
		const exact = typedKey ? found.get(typedKey) : undefined;
		return [
			...(exact ? [exact] : []),
			...[...found.values()].filter((item) => item !== exact),
		].slice(0, 8);
	}

	/** Sprints the ticket can move to: active and future ones on the project's
	 * boards, each once. */
	async sprints(
		projectKey: string | undefined,
	): Promise<Array<{ id: number; name: string; state: string }>> {
		if (!projectKey) return [];
		const boards = record(
			await this.read("listJiraBoards", {
				projectKeyOrId: projectKey,
				type: "CMPScrum",
			}),
		)?.values;
		const ids = (Array.isArray(boards) ? boards : [])
			.map((board) => record(board)?.id)
			.filter((id): id is number => typeof id === "number")
			.slice(0, 8);
		const sprints = new Map<
			number,
			{ id: number; name: string; state: string }
		>();
		await Promise.all(
			ids.flatMap((boardId) =>
				["active", "future"].map((state) =>
					this.read("listJiraBoardSprints", { boardId, state }).then(
						(data) => {
							const values = record(data)?.values;
							for (const raw of Array.isArray(values) ? values : []) {
								const sprint = record(raw);
								// A board also lists sprints shared from other boards.
								if (
									typeof sprint?.id === "number" &&
									text(sprint.name) &&
									ids.includes(Number(sprint.originBoardId))
								)
									sprints.set(sprint.id, {
										id: sprint.id,
										name: String(sprint.name),
										state,
									});
							}
						},
						() => undefined,
					),
				),
			),
		);
		return [...sprints.values()].sort(
			(a, b) =>
				Number(b.state === "active") - Number(a.state === "active") ||
				a.name.localeCompare(b.name),
		);
	}

	/** Sends one step of a save. */
	run(step: JiraSaveStep): Promise<unknown> {
		return this.call(step.tool, step.arguments);
	}
}

/** A word safe to put in JQL. */
function jqlWord(value: string): string {
	return /^[A-Za-z][A-Za-z0-9_-]*$/.test(value)
		? `"${value}"`
		: `"${value.replace(/["\\]/g, "")}"`;
}

/** The ticket key a typed value stands for: PROJ-1676 as is, or a bare
 * number in the ticket's own project. */
export function parentKeyFrom(
	typed: string,
	projectKey: string | undefined,
): string | undefined {
	const value = typed.trim().toUpperCase();
	if (/^[A-Z][A-Z0-9]*-\d+$/.test(value)) return value;
	if (/^\d+$/.test(value) && projectKey) return `${projectKey}-${value}`;
	return undefined;
}

export type JiraSaveStep = {
	tool: "editJiraIssue" | "transitionJiraIssue";
	arguments: Json;
	/** What the step changed, for the person to read. */
	did: string[];
};

/** The calls that make `changes` happen: one edit for the fields, then one
 * move for the status and/or sprint (a status move can need the fields set
 * first). Nothing is sent for what did not change. */
export function jiraSaveSteps(
	key: string,
	changes: JiraChanges,
	storyPointsField = "Story Points",
): JiraSaveStep[] {
	const steps: JiraSaveStep[] = [];
	const fields: Json = {};
	const extra: Json = {};
	const did: string[] = [];
	if (changes.title !== undefined) {
		fields.summary = changes.title;
		did.push("title");
	}
	if (changes.description !== undefined) {
		fields.description = changes.description;
		did.push("description");
	}
	if (changes.assignee !== undefined) {
		fields.assignee = changes.assignee ? { accountId: changes.assignee } : null;
		did.push("assignee");
	}
	if (changes.priorityId !== undefined) {
		fields.priority = { id: changes.priorityId };
		did.push("priority");
	}
	if (changes.parentKey !== undefined) {
		fields.parent = changes.parentKey ? { key: changes.parentKey } : null;
		did.push("parent");
	}
	if (changes.storyPoints !== undefined) {
		extra[storyPointsField] = changes.storyPoints;
		did.push("story points");
	}
	if (did.length)
		steps.push({
			tool: "editJiraIssue",
			arguments: {
				issueIdOrKey: key,
				...(Object.keys(fields).length ? { fields } : {}),
				...(Object.keys(extra).length ? { additional_fields: extra } : {}),
			},
			did,
		});
	if (changes.transitionId !== undefined || changes.sprint !== undefined) {
		const move: Json = { issueIdOrKey: key };
		const moved: string[] = [];
		if (changes.transitionId !== undefined) {
			move.transitionId = changes.transitionId;
			moved.push("status");
		}
		if (changes.sprint === "backlog") {
			move.assignToBacklog = true;
			moved.push("sprint");
		} else if (typeof changes.sprint === "number") {
			move.sprintId = changes.sprint;
			moved.push("sprint");
		}
		steps.push({ tool: "transitionJiraIssue", arguments: move, did: moved });
	}
	return steps;
}

/** What the editor tab sent, checked: only known fields, in sane ranges. A
 * message that is not an object, or changes nothing, is refused. */
export function parseJiraChanges(value: unknown): JiraChanges | undefined {
	const input = record(value);
	if (!input) return undefined;
	const changes: JiraChanges = {};
	if (input.title !== undefined) {
		if (typeof input.title !== "string" || !input.title.trim())
			return undefined;
		changes.title = input.title.trim().slice(0, 255);
	}
	if (input.description !== undefined) {
		if (typeof input.description !== "string") return undefined;
		changes.description = input.description.slice(0, 100_000);
	}
	if (input.assignee !== undefined) {
		if (input.assignee !== null && typeof input.assignee !== "string")
			return undefined;
		changes.assignee = input.assignee
			? String(input.assignee).slice(0, 128)
			: null;
	}
	if (input.storyPoints !== undefined) {
		if (input.storyPoints !== null) {
			if (
				typeof input.storyPoints !== "number" ||
				!Number.isFinite(input.storyPoints) ||
				input.storyPoints < 0 ||
				input.storyPoints > 1000
			)
				return undefined;
		}
		changes.storyPoints = input.storyPoints as number | null;
	}
	if (input.priorityId !== undefined) {
		if (typeof input.priorityId !== "string" || !/^\d+$/.test(input.priorityId))
			return undefined;
		changes.priorityId = input.priorityId;
	}
	if (input.parentKey !== undefined) {
		if (input.parentKey !== null) {
			if (
				typeof input.parentKey !== "string" ||
				!/^[A-Z][A-Z0-9]{1,9}-\d{1,6}$/.test(input.parentKey)
			)
				return undefined;
		}
		changes.parentKey = input.parentKey as string | null;
	}
	if (input.transitionId !== undefined) {
		if (
			typeof input.transitionId !== "string" ||
			!/^\d+$/.test(input.transitionId)
		)
			return undefined;
		changes.transitionId = input.transitionId;
	}
	if (input.sprint !== undefined) {
		if (
			input.sprint !== "backlog" &&
			!(Number.isInteger(input.sprint) && (input.sprint as number) > 0)
		)
			return undefined;
		changes.sprint = input.sprint as number | "backlog";
	}
	return Object.keys(changes).length ? changes : undefined;
}
