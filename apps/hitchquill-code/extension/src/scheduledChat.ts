import { describeSchedule, parseSchedule } from "@hitchquill/core/schedule";
import type * as vscode from "vscode";
import type { AgentEvent } from "./rpc";
import type { ScheduledForm, ScheduledTabData } from "./scheduledService";

/**
 * What the agent's `manage_scheduled_task` tool does with the person's
 * scheduled tasks: edit, run now, stop, pause, resume, delete, a new link,
 * copy as a template, and open its form. It is the Scheduled
 * tab's own service doing the work, so every check and every confirmation the
 * tab has (a task made trusted, a task allowed to post, a delete) applies the
 * same way. The daemon has already asked the person before the request gets
 * here. Answers are text for the model; nothing here throws.
 */

type Row = ScheduledTabData["tasks"][number];

/** The parts of the scheduled service this needs, so it is tested without the editor. */
export interface ScheduledChatService {
	snapshot(): Promise<{
		tasks: Row[];
		/** The project folders open here, for a project named by the agent. */
		folders?: Array<{ path: string; name: string }>;
	}>;
	save(form: ScheduledForm): Promise<string | undefined>;
	runNow(id: string): Promise<void>;
	setEnabled(id: string, enabled: boolean): Promise<void>;
	remove(id: string): Promise<void>;
	/** Stops the run that is going. */
	stop(id: string): Promise<void>;
	/** A new link (copied for the person, never shown to the agent). */
	newWebhook(id: string): Promise<void>;
	/** Copies it as a template to the person's clipboard. */
	copyTemplate(id: string): Promise<void>;
	/** Opens Library → Scheduled with the task's form open. */
	openForm(id: string): Promise<void>;
}

export type ManageAction =
	| "update"
	| "run"
	| "stop"
	| "pause"
	| "resume"
	| "delete"
	| "new_link"
	| "copy_template"
	| "open_form";

const NOTIFY = ["failures", "always", "changes", "never"] as const;
type Notify = (typeof NOTIFY)[number];
type WebhookFilter = "any" | "gitlab-merge-request-opened";

export type ScheduledAction = {
	action: ManageAction;
	task: string;
	name?: string;
	prompt?: string;
	schedule?: Record<string, unknown>;
	place?: "computer" | "cloud";
	permissions?: "read-only" | "trusted";
	modelId?: string;
	effort?: string;
	chatMode?: "new" | "existing" | "none";
	/** "this": the chat the agent is in (`chatOfRequest`). */
	chatId?: string;
	filingFolderId?: string;
	folder?: string;
	postMessages?: boolean;
	enabled?: boolean;
	notify?: Notify;
	/** Cloud: dollars a run may cost; 0 clears the cap. */
	spendCapUsd?: number;
	/** Cloud: also started from a link (asks the person, copies it). */
	webhook?: boolean;
	webhookFilter?: WebhookFilter;
	/** new: file its chats in a new "Scheduled tasks / <name>" folder. */
	fileInNewFolder?: boolean;
	/** The chat the request came from, for chatId "this". */
	chatOfRequest?: string;
};

/**
 * The project an agent named: an open folder's path or name, or a path or
 * repository as given. An unknown bare name is an error, not a new folder.
 */
export function projectFolder(
	given: string,
	open: Array<{ path: string; name: string }>,
): { folder: string } | { error: string } {
	const wanted = given.trim();
	const match =
		open.find((folder) => folder.path === wanted) ??
		open.find((folder) => folder.name.toLowerCase() === wanted.toLowerCase());
	if (match) return { folder: match.path };
	if (/^(\/|~|[A-Za-z]:[\\/]|https?:\/\/)/.test(wanted))
		return { folder: wanted };
	return {
		error: `No open project is named "${given}"${open.length ? ` (open: ${open.map((folder) => folder.name).join(", ")})` : ""}. Give its path.`,
	};
}

/** The chat a task's results go to: "this" is the chat the agent is in. */
export function chatOf(
	chatId: string | undefined,
	current: string | undefined,
): string | undefined {
	if (!chatId) return undefined;
	return chatId.trim().toLowerCase() === "this" ? current : chatId.trim();
}

const text = (value: unknown) =>
	typeof value === "string" && value.trim() ? value.trim() : undefined;

/**
 * The Scheduled tab's form for a card the agent suggested, when the person
 * presses Create. The service checks every field again; this only fills in
 * this chat ("this") and this window's project. `enabled: false` asks for it
 * to be created paused.
 */
export function proposalForm(
	proposal: Record<string, unknown>,
	here: {
		/** The project folders open in this window, the first one the default. */
		folders: Array<{ path: string; name: string }>;
		/** This chat's id, for chatId "this". */
		chatId?: string;
	},
): { form: ScheduledForm } | { error: string } {
	let folder = here.folders[0]?.path ?? "";
	const named = text(proposal.folder);
	if (named) {
		const project = projectFolder(named, here.folders);
		if ("error" in project) return project;
		folder = project.folder;
	}
	const place = proposal.place === "cloud" ? "cloud" : "computer";
	const chatMode =
		proposal.chatMode === "existing" ||
		(proposal.chatMode === "none" && place === "cloud")
			? proposal.chatMode
			: "new";
	const chatId =
		chatMode === "existing"
			? chatOf(text(proposal.chatId), here.chatId)
			: undefined;
	const model = text(proposal.modelId) ?? text(proposal.model);
	const effort = text(proposal.effort);
	const filingFolderId =
		chatMode !== "none" ? text(proposal.filingFolderId) : undefined;
	const notify = NOTIFY.find((choice) => choice === proposal.notify);
	const cap =
		place === "cloud" &&
		typeof proposal.spendCapUsd === "number" &&
		proposal.spendCapUsd > 0
			? proposal.spendCapUsd
			: undefined;
	const webhook = place === "cloud" && proposal.webhook === true;
	return {
		form: {
			name: proposal.name,
			prompt: proposal.prompt,
			schedule: proposal.schedule,
			folder,
			place,
			permissions: proposal.permissions === "trusted" ? "trusted" : "read-only",
			...(proposal.postMessages === true && place === "computer"
				? { postMessages: true }
				: {}),
			...(model ? { model } : {}),
			...(effort ? { effort } : {}),
			chatMode,
			...(chatId ? { chatId } : {}),
			...(filingFolderId ? { filingFolderId } : {}),
			...(!filingFolderId &&
			chatMode !== "none" &&
			proposal.fileInNewFolder === true
				? { fileInNewFolder: true }
				: {}),
			...(notify ? { notify } : {}),
			...(cap !== undefined ? { spendCapUsd: cap } : {}),
			...(webhook
				? {
						webhook: true,
						webhookFilter:
							proposal.webhookFilter === "gitlab-merge-request-opened"
								? "gitlab-merge-request-opened"
								: "any",
					}
				: {}),
			...(proposal.runAfterSave === true && proposal.enabled !== false
				? { runAfterSave: true }
				: {}),
			...(proposal.enabled === false ? { enabled: false } : {}),
		} as ScheduledForm,
	};
}

/** The task named by an id, or by its name (any case). Ambiguity is an error. */
export function findTask(
	tasks: Row[],
	key: string,
): { task: Row } | { error: string } {
	const byId = tasks.find((task) => task.id === key);
	if (byId) return { task: byId };
	const wanted = key.trim().toLowerCase();
	const named = tasks.filter(
		(task) => task.name.trim().toLowerCase() === wanted,
	);
	if (named.length === 1 && named[0]) return { task: named[0] };
	if (named.length > 1)
		return {
			error: `${named.length} tasks are named "${key}". Use one of their ids: ${named.map((task) => task.id).join(", ")}.`,
		};
	return {
		error: `No scheduled task has the id or name "${key}". scheduled_tasks lists them.`,
	};
}

/**
 * What an action would do, in the person's words, for the approval they are
 * asked for: the task by name, and for a change each setting as it is now and
 * as it would be. Changes nothing.
 */
export async function describeScheduledAction(
	service: Pick<ScheduledChatService, "snapshot">,
	request: ScheduledAction,
): Promise<string | undefined> {
	const snapshot = await service.snapshot();
	const found = findTask(snapshot.tasks, request.task);
	if ("error" in found) return undefined;
	const task = found.task;
	const name = `"${task.name}"`;
	switch (request.action) {
		case "run":
			return `Run scheduled task ${name} now`;
		case "stop":
			return `Stop the run of scheduled task ${name} that is going`;
		case "pause":
			return `Pause scheduled task ${name}`;
		case "resume":
			return `Resume scheduled task ${name}`;
		case "delete":
			return `Delete scheduled task ${name} and its run history`;
		case "new_link":
			return `Make a new link for scheduled task ${name} (the old one stops working)`;
		case "copy_template":
			return `Copy scheduled task ${name} to your clipboard as a template`;
		case "open_form":
			return `Open scheduled task ${name}'s form in Library`;
		case "update":
			break;
	}
	const changes: string[] = [];
	const change = (what: string, before: string, after: string) => {
		if (before !== after) changes.push(`${what}: ${before} → ${after}`);
	};
	const words = (value: string | undefined, none: string) =>
		value?.trim() ? value.trim() : none;
	if (request.name !== undefined) change("name", task.name, request.name);
	const promptChange =
		request.prompt !== undefined && request.prompt !== task.prompt
			? instructionsDiff(task.prompt ?? "", request.prompt)
			: undefined;
	if (promptChange)
		changes.push(
			`its instructions change (${promptChange.removed} ${promptChange.removed === 1 ? "line" : "lines"} out, ${promptChange.added} in)`,
		);
	if (request.schedule) {
		const next = parseSchedule({
			timezone: task.schedule.timezone,
			...request.schedule,
		});
		const before = scheduleWords(task.schedule);
		if (next.ok) change("when", before, describeSchedule(next.schedule));
		else changes.push("when it runs changes");
	}
	if (request.place)
		change("runs", placeWords(task.place), placeWords(request.place));
	if (request.permissions)
		change(
			"may",
			permissionWords(task.permissions),
			permissionWords(request.permissions),
		);
	if (request.postMessages !== undefined)
		change(
			"posting messages with nobody there",
			task.postMessages === true ? "allowed" : "not allowed",
			request.postMessages ? "allowed" : "not allowed",
		);
	if (request.modelId)
		change("model", words(task.model, "the default"), request.modelId);
	if (request.effort)
		change("effort", words(task.effort, "the default"), request.effort);
	if (request.chatMode || request.chatId)
		change(
			"results go to",
			chatWords(task.chatMode),
			chatWords(request.chatMode ?? task.chatMode),
		);
	if (request.folder)
		change("project", words(task.folder, "none"), request.folder);
	if (request.notify)
		change(
			"you are told",
			notifyWords(task.notify),
			notifyWords(request.notify),
		);
	if (request.spendCapUsd !== undefined)
		change(
			"spending cap per run",
			capWords(task.spendCapUsd),
			capWords(request.spendCapUsd),
		);
	if (request.webhook !== undefined || request.webhookFilter)
		change(
			"also runs when",
			triggerWords(task.webhook === true, task.webhookFilter),
			triggerWords(
				request.webhook ?? task.webhook === true,
				request.webhookFilter ?? task.webhookFilter,
			),
		);
	if (request.fileInNewFolder) changes.push("its chats go in a new folder");
	if (request.enabled !== undefined && request.enabled !== task.enabled)
		changes.push(request.enabled ? "turned on" : "paused");
	const summary = changes.length
		? `Change scheduled task ${name}: ${changes.join("; ")}`
		: `Change scheduled task ${name} (nothing it shows changes)`;
	// The card shows the lines after this heading as a diff.
	return promptChange
		? `${summary}\n\n${INSTRUCTIONS_DIFF_HEADING}\n${promptChange.lines.join("\n")}`
		: summary;
}

/** The approval card draws the lines under this heading as a diff. */
export const INSTRUCTIONS_DIFF_HEADING = "What changes in its instructions:";

/**
 * The lines of a task's instructions that a change takes out ("- ") and puts
 * in ("+ "), with one unchanged line ("  ") either side and "…" between the
 * places that change. Long instructions that differ throughout show whole.
 */
export function instructionsDiff(
	before: string,
	after: string,
	maxLines = 160,
): { lines: string[]; removed: number; added: number } {
	const old = before.split("\n");
	const next = after.split("\n");
	type Step = { kind: " " | "-" | "+"; text: string };
	const steps: Step[] = [];
	if (old.length * next.length > 400_000) {
		for (const text of old) steps.push({ kind: "-", text });
		for (const text of next) steps.push({ kind: "+", text });
	} else {
		// Longest common run of lines, from the end, so the walk reads forward.
		const width = next.length + 1;
		const common = new Uint32Array((old.length + 1) * width);
		for (let i = old.length - 1; i >= 0; i--)
			for (let j = next.length - 1; j >= 0; j--)
				common[i * width + j] =
					old[i] === next[j]
						? (common[(i + 1) * width + j + 1] ?? 0) + 1
						: Math.max(
								common[(i + 1) * width + j] ?? 0,
								common[i * width + j + 1] ?? 0,
							);
		let i = 0;
		let j = 0;
		while (i < old.length || j < next.length) {
			if (i < old.length && j < next.length && old[i] === next[j]) {
				steps.push({ kind: " ", text: old[i++] ?? "" });
				j++;
			} else if (
				i < old.length &&
				(j >= next.length ||
					(common[(i + 1) * width + j] ?? 0) >=
						(common[i * width + j + 1] ?? 0))
			)
				// What goes out reads before what comes in.
				steps.push({ kind: "-", text: old[i++] ?? "" });
			else steps.push({ kind: "+", text: next[j++] ?? "" });
		}
	}
	const near = (index: number) =>
		steps[index]?.kind !== " " ||
		steps[index - 1]?.kind === "-" ||
		steps[index - 1]?.kind === "+" ||
		steps[index + 1]?.kind === "-" ||
		steps[index + 1]?.kind === "+";
	const lines: string[] = [];
	let skipped = false;
	steps.forEach((step, index) => {
		if (!near(index)) {
			skipped = true;
			return;
		}
		if (skipped) lines.push("…");
		skipped = false;
		lines.push(`${step.kind} ${step.text}`);
	});
	const shown =
		lines.length > maxLines
			? [...lines.slice(0, maxLines), `… ${lines.length - maxLines} more lines`]
			: lines;
	return {
		lines: shown,
		removed: steps.filter((step) => step.kind === "-").length,
		added: steps.filter((step) => step.kind === "+").length,
	};
}

const scheduleWords = (schedule: Row["schedule"]) => {
	try {
		return describeSchedule(schedule as Parameters<typeof describeSchedule>[0]);
	} catch {
		return "its schedule";
	}
};
const placeWords = (place: string | undefined) =>
	place === "cloud" ? "in the cloud" : "on this computer";
const permissionWords = (permissions: string | undefined) =>
	permissions === "trusted"
		? "change files and run commands"
		: "only look (read-only)";
const chatWords = (mode: string | undefined) =>
	mode === "existing"
		? "one chat"
		: mode === "none"
			? "the Library only"
			: "a new chat each run";
const notifyWords = (notify: string | undefined) =>
	notify === "always"
		? "after every run"
		: notify === "changes"
			? "when its answer changes"
			: notify === "never"
				? "never"
				: "when a run fails";
const capWords = (usd: number | undefined) =>
	typeof usd === "number" && usd > 0 ? `$${usd.toFixed(2)}` : "none";
const triggerWords = (on: boolean, filter: string | undefined) =>
	!on
		? "only on schedule"
		: filter === "gitlab-merge-request-opened"
			? "a merge request is opened in GitLab"
			: "another tool contacts its link";

export async function answerScheduledAction(
	service: ScheduledChatService,
	request: ScheduledAction,
): Promise<string> {
	try {
		const snapshot = await service.snapshot();
		const found = findTask(snapshot.tasks, request.task);
		if ("error" in found) return found.error;
		const task = found.task;
		switch (request.action) {
			case "run":
				await service.runNow(task.id);
				return `Started "${task.name}" now. Its run shows in Library → Scheduled${task.place === "cloud" ? " and in Review → Cloud" : ""}.`;
			case "stop":
				await service.stop(task.id);
				return `Stopped the run of "${task.name}" that was going.`;
			case "new_link":
				if (task.place !== "cloud")
					return `"${task.name}" runs on this computer; only a cloud task can be started from a link.`;
				await service.newWebhook(task.id);
				return `Made a new link for "${task.name}" and copied it to the person's clipboard (it is not shown to you). The old link no longer works: tell them to paste the new one wherever the old one was, such as GitLab's webhook settings.`;
			case "copy_template":
				await service.copyTemplate(task.id);
				return `Copied "${task.name}" to the person's clipboard as a template: what it does and when, without its chats, files, secrets or sign-ins. Anyone can paste it with "Paste a template" in Library → Scheduled.`;
			case "open_form":
				await service.openForm(task.id);
				return `Opened "${task.name}"'s form in Library → Scheduled for the person, with More options open. Tell them what to set there.`;
			case "pause":
			case "resume": {
				const enabled = request.action === "resume";
				await service.setEnabled(task.id, enabled);
				return `"${task.name}" is ${enabled ? "on again" : "paused"}.`;
			}
			case "delete": {
				// The person approved this in the chat; the service does not ask again.
				await service.remove(task.id);
				const left = (await service.snapshot()).tasks.some(
					(row) => row.id === task.id,
				);
				return left
					? `"${task.name}" is still there: the delete did not go through.`
					: `Deleted "${task.name}".`;
			}
			case "update": {
				let folder = task.folder;
				if (request.folder) {
					const project = projectFolder(request.folder, snapshot.folders ?? []);
					if ("error" in project) return `Not changed: ${project.error}`;
					folder = project.folder;
				}
				const place = request.place ?? task.place;
				const chatMode = request.chatMode ?? task.chatMode;
				const cloud = place === "cloud";
				const cap =
					request.spendCapUsd !== undefined
						? request.spendCapUsd > 0
							? request.spendCapUsd
							: undefined
						: task.spendCapUsd;
				const webhook = cloud && (request.webhook ?? task.webhook === true);
				const form: ScheduledForm = {
					id: task.id,
					name: request.name ?? task.name,
					prompt: request.prompt ?? task.prompt,
					folder,
					place,
					schedule: request.schedule
						? { timezone: task.schedule.timezone, ...request.schedule }
						: task.schedule,
					permissions: request.permissions ?? task.permissions,
					postMessages: request.postMessages ?? task.postMessages === true,
					model: request.modelId ?? task.model ?? "",
					effort: request.effort ?? task.effort ?? "",
					chatMode,
					chatId:
						chatOf(request.chatId, request.chatOfRequest) ??
						(chatMode === "existing" ? (task.chatId ?? "") : ""),
					filingFolderId: request.filingFolderId ?? task.filingFolderId ?? "",
					...(request.fileInNewFolder === true &&
					!request.filingFolderId &&
					chatMode !== "none"
						? { fileInNewFolder: true, filingFolderId: "" }
						: {}),
					// Kept unless asked: leaving these out would clear them.
					notify: request.notify ?? task.notify ?? "failures",
					...(cloud && cap !== undefined ? { spendCapUsd: cap } : {}),
					...(webhook
						? {
								webhook: true,
								webhookFilter:
									request.webhookFilter ?? task.webhookFilter ?? "any",
							}
						: {}),
					// Keep a cloud task's files; secrets and sign-ins are not touched.
					...(task.hasFiles ? { files: "keep" } : {}),
				};
				const error = await service.save(form);
				if (error) return `Not changed: ${error}`;
				if (request.enabled !== undefined && request.enabled !== task.enabled)
					await service.setEnabled(task.id, request.enabled);
				return `Updated "${form.name as string}"${
					request.enabled === undefined
						? ""
						: request.enabled
							? " and it is on"
							: " and it is paused"
				}. Only the fields you gave changed.`;
			}
		}
	} catch (error) {
		return `Could not ${request.action} the task: ${error instanceof Error ? error.message : String(error)}`;
	}
}

/** Answers the agent's `app_scheduled_request` events. */
export function answerScheduledRequests(
	daemon: {
		onUpdate(
			listener: (sessionId: string, runId: string, event: AgentEvent) => void,
		): vscode.Disposable;
		answerAppView(
			sessionId: string,
			runId: string,
			requestId: string,
			text: string,
		): Promise<void>;
	},
	service: ScheduledChatService,
): vscode.Disposable {
	return daemon.onUpdate((sessionId, runId, event) => {
		if (
			event.type !== "app_scheduled_request" &&
			event.type !== "app_scheduled_describe"
		)
			return;
		const request: ScheduledAction = {
			action: event.action,
			task: event.task,
			...(event.name ? { name: event.name } : {}),
			...(event.prompt ? { prompt: event.prompt } : {}),
			...(event.schedule ? { schedule: event.schedule } : {}),
			...(event.place ? { place: event.place } : {}),
			...(event.permissions ? { permissions: event.permissions } : {}),
			...(event.modelId ? { modelId: event.modelId } : {}),
			...(event.effort ? { effort: event.effort } : {}),
			...(event.chatMode ? { chatMode: event.chatMode } : {}),
			...(event.chatId ? { chatId: event.chatId } : {}),
			...(event.filingFolderId ? { filingFolderId: event.filingFolderId } : {}),
			...(event.folder ? { folder: event.folder } : {}),
			...(event.postMessages !== undefined
				? { postMessages: event.postMessages }
				: {}),
			...(event.enabled !== undefined ? { enabled: event.enabled } : {}),
			...(event.notify ? { notify: event.notify } : {}),
			...(event.spendCapUsd !== undefined
				? { spendCapUsd: event.spendCapUsd }
				: {}),
			...(event.webhook !== undefined ? { webhook: event.webhook } : {}),
			...(event.webhookFilter ? { webhookFilter: event.webhookFilter } : {}),
			...(event.fileInNewFolder !== undefined
				? { fileInNewFolder: event.fileInNewFolder }
				: {}),
			chatOfRequest: sessionId,
		};
		// Asked first, for the approval: only words, nothing done.
		const answer =
			event.type === "app_scheduled_describe"
				? describeScheduledAction(service, request)
						.then((text) => text ?? "")
						.catch(() => "")
				: answerScheduledAction(service, request);
		void answer.then((text) =>
			daemon
				.answerAppView(sessionId, runId, event.requestId, text.slice(0, 20_000))
				.catch(() => undefined),
		);
	});
}
