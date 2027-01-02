/**
 * Requests from a browser tab (docs/web-app.md). The same handlers answer
 * them as answer the app's own window, through the same `dispatch`; what
 * differs is decided here, in one place:
 *
 * - A request runs inside `runRemote`, so the host can tell (`isRemote()`).
 * - Links the host would open in the computer's browser go back to the tab,
 *   which opens them itself (`remoteOpen`).
 * - Anything that acts on the computer's own desktop (Finder, opening a
 *   file, the Trash, file pickers, the clipboard) is refused
 *   (`refuseOnComputer`): nobody is sitting at it.
 * - Only the requests named in ALLOWED_REMOTELY run at all; everything
 *   else, and anything new, is refused until it is added there. Sign-ins,
 *   secrets, security settings, updates, quitting and the app's own browser
 *   window are refused by name as well (REFUSED_REMOTELY), so a slip in the
 *   allow-list cannot let them through.
 * - Some allowed requests are refused for what they ask (`remoteProblem`):
 *   nothing from a browser may make a chat unrestricted, give a standing
 *   approval, or make a scheduled task trusted or posting. Those outlive
 *   the browser session, so they are decided at the computer.
 * - What a browser does that matters later (approvals, permission changes,
 *   scheduled tasks) is reported for the server's audit log (`auditAction`).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { RequestError } from "./check.js";
import { dispatch } from "./dispatch.js";
import type { Handlers, HostContext } from "./types.js";

/** One browser request; `done` once it has been answered, so work it left
 * running is not taken for the browser's from then on. */
type RemoteCall = { open: string[]; done: boolean; policy: RemotePolicy };

/**
 * Whose keyboard a browser tab is. On a person's own **computer** the tab is
 * a second way in, and what outlives the browser session (standing
 * approvals, unrestricted chats, tasks that post) is decided at the
 * computer. In a **cloud** workspace (docs/design/cloud-workspace.md) there
 * is no computer: the tab is the only keyboard, so it may set up connectors,
 * scheduled tasks and permission modes; only what needs a desktop (Finder,
 * files opened here, pickers, the app's own browser window, updates,
 * quitting, signing this host in or out) stays refused.
 */
export type RemotePolicy = "computer" | "cloud";

const calls = new AsyncLocalStorage<RemoteCall>();

/** Requests a browser tab may make. Read-only views, chatting, and managing
 * chats, folders, memory and scheduled tasks; never anything that signs in,
 * changes how the app is protected, or needs someone at the computer. */
export const ALLOWED_REMOTELY: ReadonlySet<string> = new Set([
	"account.connection",
	"account.copySupportDetails",
	"account.feedback.mine",
	"account.feedback.reply",
	"account.feedback.send",
	"account.notify",
	"account.openDashboard",
	"account.provider.test",
	"account.reconcileUsage",
	"account.remote.state",
	"account.restartDaemons",
	"account.setThemeColours",
	"account.status",
	"account.workingRuns",
	"admin.status",
	"app.folders",
	"app.info",
	"app.openLink",
	"app.setPreference",
	"app.update.state",
	"chat.answer",
	"chat.autoTitle",
	"chat.compact",
	"chat.create",
	"chat.decide",
	"chat.delete",
	"chat.endWait",
	"chat.export",
	"chat.follow",
	"chat.fork",
	"chat.get",
	"chat.handoff.done",
	"chat.handoff.export",
	"chat.handoff.import",
	"chat.interrupt",
	"chat.list",
	"chat.models",
	"chat.nextPrompt",
	"chat.older",
	"chat.open",
	"chat.permission",
	"chat.plan",
	"chat.preferences",
	"chat.queue",
	"chat.queueEdit",
	"chat.queueMove",
	"chat.queueRemove",
	"chat.rename",
	"chat.reroute",
	"chat.restore",
	"chat.resume",
	"chat.rewind",
	"chat.send",
	"chat.setDefaults",
	"chat.modelEfforts",
	"chat.settings",
	"chat.skills",
	"chat.stop",
	"chat.taskCancel",
	"chat.taskDetail",
	"chat.taskRetry",
	"chat.usage",
	"chatCopies.get",
	"chatCopies.list",
	"chatCopies.moved",
	"chatCopies.status",
	"chatCopies.syncNow",
	"chatCopies.view",
	"headquarters.attention",
	"headquarters.autoLayout",
	"headquarters.cityLook",
	"headquarters.decide",
	"headquarters.dismissAway",
	"headquarters.districts",
	"headquarters.follow",
	"headquarters.followEvents",
	"headquarters.islandMove",
	"headquarters.islandsAuto",
	"headquarters.look",
	"headquarters.memoryUrl",
	"headquarters.model",
	"headquarters.persona",
	"headquarters.recover",
	"headquarters.routes",
	"headquarters.setStill",
	"headquarters.setView",
	"headquarters.swap",
	"headquarters.world",
	"library.artifactVersions",
	"library.attachProcess",
	"library.budgetCancel",
	"library.budgetDismiss",
	"library.budgetRefresh",
	"library.budgetRequest",
	"library.cancelAgent",
	"library.chooseArtifactVersion",
	"library.clearTasks",
	"library.data",
	"library.deleteArtifact",
	"library.deleteConversation",
	"library.deleteFolder",
	"library.forkConversation",
	"library.memoryAccept",
	"library.memoryDismiss",
	"library.memoryEdit",
	"library.memoryForget",
	"library.memoryForgetAll",
	"library.memoryPromote",
	"library.memorySetLearning",
	"library.moveConversation",
	"library.moveConversationToRoot",
	"library.newFolder",
	"library.open",
	"library.openWebsite",
	"library.publishCanvas",
	"library.publishMade",
	"library.publishPicked",
	"library.renameConversation",
	"library.renameFolder",
	"library.replyFeedback",
	"library.restartDaemon",
	"library.resumeChat",
	"library.resumeConversation",
	"library.reviewTask",
	"library.searchHistory",
	"library.sendFeedback",
	"library.setArtifactVisibility",
	"library.setNotification",
	"library.setAutomation",
	"automation.defaults",
	// Kept by the team server, with the person's own sign-in: the same from
	// a browser tab as from the app.
	"library.slack.confirm",
	"library.slack.link",
	"library.slack.setPrefs",
	"library.slack.state",
	"library.slack.unlink",
	"library.startAgent",
	"library.syncNow",
	"library.syncStatus",
	"library.stopChat",
	"library.testNotification",
	"library.toggleSkill",
	"library.updateArtifact",
	"library.usageNode",
	"library.usageRun",
	"orchestrations.answer",
	"orchestrations.decide",
	"orchestrations.dismiss",
	"orchestrations.followUp",
	"orchestrations.followUpDraft",
	"orchestrations.list",
	"orchestrations.models",
	"orchestrations.saveTemplate",
	"orchestrations.start",
	"orchestrations.step",
	"orchestrations.stop",
	"orchestrations.tell",
	"orchestrations.templates",
	"review.ciJob",
	"review.deliverable",
	"review.diff",
	"review.jiraLoad",
	"review.jiraSave",
	"review.jiraSearch",
	"review.jiraSprints",
	"review.openLinked",
	"review.pipeline",
	"review.processOutput",
	"review.removeMergeRequest",
	"review.removeServer",
	"review.snapshot",
	"review.worker",
	"review.workers",
	"scheduled.chats",
	"scheduled.clearFiles",
	"scheduled.cloudAct",
	"scheduled.cloudLog",
	"scheduled.cloudTask",
	"scheduled.copyTemplate",
	"scheduled.createFolder",
	"scheduled.openLink",
	"scheduled.pasteTemplate",
	"scheduled.remove",
	"scheduled.runNow",
	"scheduled.save",
	"scheduled.snapshot",
	"scheduled.stop",
	"workspace.createFolder",
	"workspace.delete",
	"workspace.deleteFolder",
	"workspace.dismissFailure",
	"workspace.export",
	"workspace.fork",
	"workspace.list",
	"workspace.moveChats",
	"workspace.moveFolder",
	"workspace.archive",
	"workspace.pin",
	"workspace.removeFolder",
	"workspace.rename",
	"workspace.renameFolder",
	"workspace.restartDaemon",
	"workspace.summary",
]);

/** Requests a browser tab may never make, named so that adding one to the
 * allow-list by mistake still refuses it: they change how the app is
 * protected, sign in or out (those flows finish on the computer), act on the
 * app itself, or drive a window on the computer. */
export const REFUSED_REMOTELY: ReadonlySet<string> = new Set([
	"account.cancelSignIn",
	"account.databricksSignIn",
	"account.provider.done",
	"account.provider.save",
	"account.quit",
	"account.signIn",
	"account.signOut",
	"account.updates.open",
	"account.remote.set",
	"account.remote.disconnect",
	"account.remote.denyPairing",
	"admin.call",
	"admin.open",
	"app.update.install",
	"app.update.restart",
	"browser.back",
	"browser.close",
	"browser.external",
	"browser.forward",
	"browser.go",
	"browser.open",
	"browser.place",
	"browser.reload",
	"browser.select",
	"browser.state",
	"browser.stop",
	"library.addMcp",
	"library.manageCustomAgents",
	"library.manageMcp",
	"library.setConnector",
	"library.setMcpToken",
	"library.signIn",
	"library.signInArtifacts",
	"library.signOut",
	"library.signinAdd",
	"library.signinAddCustom",
	"library.signinAddGitlab",
	"library.signinAddSlack",
	"library.signinAgain",
	// Never sent to a host: a cloud workspace's tab does it with the server
	// itself (page/src/account/databricks-paste.js); a computer's tab may not.
	"library.signinDatabricksPaste",
	"library.signinEdit",
	"library.signinOauthAgain",
	"library.signinRemove",
	"library.signinToken",
	"library.trustSkill",
	"scheduled.chooseFiles",
	"scheduled.newWebhook",
	"scheduled.setEnabled",
	"workspace.addFolder",
]);

/** What a cloud workspace's tab may do beyond a computer's: it is the
 * workspace's only keyboard. */
const CLOUD_ONLY = [
	"connectors.oauthComplete",
	// By name and address (the page asks): no file to open in an editor.
	"library.addMcp",
	"library.manageCustomAgents",
	"library.manageMcp",
	"library.setConnector",
	"library.setMcpToken",
	"library.signinAddCustom",
	"library.signinAddGitlab",
	"library.signinEdit",
	"library.signinOauthAgain",
	"library.signinRemove",
	"library.signinToken",
	"library.trustSkill",
	"scheduled.newWebhook",
	"scheduled.setEnabled",
	"workspace.addRepository",
	"workspace.repositories",
];
export const ALLOWED_IN_CLOUD: ReadonlySet<string> = new Set([
	...ALLOWED_REMOTELY,
	...CLOUD_ONLY,
]);
/** Refused in a cloud workspace whatever the allow-list says: they need a
 * desktop, or would sign this host in or out of the team server. */
export const REFUSED_IN_CLOUD: ReadonlySet<string> = new Set(
	[...REFUSED_REMOTELY].filter((kind) => !CLOUD_ONLY.includes(kind)),
);

export const ON_COMPUTER =
	"works only in HitchQuill on the computer, not from the browser";

/** Whether the request being answered came from a browser tab. */
export function isRemote(): boolean {
	const call = calls.getStore();
	return call !== undefined && !call.done;
}

/** Whether it came from a browser tab that is not the host's own keyboard:
 * a tab using someone's computer, not a cloud workspace's. What outlives the
 * browser session is decided at the computer for these only. */
export function isRemoteOnComputer(): boolean {
	const call = calls.getStore();
	return call !== undefined && !call.done && call.policy === "computer";
}

/** For a browser tab's request, hands an https link back to the tab to open
 * and says so; false otherwise (the caller opens it here as usual). */
export function remoteOpen(url: string): boolean {
	const call = calls.getStore();
	if (!call || call.done) return false;
	if (!/^https:\/\//.test(url))
		throw new RequestError(`Opening files ${ON_COMPUTER}`);
	if (call.open.length < 5) call.open.push(url);
	return true;
}

/** Throws for a browser tab's request: `what` happens on the computer. */
export function refuseOnComputer(what: string): void {
	if (isRemote()) throw new RequestError(`${what} ${ON_COMPUTER}`);
}

/** Starts work that outlives the request (a run's stream, a scheduled
 * run) outside it, so what that work opens later is not taken for the
 * browser's. */
export function detached<T>(start: () => T): T {
	return calls.exit(start);
}

type Input = Record<string, unknown>;

const asRecord = (value: unknown): Input =>
	value && typeof value === "object" && !Array.isArray(value)
		? (value as Input)
		: {};

/** Why a browser tab may not make this request, or undefined if it may. */
export function remoteProblem(
	kind: string,
	input: Input,
	allowed?: ReadonlySet<string>,
	policy: RemotePolicy = "computer",
): string | undefined {
	if (policy === "cloud") {
		if (REFUSED_IN_CLOUD.has(kind) || !(allowed ?? ALLOWED_IN_CLOUD).has(kind))
			return "That isn't available in a cloud workspace";
		return undefined;
	}
	if (REFUSED_REMOTELY.has(kind) || !(allowed ?? ALLOWED_REMOTELY).has(kind))
		return `That ${ON_COMPUTER}`;
	// No chat or orchestration made unrestricted from a browser.
	if (input.permissionMode === "unrestricted")
		return `Unrestricted chats ${ON_COMPUTER}`;
	// One decision at a time: standing approvals are given at the computer.
	if (
		kind === "chat.decide" &&
		(input.grant !== undefined ||
			input.grantMinutes !== undefined ||
			input.choice === "always")
	)
		return `Approving for longer than this once ${ON_COMPUTER}`;
	// A task that runs on its own with changes or posts, set up or edited
	// from a browser, would keep running after the browser is gone.
	// "Always" leaves a standing command pattern for the cloud run.
	if (kind === "scheduled.cloudAct" && input.action === "always")
		return `Approving for good ${ON_COMPUTER}`;
	if (kind === "scheduled.save") {
		const form = asRecord(input.form);
		if (
			input.allowChanges === true ||
			input.allowPosting === true ||
			form.permissions === "trusted" ||
			form.postMessages === true
		)
			return `Scheduled tasks that make changes or post messages ${ON_COMPUTER}`;
		// A cloud task can hold secrets, post through the person's
		// connections and take a webhook: all standing power.
		if (
			form.place === "cloud" ||
			form.webhook === true ||
			(form.access !== undefined && form.access !== null)
		)
			return `Cloud tasks, webhooks and task access ${ON_COMPUTER}`;
	}
	return undefined;
}

/** What to tell the server's audit log a browser did, if anything. */
export function auditAction(kind: string, input: Input): string | undefined {
	if (kind === "chat.decide" || kind === "orchestrations.decide")
		return input.decision === "deny" || input.approved === false
			? "denied a tool call"
			: "approved a tool call";
	if (kind === "headquarters.decide")
		return input.approve === true
			? "approved a tool call"
			: "denied a tool call";
	if (kind === "chat.answer" || kind === "orchestrations.answer")
		return "answered a question";
	if (kind === "chat.permission") return "changed a chat's permissions";
	if (kind === "scheduled.cloudAct" && input.action === "approve")
		return "approved a tool call";
	if (kind === "scheduled.cloudAct" && input.action === "deny")
		return "denied a tool call";
	if (kind === "scheduled.save") return "saved a scheduled task";
	if (kind === "scheduled.runNow") return "ran a scheduled task";
	return undefined;
}

export type RemoteAnswer =
	{ ok: true; result: unknown; open?: string[] } | { ok: false; error: string };

/** Answers one request from a browser tab. Never throws: a refusal or a
 * failure is an answer too. */
export async function dispatchRemote(
	handlers: Handlers,
	input: unknown,
	context: HostContext,
	report?: (action: string) => void,
	/** The allow-list (tests add their own probes). */
	allowed?: ReadonlySet<string>,
	policy: RemotePolicy = "computer",
): Promise<RemoteAnswer> {
	const call: RemoteCall = { open: [], done: false, policy };
	try {
		if (!input || typeof input !== "object" || Array.isArray(input))
			throw new RequestError("Not a request");
		const record = asRecord(input);
		const kind = typeof record.kind === "string" ? record.kind : "";
		const problem = remoteProblem(kind, record, allowed, policy);
		if (problem) {
			report?.("refused a request");
			throw new RequestError(problem);
		}
		const result = await calls
			.run(call, () => dispatch(handlers, input, context))
			.finally(() => {
				call.done = true;
			});
		const action = auditAction(kind, record);
		if (action) report?.(action);
		return {
			ok: true,
			result: result === undefined ? null : result,
			...(call.open.length ? { open: call.open } : {}),
		};
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
