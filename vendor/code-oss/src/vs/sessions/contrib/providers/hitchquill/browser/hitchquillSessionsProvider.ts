/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IntervalTimer } from '../../../../../base/common/async.js';
import { decodeBase64, encodeBase64, VSBuffer } from '../../../../../base/common/buffer.js';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { Disposable, DisposableMap, IReference } from '../../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../../base/common/network.js';
import { autorun, constObservable, observableValue, IObservable } from '../../../../../base/common/observable.js';
import { ThemeIcon } from '../../../../../base/common/themables.js';
import { truncate } from '../../../../../base/common/strings.js';
import { URI } from '../../../../../base/common/uri.js';
import { localize } from '../../../../../nls.js';
import { CommandsRegistry, ICommandService } from '../../../../../platform/commands/common/commands.js';
import { IInstantiationService } from '../../../../../platform/instantiation/common/instantiation.js';
import { ILabelService } from '../../../../../platform/label/common/label.js';
import { ILogService } from '../../../../../platform/log/common/log.js';
import { INotificationService, Severity } from '../../../../../platform/notification/common/notification.js';
import { ExtensionIdentifier } from '../../../../../platform/extensions/common/extensions.js';
import { basename, dirname } from '../../../../../base/common/resources.js';
import {
	ChatInteractivity, IChat, IChatCheckpoints, ISession, ISessionCapabilities, ISessionFolder, ISessionType,
	ISessionWorkspace, SESSION_WORKSPACE_GROUP_LOCAL, SessionStatus, toSessionId,
} from '../../../../services/sessions/common/session.js';
import {
	IDeleteChatOptions, ISendRequestOptions, ISessionChangeEvent, ISessionModelPickerOptions,
	ISessionModelsSetupAction, ISessionModelsSnapshot, ISessionsProvider,
} from '../../../../services/sessions/common/sessionsProvider.js';
import { ChatAgentLocation } from '../../../../../workbench/contrib/chat/common/constants.js';
import {
	IChatCommandButton, IChatSendRequestOptions, IChatService, IChatSubagentToolInvocationData,
	IChatSimpleToolInvocationData, IChatToolInvocationSerialized,
} from '../../../../../workbench/contrib/chat/common/chatService/chatService.js';
import { ChatModel, IChatModel, ISerializableChatData, ISerializableChatRequestData, SerializedChatResponsePart } from '../../../../../workbench/contrib/chat/common/model/chatModel.js';
import { ILanguageModelChatMetadataAndIdentifier } from '../../../../../workbench/contrib/chat/common/languageModels.js';
import { ModelIdentifierResolution } from '../../../../../workbench/contrib/chat/common/modelSelection.js';
import {
	IHitchQuillModelListResult, IHitchQuillSessionMessage, IHitchQuillSessionSummary, IHitchQuillSessionToolRequest, IHitchQuillSessionUpdateEvent, HitchQuillSessionsBridgeCoreCommand, HitchQuillSessionsBridgeExtensionCommand,
} from '../common/hitchquillSessionsBridge.js';

/** The chat participant (`apps/hitchquill-code/extension/src/nativeChat.ts`) every HitchQuill session's real chat model is driven by. */
const HITCHQUILL_CHAT_AGENT_ID = 'hitchquill.local';

/**
 * Kept in sync by hand with `AUTO_MODEL_ID` in
 * `apps/hitchquill-code/extension/src/modelConfiguration.ts` -- the sentinel
 * identifier for the synthetic "Auto" entry, never a real provider model id.
 */
const HITCHQUILL_AUTO_MODEL_ID = 'auto';

/** HitchQuill session type — a daemon-backed session against a chosen repo/branch. */
export const HitchQuillSessionType: ISessionType = {
	id: 'hitchquill',
	label: localize('hitchquillSession', "HitchQuill"),
	icon: Codicon.rocket,
	// MVP (see HITCHQUILL_SESSIONS_PROVIDER.md): a new session runs against the
	// repo's *current* checked-out branch. Worktree/base-branch selection —
	// the parity target for baseAgentHostSessionsProvider's
	// `SessionConfigKey.Branch` UX — is explicit follow-up.
	supportsWorktreeConfiguration: false,
};

export const HITCHQUILL_PROVIDER_ID = 'hitchquill';

/**
 * The daemon's fixed set of interaction modes -- mirrors `chat.ts`'s
 * `isChatMode` guard in the regular window (`"Ask" | "Plan" | "Agent" |
 * "Debug"`), which is itself the exact set of mode strings
 * `PromptParams.mode` (`packages/protocol/src/index.ts`) accepts. Unlike
 * models, this list isn't discovered from the daemon -- it's a fixed part
 * of the protocol, so there's nothing to fetch.
 */
export const HITCHQUILL_MODES: ReadonlyArray<{ readonly id: string; readonly label: string; readonly description: string; readonly icon: ThemeIcon }> = [
	{ id: 'Ask', label: localize('hitchquillSessionsProvider.mode.ask', "Ask"), description: localize('hitchquillSessionsProvider.mode.ask.description', "Answers questions and reads code without making changes."), icon: Codicon.commentDiscussion },
	{ id: 'Plan', label: localize('hitchquillSessionsProvider.mode.plan', "Plan"), description: localize('hitchquillSessionsProvider.mode.plan.description', "Writes a plan for a task before doing any work."), icon: Codicon.checklist },
	{ id: 'Agent', label: localize('hitchquillSessionsProvider.mode.agent', "Agent"), description: localize('hitchquillSessionsProvider.mode.agent.description', "Makes changes and runs commands to complete a task."), icon: Codicon.play },
	{ id: 'Debug', label: localize('hitchquillSessionsProvider.mode.debug', "Debug"), description: localize('hitchquillSessionsProvider.mode.debug.description', "Investigates a failure and gathers evidence before proposing a fix."), icon: Codicon.bug },
];
const HITCHQUILL_DEFAULT_MODE = { id: 'Agent', kind: 'agent' };

/** Encodes a repo root + daemon session id into a stable resource the rest of the sessions layer can key off of. */
const SCHEME = 'hitchquill-session';

function encodeRepoRoot(repoRoot: string): string {
	// `Buffer` is Node-only and unavailable in this renderer-context provider
	// (unlike the extension host, where the rest of HitchQuill's code runs) --
	// use VS Code's own cross-platform base64 helpers instead.
	return encodeBase64(VSBuffer.fromString(repoRoot), false, true);
}

function decodeRepoRoot(segment: string): string {
	return decodeBase64(segment).toString();
}

function makeResource(repoRoot: string, sessionId: string): URI {
	return URI.from({ scheme: SCHEME, path: `/${encodeRepoRoot(repoRoot)}/${sessionId}` });
}

function parseResource(resource: URI): { repoRoot: string; sessionId: string } | undefined {
	if (resource.scheme !== SCHEME) {
		return undefined;
	}
	const parts = resource.path.split('/').filter(Boolean);
	if (parts.length !== 2) {
		return undefined;
	}
	try {
		return { repoRoot: decodeRepoRoot(parts[0]), sessionId: parts[1] };
	} catch {
		return undefined;
	}
}

/** Wraps plain text as a markdown-ish response part, matching the trailing-blank-line spacing convention below. */
function toMarkdownPart(text: string): SerializedChatResponsePart {
	return { value: `${text}\n\n` };
}

/**
 * Best-effort human label for a `readFile`/`writeFile`/`applyPatch`/
 * `searchReplace`/`editBatch`/`createCanvas`/`updateCanvas` tool call. These
 * map to tier-2 {@link IChatTaskSerialized} progress cards rather than real
 * tool-invocation cards: producing a genuine file-edit card (`textEditGroup`)
 * needs actual before/after edits, which the daemon's history doesn't carry
 * (only the tool's raw arguments and a result string) -- see the class doc
 * for the tier-1/tier-2 split.
 */
function describeFileToolCall(toolRequest: IHitchQuillSessionToolRequest): string {
	const args = toolRequest.arguments;
	const path = typeof args.path === 'string' ? args.path : undefined;
	switch (toolRequest.tool) {
		case 'readFile':
			return path ? localize('hitchquillSessionsProvider.readFile', "Read {0}", path) : localize('hitchquillSessionsProvider.readFileGeneric', "Read a file");
		case 'writeFile':
			return path ? localize('hitchquillSessionsProvider.wroteFile', "Wrote {0}", path) : localize('hitchquillSessionsProvider.wroteFileGeneric', "Wrote a file");
		case 'applyPatch':
		case 'searchReplace':
			return path ? localize('hitchquillSessionsProvider.editedFile', "Edited {0}", path) : localize('hitchquillSessionsProvider.editedFileGeneric', "Edited a file");
		case 'editBatch': {
			const count = Array.isArray(args.edits) ? args.edits.length : undefined;
			return count !== undefined
				? localize('hitchquillSessionsProvider.editedFiles', "Edited {0} file(s)", count)
				: localize('hitchquillSessionsProvider.editedFileGeneric', "Edited a file");
		}
		case 'createCanvas':
			return path ? localize('hitchquillSessionsProvider.createdCanvas', "Created canvas {0}", path) : localize('hitchquillSessionsProvider.createdCanvasGeneric', "Created a canvas");
		case 'updateCanvas':
			return path ? localize('hitchquillSessionsProvider.updatedCanvas', "Updated canvas {0}", path) : localize('hitchquillSessionsProvider.updatedCanvasGeneric', "Updated a canvas");
		case 'listDir':
			return path ? localize('hitchquillSessionsProvider.listedDir', "Listed {0}", path) : localize('hitchquillSessionsProvider.listedDirGeneric', "Listed a directory");
		case 'grepSearch': {
			const pattern = typeof args.pattern === 'string' ? args.pattern : undefined;
			return pattern ? localize('hitchquillSessionsProvider.grepSearch', "Searched for \"{0}\"", pattern) : localize('hitchquillSessionsProvider.grepSearchGeneric', "Searched file contents");
		}
		case 'historySearch': {
			const query = typeof args.query === 'string' ? args.query : undefined;
			return query ? localize('hitchquillSessionsProvider.historySearch', "Searched this chat for \"{0}\"", query) : localize('hitchquillSessionsProvider.historySearchGeneric', "Searched chat history");
		}
		case 'semanticSearch': {
			const query = typeof args.query === 'string' ? args.query : undefined;
			return query ? localize('hitchquillSessionsProvider.semanticSearch', "Searched for \"{0}\"", query) : localize('hitchquillSessionsProvider.semanticSearchGeneric', "Searched the workspace");
		}
		default:
			return localize('hitchquillSessionsProvider.ranTool', "Ran {0}", toolRequest.tool);
	}
}

/**
 * Best-effort text for a completed tool call's result, for the tier-2
 * fallback card and the `task` subagent card's `result` field. Task results
 * are sometimes a JSON status payload (see `server.ts`'s background-task
 * bookkeeping) rather than plain text -- when so, its `message` field (if
 * any) is preferred over the raw JSON.
 */
function toolResultText(resultMessage: IHitchQuillSessionMessage | undefined): string | undefined {
	if (!resultMessage) {
		return undefined;
	}
	const content = resultMessage.content;
	if (content.trimStart().startsWith('{')) {
		try {
			const parsed: unknown = JSON.parse(content);
			if (parsed && typeof parsed === 'object' && typeof (parsed as { message?: unknown }).message === 'string') {
				return (parsed as { message: string }).message;
			}
		} catch {
			// Not JSON after all -- fall through to the raw content.
		}
	}
	return content;
}

/**
 * Maps one daemon `run` tool call to a tier-1 {@link IChatToolInvocationSerialized}
 * card. `source` is left `undefined`: {@link IChatToolInvocationSerialized.source}'s
 * own doc comment notes it's `undefined` on pre-1.104-serialized data, and
 * the renderer only ever reads it via `?.`, so a HitchQuill tool call (which
 * isn't registered with `ILanguageModelToolsService` and so has no real
 * {@link ToolDataSource}) can safely leave it unset.
 *
 * Uses `{kind: 'simpleToolInvocation'}` (`ChatSimpleToolProgressPart`,
 * `ChatCollapsibleInputOutputContentPart`) rather than `{kind: 'terminal'}`:
 * the terminal-specific renderer (`ChatTerminalToolProgressPart`) shows a
 * live-terminal instance's exit code/output and has no code path reading a
 * serialized command's output at all (confirmed: no `resultDetails`
 * references in that file), so a restored session's command output never
 * rendered through it no matter what data was supplied.
 */
function runCommandLine(toolRequest: IHitchQuillSessionToolRequest): string {
	const args = toolRequest.arguments;
	const command = typeof args.command === 'string' ? args.command : '';
	const argv = Array.isArray(args.args) ? args.args.filter((a): a is string => typeof a === 'string') : [];
	return [command, ...argv].join(' ').trim();
}

function runToolInvocation(toolRequest: IHitchQuillSessionToolRequest, resultMessage: IHitchQuillSessionMessage | undefined): IChatToolInvocationSerialized {
	const commandLine = runCommandLine(toolRequest);
	// The header only needs enough of the command to identify it at a glance --
	// the full multi-clause command is already visible in the Input part once
	// expanded. Mirrors the built-in Claude tool display's `Ran {firstLine}`
	// pattern (claudeToolDisplay.ts), which truncates the first line to 80 chars.
	const commandSummary = truncate(commandLine.split('\n')[0], 80);
	const failed = !!(resultMessage?.metadata as { failed?: boolean } | undefined)?.failed;
	const toolSpecificData: IChatSimpleToolInvocationData = {
		kind: 'simpleToolInvocation',
		input: commandLine,
		output: toolResultText(resultMessage) ?? localize('hitchquillSessionsProvider.noOutputRecorded', "(no output was recorded for this command)"),
	};
	return {
		presentation: undefined,
		toolSpecificData,
		invocationMessage: localize('hitchquillSessionsProvider.runningCommand', "Ran {0}", commandSummary),
		originMessage: undefined,
		pastTenseMessage: failed
			? localize('hitchquillSessionsProvider.commandFailed', "{0} failed", commandSummary)
			: localize('hitchquillSessionsProvider.ranCommand', "Ran {0}", commandSummary),
		isConfirmed: undefined,
		// Every call reaching this function comes from already-persisted
		// daemon history (see `toSerializableChatRequests`'s doc), never a
		// live in-flight one -- so it's always settled, whether or not the
		// daemon happened to record a result for it. Reporting `isComplete:
		// false` here doesn't mean "still running": `IChatModel` reads it to
		// decide whether the *whole restored turn* is still in progress (see
		// `HitchQuillSession#_trackModel`'s `requestInProgress`), which made an
		// old, already-finished session look like it was actively shimmering
		// away forever with no daemon left alive to ever finish it.
		isComplete: true,
		toolCallId: toolRequest.id,
		toolId: 'run',
		source: undefined,
		kind: 'toolInvocationSerialized',
	};
}

/**
 * Extracts the summary body from a background task's injected completion
 * message (see {@link backgroundTaskCompletionsByToolCallId}), whose content
 * is `[Sub-agent "<description>" completed]\n\n<summary>`
 * (`injectTaskResult` in `apps/agent-daemon/src/server.ts`). The bracketed
 * line is redundant with the card's own header, so only the summary after
 * the blank line is shown.
 */
function extractBackgroundTaskSummary(content: string): string {
	const separator = content.indexOf('\n\n');
	return separator === -1 ? content : content.slice(separator + 2);
}

/**
 * A background task's "started" placeholder (see
 * {@link backgroundTaskCompletionsByToolCallId}'s doc) is itself a `tool`-role
 * message under the call's own `toolCallId`, structurally indistinguishable
 * from a real result by position alone -- both land in `resultsByToolCallId`.
 * They're told apart by shape: the placeholder's content is always the JSON
 * `{taskId, status: 'queued', description, message}` payload the daemon
 * posted synchronously (see the `runInBackground` branch in
 * `apps/agent-daemon/src/server.ts`), whereas a real (foreground-task) result
 * is the sub-agent's raw summarized output text.
 */
function isBackgroundTaskStartedPlaceholder(resultMessage: IHitchQuillSessionMessage | undefined): boolean {
	if (!resultMessage) {
		return false;
	}
	try {
		const parsed: unknown = JSON.parse(resultMessage.content);
		return !!parsed && typeof parsed === 'object' && (parsed as { status?: unknown }).status === 'queued' && typeof (parsed as { taskId?: unknown }).taskId === 'string';
	} catch {
		return false;
	}
}

/**
 * Indexes the daemon history's background-task completion messages by the
 * `task` tool call they belong to. A background task (`run_in_background:
 * true`) gets an immediate "started" placeholder posted as the `tool`-role
 * result for its `toolCallId` (see {@link taskToolInvocation}'s
 * `resultMessage` param) -- by the time the sub-agent actually finishes, the
 * daemon has already replied to that call, so it can't post a second result
 * under the same id. Instead it appends a standalone `assistant`-role
 * message once the task completes, tagged with `metadata: { taskId,
 * backgroundTask: true }` where `taskId` is the *originating call's*
 * `toolCallId` -- that's the only thread back to the card that started it.
 * Without this index, `taskToolInvocation` has no way to ever show anything
 * but the stale "started" placeholder, even long after the real result
 * arrived.
 */
function backgroundTaskCompletionsByToolCallId(history: readonly IHitchQuillSessionMessage[]): Map<string, IHitchQuillSessionMessage> {
	const map = new Map<string, IHitchQuillSessionMessage>();
	for (const message of history) {
		const metadata = message.metadata as { taskId?: unknown; backgroundTask?: unknown } | undefined;
		if (metadata?.backgroundTask === true && typeof metadata.taskId === 'string') {
			map.set(metadata.taskId, message);
		}
	}
	return map;
}

/**
 * Maps one daemon `task` (sub-agent delegation) tool call to a
 * {@link IChatSubagentToolInvocationData} tool-invocation card (tier 1),
 * mirroring the sub-agent cards `MultiChatManager` shows for the same
 * history. `subAgentInvocationId` is intentionally left unset: the daemon's
 * flat history has no per-child-tool-call breakdown for a sub-agent run (it
 * only ever produces one summary message per `Task` call), so there is
 * nothing to group under it -- see `toSerializableChatRequests`'s class doc.
 */
function taskToolInvocation(toolRequest: IHitchQuillSessionToolRequest, resultMessage: IHitchQuillSessionMessage | undefined, completionMessage: IHitchQuillSessionMessage | undefined): IChatToolInvocationSerialized {
	const args = toolRequest.arguments;
	const description = typeof args.description === 'string' ? args.description : undefined;
	const agentName = typeof args.subagent_type === 'string' ? args.subagent_type : undefined;
	const rawPrompt = typeof args.prompt === 'string' ? args.prompt : undefined;
	// `chatSubagentContentPart.ts`'s collapsible prompt section splits on the
	// prompt's first `\n`: line 1 becomes the (length-limited) collapsed
	// title, everything after becomes the expanded body. The daemon's raw
	// prompt is one flat sentence with no line break, so without an explicit
	// split it hard-cuts mid-sentence at that length limit and shows the
	// remainder as the "body" -- reading as an arbitrary continuation rather
	// than a deliberate summary + detail split. Prefixing a short title line
	// (reusing `description`, already short and already shown in the card's
	// header) gives the native renderer a real short first line, so the full
	// prompt shows cleanly below it instead.
	const prompt = rawPrompt && description && !rawPrompt.includes('\n')
		? `${description}\n\n${rawPrompt}`
		: rawPrompt;
	// The "started" placeholder in `resultMessage` means nothing about
	// whether the sub-agent actually finished, only that the call was
	// accepted -- it's never shown as if it were the result. Foreground
	// (non-background) task calls have no separate placeholder or completion
	// message at all; their one-and-only result lands directly in
	// `resultMessage`, so fall back to that when there's no completion to
	// correlate and `resultMessage` isn't a placeholder. If neither is
	// available, say so honestly rather than leaving the expanded card blank
	// -- see the by-design case in `backgroundTaskCompletionsByToolCallId`'s
	// doc where the daemon was killed mid-task and never recorded one.
	const startedPlaceholder = isBackgroundTaskStartedPlaceholder(resultMessage);
	const result = completionMessage
		? extractBackgroundTaskSummary(completionMessage.content)
		: startedPlaceholder
			? localize('hitchquillSessionsProvider.subagentNoResult', "No result was recorded for this sub-agent -- it may not have finished before the session ended.")
			: toolResultText(resultMessage);
	const toolSpecificData: IChatSubagentToolInvocationData = {
		kind: 'subagent',
		// Every call reaching this function comes from already-persisted
		// daemon history, never a live in-flight one (see
		// `toSerializableChatRequests`'s class doc) -- there is no daemon
		// left running that could ever move this past "active", so it's
		// never shown as such, whether or not a real result was found.
		isActive: false,
		description,
		agentName,
		prompt,
		result,
	};
	const label = description ?? localize('hitchquillSessionsProvider.subagentGeneric', "Subagent task");
	return {
		presentation: undefined,
		toolSpecificData,
		invocationMessage: localize('hitchquillSessionsProvider.runningSubagent', "Delegating: {0}", label),
		originMessage: undefined,
		pastTenseMessage: localize('hitchquillSessionsProvider.ranSubagent', "Delegated: {0}", label),
		isConfirmed: undefined,
		// See `toolSpecificData.isActive`'s comment just above, and
		// `runToolInvocation`'s matching comment on its own `isComplete` --
		// `IChatModel` reads this to decide whether the *whole restored
		// turn* is still in progress, so leaving it `false` here made an
		// old, already-finished session look like it was actively
		// shimmering away forever.
		isComplete: true,
		toolCallId: toolRequest.id,
		toolId: 'task',
		source: undefined,
		kind: 'toolInvocationSerialized',
	};
}

/**
 * Maps one daemon tool-call message (an `assistant`-role message carrying a
 * `toolRequest`) to the response part(s) that should represent it, given the
 * matching `tool`-role result message (if the tool call's result has arrived
 * yet). `run` and `task` get real tier-1 {@link IChatToolInvocationSerialized}
 * cards; everything else falls back to a tier-2 {@link IChatTaskSerialized}
 * progress card with a descriptive label -- see the class doc above
 * `toSerializableChatRequests` for the tier-1/tier-2 split rationale.
 */
function toolCallResponsePart(toolRequest: IHitchQuillSessionToolRequest, resultMessage: IHitchQuillSessionMessage | undefined, taskCompletion: IHitchQuillSessionMessage | undefined, repoRoot: string): SerializedChatResponsePart[] {
	switch (toolRequest.tool) {
		case 'run':
			return [runToolInvocation(toolRequest, resultMessage)];
		case 'task':
			return [taskToolInvocation(toolRequest, resultMessage, taskCompletion)];
		default: {
			const label = describeFileToolCall(toolRequest);
			const parts: SerializedChatResponsePart[] = [{
				presentation: undefined,
				toolSpecificData: {
					kind: 'simpleToolInvocation',
					input: JSON.stringify(toolRequest.arguments, null, 2),
					output: toolResultText(resultMessage) ?? localize('hitchquillSessionsProvider.noToolOutputRecorded', "(no output was recorded for this tool call)"),
				},
				invocationMessage: label,
				originMessage: undefined,
				pastTenseMessage: label,
				isConfirmed: undefined,
				isComplete: true,
				toolCallId: toolRequest.id,
				toolId: toolRequest.tool,
				source: undefined,
				kind: 'toolInvocationSerialized',
			} satisfies IChatToolInvocationSerialized];
			// Canvas tools and normal HTML file writes get an extra clickable button
			// reusing the regular window's own `hitchquill.openCanvas` command
			// (`apps/hitchquill-code/extension/src/canvas.ts`) -- the same
			// webview-based canvas viewer, not a separate one, since core
			// (`vs/sessions`) has no canvas rendering of its own and the
			// canvas content (raw TSX, Babel-transpiled client-side) is
			// only ever fetched from the daemon, never carried in the
			// session's own message history.
			const path = typeof toolRequest.arguments.path === 'string' ? toolRequest.arguments.path : undefined;
			const isHtmlCanvasWrite = toolRequest.tool === 'writeFile' && /\.html?$/i.test(path ?? '');
			if (path && (toolRequest.tool === 'createCanvas' || toolRequest.tool === 'updateCanvas' || isHtmlCanvasWrite)) {
				parts.push({
					kind: 'command',
					command: {
						id: 'hitchquill.openCanvas',
						title: localize('hitchquillSessionsProvider.openCanvas', "Open Canvas"),
						arguments: [path, repoRoot],
					},
					// Every HitchQuill session is restored from the daemon's own
					// history (see `toSerializableChatData`'s doc), never a
					// live in-progress response, so `isStale` is always true
					// here -- without this, the button would render
					// permanently disabled for every HitchQuill session. Safe to
					// override: this command only re-fetches the canvas by
					// its stable path and opens/reveals a webview, it has no
					// dependency on the tool call's now-gone live state.
					alwaysEnabled: true,
				} satisfies IChatCommandButton);
			}
			return parts;
		}
	}
}

/**
 * Converts the daemon's flat message history into the paired request/response
 * turns {@link ISerializableChatData} needs. The daemon protocol has no
 * request/response grouping of its own (`IHitchQuillSessionMessage[]` is a flat,
 * chronological list) -- each `user` message starts a new turn, and every
 * message that follows it (assistant/system/tool) is folded into that turn's
 * response until the next `user` message. System messages are not rendered
 * as their own turns, mirroring the same simplification
 * `crossRepoSessions.ts#messageToTurn` makes for the same reason. A leading
 * assistant/system/tool message with no prior `user` message has nothing to
 * attach to and is dropped.
 *
 * A plain `assistant` message (no `toolRequest`) becomes a flat markdown
 * response part, same as before. An `assistant` message that carries a
 * `toolRequest` becomes a structured tool-call response part instead (see
 * {@link toolCallResponsePart}) -- `run` and `task` get real
 * {@link IChatToolInvocationSerialized} cards (tier 1), matching what
 * `MultiChatManager`'s own webview UI shows for the same history;
 * `readFile`/`writeFile`/`applyPatch`/`searchReplace`/`editBatch` and
 * `createCanvas`/`updateCanvas` get a simpler {@link IChatTaskSerialized}
 * progress card (tier 2), since a genuine file-edit card needs real
 * before/after edits the daemon's history doesn't carry. The `tool`-role
 * result message for a call is not rendered as its own response part -- it's
 * folded into the requesting call's card instead (via a one-time
 * `toolCallId -> message` index built up front, since a call's result always
 * arrives later in the flat list than its request).
 */
function toSerializableChatRequests(history: readonly IHitchQuillSessionMessage[], repoRoot: string): ISerializableChatRequestData[] {
	const resultsByToolCallId = new Map<string, IHitchQuillSessionMessage>();
	for (const message of history) {
		if (message.role === 'tool' && message.toolCallId) {
			resultsByToolCallId.set(message.toolCallId, message);
		}
	}
	const taskCompletionsByToolCallId = backgroundTaskCompletionsByToolCallId(history);

	const requests: ISerializableChatRequestData[] = [];
	let current: { readonly userMessage: IHitchQuillSessionMessage; responseParts: SerializedChatResponsePart[] } | undefined;
	const flush = () => {
		if (!current) {
			return;
		}
		requests.push({
			requestId: current.userMessage.id,
			message: current.userMessage.content,
			variableData: { variables: [] },
			response: current.responseParts.length ? current.responseParts : undefined,
			timestamp: Date.parse(current.userMessage.createdAt) || undefined,
		});
		current = undefined;
	};
	for (const message of history) {
		if (message.role === 'user') {
			flush();
			current = { userMessage: message, responseParts: [] };
			continue;
		}
		if (!current) {
			continue;
		}
		if (message.role === 'tool') {
			// Folded into the requesting call's card above -- not its own part.
			continue;
		}
		{
			const metadata = message.metadata as { taskId?: unknown; backgroundTask?: unknown } | undefined;
			if (metadata?.backgroundTask === true && typeof metadata.taskId === 'string') {
				// Folded into the originating `task` call's card instead (see
				// `backgroundTaskCompletionsByToolCallId`) -- not its own part.
				continue;
			}
		}
		if (message.toolRequest) {
			// A tool-call message can carry leading assistant text (the model's
			// reasoning/narration right before the call) alongside the call
			// itself -- each daemon message in a turn gets its own response
			// part, and the renderer adds no spacing of its own between them
			// (see `toMarkdownPart`), so the two are pushed as separate parts.
			// For `run` calls specifically, that narration is sometimes just
			// the model restating the shell command it's about to invoke --
			// redundant with the terminal card's own commandLine display right
			// below it. Only that exact-match case is suppressed; genuine
			// distinct reasoning text (the common case, including for other
			// tool types) is kept.
			const isRedundantRunNarration = message.toolRequest.tool === 'run'
				&& message.content.trim().toLowerCase() === runCommandLine(message.toolRequest).toLowerCase();
			if (!isRedundantRunNarration && message.content.trim()) {
				current.responseParts.push(toMarkdownPart(message.content));
			}
			current.responseParts.push(...toolCallResponsePart(message.toolRequest, resultsByToolCallId.get(message.toolRequest.id), taskCompletionsByToolCallId.get(message.toolRequest.id), repoRoot));
		} else if (message.content.trim()) {
			current.responseParts.push(toMarkdownPart(message.content));
		}
	}
	flush();
	return requests;
}

/**
 * Builds the {@link ISerializableChatData} blob {@link IChatService.loadSessionFromData}
 * needs to restore an existing HitchQuill session's transcript into a real chat
 * model without re-running any of it. `sessionId` is the daemon session id
 * itself, so the model's resource (`LocalChatSessionUri.forSession`) is
 * stable/deterministic across refreshes rather than freshly minted every time.
 */
function toSerializableChatData(daemonSessionId: string, history: readonly IHitchQuillSessionMessage[], repoRoot: string): ISerializableChatData {
	return {
		version: 3,
		sessionId: daemonSessionId,
		creationDate: Date.now(),
		initialLocation: ChatAgentLocation.Chat,
		requests: toSerializableChatRequests(history, repoRoot),
		responderUsername: localize('hitchquillSessionsProvider', "HitchQuill"),
		customTitle: undefined,
	};
}

/**
 * One daemon-backed HitchQuill session. Deliberately single-chat (no
 * primary/child hierarchy like `LocalChatSessionsProvider` — see the
 * provider doc for why that's an acceptable MVP simplification): `mainChat`
 * is a fixed synthetic wrapper around the session's own observables.
 */
class HitchQuillSession extends Disposable {

	readonly resource: URI;
	readonly sessionId: string;
	readonly sessionType = HitchQuillSessionType.id;
	readonly icon: ThemeIcon = HitchQuillSessionType.icon;
	readonly createdAt: Date;

	private readonly _title = observableValue<string>(this, '');
	readonly title: IObservable<string> = this._title;
	private readonly _updatedAt = observableValue<Date>(this, new Date());
	readonly updatedAt: IObservable<Date> = this._updatedAt;
	private readonly _status = observableValue<SessionStatus>(this, SessionStatus.Untitled);
	readonly status: IObservable<SessionStatus> = this._status;
	private readonly _isArchived = observableValue<boolean>(this, false);
	readonly isArchived: IObservable<boolean> = this._isArchived;
	private readonly _isRead = observableValue<boolean>(this, true);
	readonly isRead: IObservable<boolean> = this._isRead;
	private readonly _workspace = observableValue<ISessionWorkspace | undefined>(this, undefined);
	readonly workspace: IObservable<ISessionWorkspace | undefined> = this._workspace;

	readonly checkpoints: IObservable<IChatCheckpoints | undefined> = constObservable(undefined);
	readonly changes = constObservable<readonly []>([]);
	/**
	 * Permanently `undefined` -- a HitchQuill session has no separate
	 * multi-chat concept to hang a per-chat model id off of (see
	 * `HitchQuillSessionsProvider#getChatResource`'s doc). The real
	 * currently-selected model lives on the actual `ChatWidget`'s
	 * `ChatInputPart` instead (`selectedLanguageModel`), reached via that
	 * getter, not through this field.
	 */
	readonly modelId: IObservable<string | undefined> = constObservable(undefined);
	/**
	 * Defaults to "Agent", matching the daemon's own default (see
	 * `chat.ts`'s `isChatMode` fallback in the regular window) -- a session
	 * this provider hasn't been told a mode for yet still behaves exactly
	 * as it always has (Agent mode), so this is additive, not a behavior
	 * change for existing sessions.
	 */
	private readonly _mode = observableValue<{ readonly id: string; readonly kind: string }>(this, HITCHQUILL_DEFAULT_MODE);
	readonly mode: IObservable<{ readonly id: string; readonly kind: string } | undefined> = this._mode;

	setMode(modeId: string): void {
		this._mode.set({ id: modeId, kind: modeId.toLowerCase() }, undefined);
	}

	/**
	 * Reasoning effort ("none"/"low"/"medium"/"high") isn't part of
	 * `ISession`'s own contract the way `mode`/`modelId` are -- only
	 * `hitchquillEffortPicker.ts` reads this, directly, via
	 * `HitchQuillSessionsProvider#getEffort`/`#setEffort` below, so there's no
	 * need to route it through a generic observable other providers would
	 * have to know about. Safe to always forward whatever's selected
	 * regardless of whether the current model actually uses it: the daemon
	 * already gates this server-side (`modelSupportsReasoningEffort` in
	 * `apps/agent-daemon/src/provider.ts`) and silently ignores it otherwise.
	 */
	private _effort: string | undefined;
	getEffort(): string | undefined {
		return this._effort;
	}
	setEffort(effort: string): void {
		this._effort = effort;
	}

	/** Same shape as {@link _effort} above, for the permission mode (auto/acceptEdits/bypass) picker. */
	private _permissionMode: string | undefined;
	getPermissionMode(): string | undefined {
		return this._permissionMode;
	}
	setPermissionMode(mode: string): void {
		this._permissionMode = mode;
	}

	readonly multitaskEnabled = observableValue<boolean>(this, false);
	getMultitaskEnabled(): boolean {
		return this.multitaskEnabled.get();
	}
	setMultitaskEnabled(enabled: boolean): void {
		this.multitaskEnabled.set(enabled, undefined);
	}

	readonly loading: IObservable<boolean> = constObservable(false);
	readonly description = constObservable(undefined);
	private readonly _lastTurnEnd = observableValue<Date | undefined>(this, undefined);
	readonly lastTurnEnd: IObservable<Date | undefined> = this._lastTurnEnd;
	/** The daemon's own per-turn token counts for the most recently completed turn, if it reported any (see `IHitchQuillSessionUpdateEvent`'s doc -- a cached/instant response may not). */
	private readonly _lastTurnUsage = observableValue<{ readonly inputTokens: number; readonly outputTokens: number } | undefined>(this, undefined);
	readonly lastTurnUsage: IObservable<{ readonly inputTokens: number; readonly outputTokens: number } | undefined> = this._lastTurnUsage;

	readonly mainChat: IObservable<IChat>;
	readonly chats: IObservable<readonly IChat[]>;

	/**
	 * The session's real backing chat model. `ISession.resource` (the
	 * `hitchquill-session:` URI above) stays the stable identity this provider's
	 * own bookkeeping and the extension-host bridge key off of; `IChat.resource`
	 * (what `ChatView.setChat` actually calls `IChatService.acquireOrLoadSession`
	 * with — see `chatView.ts`) is this model's own resource instead, exactly
	 * like `LocalChatSessionsProvider` does for its sessions. The two are
	 * independent fields on purpose (confirmed via `ISession`/`IChat`'s own
	 * doc comments and `getChatCapabilities`, which compares chats only by
	 * `IChat.resource`) — this is what lets a HitchQuill session keep a stable
	 * `hitchquill-session:` identity while still being renderable as a normal chat.
	 */
	private readonly _modelRef: IReference<IChatModel>;

	get chatResource(): URI { return this._modelRef.object.sessionResource; }

	/**
	 * `requestId`s already reflected in `_modelRef`'s live model, whether
	 * from the initial `loadSessionFromData` seed or a later
	 * {@link reconcileHistory} append. Lets `reconcileHistory` tell a
	 * wholly new turn (never seen before -- append it) apart from one
	 * that's already there (skip it, other than the one exception below).
	 */
	private readonly _knownRequestIds = new Set<string>();

	/** The most recently reconciled/loaded requestId, if any -- see `reconcileHistory`'s doc for why it's special-cased. */
	private _lastKnownRequestId: string | undefined;

	constructor(
		readonly repoRoot: string,
		daemonSessionId: string,
		workspace: ISessionWorkspace | undefined,
		/** Existing daemon history to restore into the model, or `undefined` for a brand-new session with nothing to restore. */
		history: readonly IHitchQuillSessionMessage[] | undefined,
		@IChatService chatService: IChatService,
		@ICommandService commandService: ICommandService,
	) {
		super();
		this.sessionId = toSessionId(HITCHQUILL_PROVIDER_ID, makeResource(repoRoot, daemonSessionId));
		this.resource = makeResource(repoRoot, daemonSessionId);
		this.createdAt = new Date();
		if (workspace) {
			this._workspace.set(workspace, undefined);
		}

		// See `HITCHQUILL_SESSIONS_PROVIDER.md`'s "Known gap — transcript
		// rendering": a HitchQuill session needs a *real* `IChatModel` behind it
		// for the Agents window's chat view to render anything at all.
		// History (if any) is restored up front via `loadSessionFromData` —
		// the same mechanism `branchChatSessionAction.ts` uses to seed a new
		// model from serialized turns — rather than re-running the
		// conversation. A brand-new session with nothing to restore instead
		// gets a fresh model via `startNewLocalSession`, exactly like
		// `LocalChatSessionsProvider`'s own "new session" path.
		this._modelRef = this._register(
			history && history.length > 0
				? chatService.loadSessionFromData(toSerializableChatData(daemonSessionId, history, repoRoot), 'HitchQuillSession')
				: chatService.startNewLocalSession(ChatAgentLocation.Chat, { debugOwner: 'HitchQuillSession#createNewSession' }),
		);
		if (workspace?.folders[0]) {
			this._modelRef.object.setWorkingDirectory(workspace.folders[0].root);
		}
		for (const request of this._modelRef.object.getRequests()) {
			this._knownRequestIds.add(request.id);
			this._lastKnownRequestId = request.id;
		}

		// Tell the extension host which repo/daemon session this model's
		// resource belongs to, so `nativeChat.ts`'s participant handler can
		// route a request sent to it to the right daemon (see
		// `HitchQuillSessionsBridgeExtensionCommand.RegisterChatResource`).
		void commandService.executeCommand(
			HitchQuillSessionsBridgeExtensionCommand.RegisterChatResource,
			repoRoot, daemonSessionId, this._modelRef.object.sessionResource.toString(),
		);
		void commandService.executeCommand<boolean>(HitchQuillSessionsBridgeExtensionCommand.GetMultitask, repoRoot, daemonSessionId)
			.then(enabled => this.setMultitaskEnabled(enabled === true));

		this._trackModel(this._modelRef.object);

		this.mainChat = observableValue<IChat>(this, this._buildChat());
		this.chats = this.mainChat.map(chat => [chat]);
	}

	get daemonSessionId(): string {
		return parseResource(this.resource)!.sessionId;
	}

	/**
	 * Reflects daemon history that changed *after* this model was first
	 * seeded, into the already-live model -- e.g. a completely different
	 * window's daemon process appended new messages to this same session
	 * (see `ensureSessionsFileWatcherAttached` in `hitchquillSessionsBridge.ts`,
	 * which is what notices the change and gets this called via
	 * `HitchQuillSessionsProvider#_refreshRepo`). `loadSessionFromData` can't be
	 * re-called for this -- it's a one-time seed; an already-live model of
	 * the same resource just gets handed back unchanged (see
	 * `ChatModelStore.createReferencedObject`) -- so this appends the
	 * missing turns directly via `ChatModel#appendSerializedRequests`.
	 *
	 * The daemon persists whole, already-complete messages (see
	 * `SessionStore#addMessage`/`mutate`), not per-token streaming deltas,
	 * so what a *passive* window (one that isn't the one actually running
	 * the request) can realistically show is turns popping in as they
	 * complete on the daemon side, not smooth character-by-character
	 * streaming -- there's no live event channel between two windows'
	 * separate daemon subprocesses for that (see this class's own
	 * `_trackModel` doc on `PushUpdate` being same-window-only).
	 *
	 * One exception: the *most recently* known turn may still be growing
	 * (more messages folded into it, since the daemon keeps appending to
	 * one turn until the next user message starts a new one) even after
	 * this session has already reconciled it once -- so that one turn is
	 * always replaced wholesale with its latest version, rather than only
	 * ever appending wholly new ones.
	 */
	reconcileHistory(freshHistory: readonly IHitchQuillSessionMessage[]): void {
		const freshRequests = toSerializableChatRequests(freshHistory, this.repoRoot);
		const model = this._modelRef.object as unknown as ChatModel;
		// While *this* window has a live request in flight for the last known
		// turn, `IChatService.sendRequest`'s own streaming path is already
		// the source of truth for it -- remove+re-append here would discard
		// and rebuild every response part with a brand-new object identity,
		// which is exactly what core's tool-invocation cards key their
		// expand/collapse state on (a WeakMap keyed by the part instance,
		// see e.g. chatSimpleToolProgressPart.ts). A poll landing mid-run
		// (this method's other caller is the 2500ms interval in the
		// constructor, not just a genuine "something changed elsewhere"
		// signal) was collapsing whatever tool card the user had open right
		// back closed, over and over, for the entire run. Only a *passive*
		// window (no live request of its own) actually needs this replace,
		// to pick up messages a different window's daemon folded into the
		// still-growing turn -- see this method's own doc.
		if (this._lastKnownRequestId && !model.requestInProgress.get()) {
			const freshLast = freshRequests.find(r => r.requestId === this._lastKnownRequestId);
			if (freshLast) {
				model.removeRequest(this._lastKnownRequestId);
				this._knownRequestIds.delete(this._lastKnownRequestId);
				model.appendSerializedRequests([freshLast]);
				this._knownRequestIds.add(freshLast.requestId);
			}
		}
		const newRequests = freshRequests.filter(r => !this._knownRequestIds.has(r.requestId));
		if (newRequests.length) {
			model.appendSerializedRequests(newRequests);
			for (const request of newRequests) this._knownRequestIds.add(request.requestId);
			this._lastKnownRequestId = newRequests.at(-1)!.requestId;
		}
	}

	private _wasRequestInProgress = false;

	/**
	 * Mirrors the session's status/last-turn-end off the real chat model's
	 * own `requestInProgress`, the same pattern `LocalSession.trackModel`
	 * uses — once a request is dispatched through `IChatService.sendRequest`
	 * (see `HitchQuillSessionsProvider#sendRequest`), the model's observable
	 * state already reflects what's happening, so there is no need to thread
	 * daemon `PushUpdate` events through to drive it.
	 */
	private _trackModel(model: IChatModel): void {
		this._register(autorun(reader => {
			const inProgress = model.requestInProgress.read(reader);
			this._status.set(inProgress ? SessionStatus.InProgress : SessionStatus.Completed, undefined);
			if (this._wasRequestInProgress && !inProgress) {
				this._lastTurnEnd.set(new Date(), undefined);
				this._updatedAt.set(new Date(), undefined);
			}
			this._wasRequestInProgress = inProgress;
		}));
	}

	private _buildChat(): IChat {
		return {
			resource: this.chatResource,
			createdAt: this.createdAt,
			title: this.title,
			updatedAt: this.updatedAt,
			status: this.status,
			changes: this.changes,
			checkpoints: this.checkpoints,
			modelId: this.modelId,
			mode: this.mode,
			isArchived: this.isArchived,
			isRead: this.isRead,
			interactivity: constObservable(ChatInteractivity.Full),
			description: this.description,
			lastTurnEnd: this.lastTurnEnd,
		};
	}

	setTitle(title: string): void { this._title.set(title, undefined); }
	setUpdatedAt(date: Date): void { this._updatedAt.set(date, undefined); }
	setStatus(status: SessionStatus): void { this._status.set(status, undefined); }
	setArchived(archived: boolean): void { this._isArchived.set(archived, undefined); }
	setRead(isRead: boolean): void { this._isRead.set(isRead, undefined); }
	setWorkspace(workspace: ISessionWorkspace): void { this._workspace.set(workspace, undefined); }

	/**
	 * Applies a daemon streaming event to this session's *metadata*
	 * (status/updatedAt/lastTurnEnd) only. This is now a secondary/redundant
	 * signal for a session whose real chat model is being driven through
	 * `HitchQuillSessionsProvider#sendRequest` (see `_trackModel` above, which
	 * derives the same metadata straight from the model's own
	 * `requestInProgress`) — it still matters for a `PushUpdate` arriving for
	 * a daemon run this window didn't itself start (e.g. another window
	 * driving the same session), where there is no local model turn to track.
	 * Per-token assistant text is intentionally not accumulated here; the real
	 * transcript now lives in the chat model itself (see the class doc).
	 */
	applyUpdate(event: IHitchQuillSessionUpdateEvent): void {
		if (event.type === 'started' || event.type === 'text') {
			this.setStatus(SessionStatus.InProgress);
		} else if (event.type === 'done' || event.type === 'error') {
			this._lastTurnEnd.set(new Date(), undefined);
			// A user-initiated Stop also arrives as `error` (the daemon's
			// own abort reason for the run) -- `cancelled` distinguishes it
			// from a genuine failure. Showing a Stop as SessionStatus.Error
			// (the sidebar's red "Failed") made a deliberate cancellation
			// read as something having gone wrong; there's no dedicated
			// "cancelled" status on this shared enum, so Completed is the
			// closer of the two, matching the neutral treatment cancelling
			// a request gets everywhere else in this UI.
			this.setStatus(
				event.type === 'error' && !event.cancelled ? SessionStatus.Error : SessionStatus.Completed,
			);
			this.setUpdatedAt(new Date());
			if (event.type === 'done') {
				this._lastTurnUsage.set(event.usage, undefined);
			}
		}
	}

	toISession(): ISession {
		const capabilities: ISessionCapabilities = {
			supportsMultipleChats: false,
			supportsFork: false,
			supportsRename: true,
			supportsDelete: true,
		};
		return {
			sessionId: this.sessionId,
			resource: this.resource,
			providerId: HITCHQUILL_PROVIDER_ID,
			sessionType: this.sessionType,
			icon: this.icon,
			createdAt: this.createdAt,
			workspace: this.workspace,
			title: this.title,
			updatedAt: this.updatedAt,
			status: this.status,
			changes: this.changes,
			changesets: constObservable(undefined),
			modelId: this.modelId,
			mode: this.mode,
			loading: this.loading,
			isArchived: this.isArchived,
			isRead: this.isRead,
			description: this.description,
			lastTurnEnd: this.lastTurnEnd,
			chats: this.chats,
			mainChat: this.mainChat,
			capabilities: constObservable(capabilities),
		};
	}
}

/**
 * Sessions provider backed by HitchQuill's own per-repo daemon, reached through
 * the HitchQuill Code extension host via the command bridge in
 * `../common/hitchquillSessionsBridge.ts` (there is no in-core service that
 * talks to the daemon — see that file's header for why commands were chosen
 * over an `IExtHostContext`/`MainThread*` proxy).
 *
 * Modeled on `LocalChatSessionsProvider` for provider shape and lifecycle,
 * but intentionally much simpler:
 *  - single chat per session (no primary/child hierarchy, no `changesets`)
 *  - no local persistence — the daemon's own `.hitchquill/sessions.json` is the
 *    source of truth; this provider only caches what it has last fetched
 *  - no model picker parity — HitchQuill's model configuration lives in the
 *    extension's own settings (`modelConfiguration.ts`), not core's
 *    `ILanguageModelsService` registry, so `getModelsSnapshot` reports no
 *    models for now (follow-up: surface the extension's configured model
 *    through the bridge instead of stubbing this out)
 */
export class HitchQuillSessionsProvider extends Disposable implements ISessionsProvider {

	readonly id = HITCHQUILL_PROVIDER_ID;
	readonly label = localize('hitchquillSessionsProvider', "HitchQuill");
	readonly icon = Codicon.rocket;
	readonly order = -1; // surfaced before the built-in local/agent-host providers
	readonly browseActions: readonly [] = [];
	readonly supportsLocalWorkspaces = true;

	readonly sessionTypes: readonly ISessionType[] = [HitchQuillSessionType];
	readonly onDidChangeSessionTypes: Event<void> = Event.None;

	private readonly _onDidChangeSessions = this._register(new Emitter<ISessionChangeEvent>());
	readonly onDidChangeSessions: Event<ISessionChangeEvent> = this._onDidChangeSessions.event;

	/** Keyed by resource URI string. */
	private readonly _sessionCache = new Map<string, HitchQuillSession>();
	private readonly _newSessions = this._register(new DisposableMap<string, HitchQuillSession>());
	/** Suppresses accidental composer double-submit while preserving intentional later repeats. */
	private readonly _recentDispatches = new Map<string, number>();
	private _refreshAllInFlight: Promise<void> | undefined;
	private readonly _repoRefreshesInFlight = new Map<string, Promise<void>>();
	private readonly _pendingHistoryLoads: Array<{ repoRoot: string; sessionId: string; key: string; session: HitchQuillSession }> = [];
	private readonly _pendingHistoryKeys = new Set<string>();
	private readonly _loadedHistoryKeys = new Set<string>();
	private _historyLoadRunning = false;

	/**
	 * Every repo root this provider has ever seen a session for, in this
	 * window. Used by `hitchquillCanvasesAction.ts` to know which repos to ask
	 * for canvases -- there's no separate repo registry, so this is derived
	 * from the same session cache `_findSession`/`_refreshRepo` already
	 * maintain rather than adding a new one.
	 */
	knownRepoRoots(): string[] {
		const roots = new Set<string>();
		for (const session of this._sessionCache.values()) {
			roots.add(session.repoRoot);
		}
		return [...roots];
	}

	/** Last-fetched {@link IHitchQuillModelListResult}, per repo root -- see the "Models" section below. */
	private readonly _modelsByRepoRoot = new Map<string, IHitchQuillModelListResult>();
	private readonly _modelsFetchInFlight = new Set<string>();
	/** Repo roots a "sign in expired" prompt has already been shown for this session, so a retried/still-failing fetch doesn't pop a new one every time. */
	private readonly _databricksSignInPrompted = new Set<string>();
	private readonly _onDidChangeModels = this._register(new Emitter<void>());

	/** Keyed by daemon session id. Refetched (see `_onPushUpdate`) whenever a turn completes -- see `hitchquillContextUsageIndicator.ts`. */
	private readonly _contextUsageBySessionId = new Map<string, { readonly percent: number; readonly willCompact: boolean }>();
	private readonly _onDidChangeContextUsage = this._register(new Emitter<string>());
	/** Fires the daemon session id whose usage changed. */
	readonly onDidChangeContextUsage: Event<string> = this._onDidChangeContextUsage.event;

	getContextUsage(sessionId: string): { readonly percent: number; readonly willCompact: boolean } | undefined {
		return this._contextUsageBySessionId.get(this._findSession(sessionId)?.daemonSessionId ?? sessionId);
	}

	/** Snapshot of `HitchQuillSession#lastTurnUsage` -- see that field's doc. Not an `IObservable` itself since nothing outside this provider needs to react to it independently of {@link onDidChangeContextUsage}, which already fires on the same "done" event. */
	getLastTurnUsage(sessionId: string): { readonly inputTokens: number; readonly outputTokens: number } | undefined {
		return this._findSession(sessionId)?.lastTurnUsage.get();
	}

	/** Public entry point for `hitchquillContextUsageIndicator.ts` to request a fresh reading (e.g. when it's first shown for a session, before any turn has completed to trigger the automatic refresh in `_onPushUpdate`). */
	requestContextUsageRefresh(sessionId: string): void {
		const session = this._findSession(sessionId);
		if (session) {
			this._refreshContextUsage(session.repoRoot, session.daemonSessionId);
		}
	}

	private _refreshContextUsage(repoRoot: string, daemonSessionId: string): void {
		this.commandService.executeCommand<{ percent: number; willCompact: boolean } | undefined>(
			HitchQuillSessionsBridgeExtensionCommand.GetContextUsage, repoRoot, daemonSessionId,
		).then(usage => {
			if (!usage) {
				return;
			}
			this._contextUsageBySessionId.set(daemonSessionId, usage);
			this._onDidChangeContextUsage.fire(this._findSession(daemonSessionId)?.sessionId ?? daemonSessionId);
		}, e => this.logService.warn(`[HitchQuillSessionsProvider] getContextUsage failed for ${daemonSessionId}`, e));
	}

	constructor(
		@ICommandService private readonly commandService: ICommandService,
		@ILabelService private readonly labelService: ILabelService,
		@ILogService private readonly logService: ILogService,
		@IInstantiationService private readonly instantiationService: IInstantiationService,
		@IChatService private readonly chatService: IChatService,
		@INotificationService private readonly notificationService: INotificationService,
	) {
		super();

		this._register(CommandsRegistry.registerCommand(HitchQuillSessionsBridgeCoreCommand.NotifySessionsChanged, (_accessor, repoRoot: unknown) => {
			if (typeof repoRoot === 'string') {
				void this._refreshRepo(repoRoot);
			}
		}));
		this._register(CommandsRegistry.registerCommand(HitchQuillSessionsBridgeCoreCommand.PushUpdate, (_accessor, repoRoot: unknown, daemonSessionId: unknown, event: unknown) => {
			if (typeof repoRoot === 'string' && typeof daemonSessionId === 'string') {
				this._onPushUpdate(repoRoot, daemonSessionId, event as IHitchQuillSessionUpdateEvent);
			}
		}));

		// `PushUpdate`/`NotifySessionsChanged` only ever fire for *this*
		// window's own daemon process -- each window's extension host spawns
		// its own daemon subprocess (`DaemonClientPool`, one per repo root,
		// per window), with no shared process or IPC surface between them.
		// A session opened in a *different* window (or a different Agents
		// window) on the same repo makes no such push into this instance, so
		// this window would otherwise only notice its new messages/usage the
		// next time something local happened to trigger `_refreshRepo` (e.g.
		// its own next `NotifySessionsChanged`, or never). Polling every
		// known repo root on a short interval closes that gap: `_refreshRepo`
		// is already self-limiting (it only refetches a session's history/
		// usage when `updatedAt` actually moved), so this stays cheap even
		// though it runs unconditionally rather than only while a session is
		// focused.
		const pollTimer = this._register(new IntervalTimer());
		let discoveryTick = 0;
		pollTimer.cancelAndSet(() => {
			// Core can be constructed before the extension-host bridge commands
			// exist. Retry discovery so that startup ordering cannot permanently
			// leave the Agents window with an empty or incomplete repo list.
			if (discoveryTick++ % 4 === 0) {
				void this._refreshAll();
			} else {
				for (const repoRoot of this.knownRepoRoots()) {
					void this._refreshRepo(repoRoot);
				}
			}
			// Context usage otherwise only refreshes on widget mount and on
			// the "done" event at the end of a turn (see `_onPushUpdate`) --
			// nothing recomputed it *during* a run, so the indicator sat
			// frozen at its pre-turn value for the whole turn, unlike the
			// regular window's live per-chunk `context_usage` stream (which
			// this bridge has no equivalent of). Piggyback on this same
			// interval to keep it live while a turn is actually running.
			for (const session of this._sessionCache.values()) {
				if (session.status.get() === SessionStatus.InProgress) {
					this._refreshContextUsage(session.repoRoot, session.daemonSessionId);
				}
			}
		}, 2500);

		void this._refreshAll();
	}

	// -- Discovery / listing --

	private _refreshAll(): Promise<void> {
		if (!this._refreshAllInFlight) {
			this._refreshAllInFlight = this._doRefreshAll().finally(() => {
				this._refreshAllInFlight = undefined;
			});
		}
		return this._refreshAllInFlight;
	}

	private async _doRefreshAll(): Promise<void> {
		try {
			const repos = await this.commandService.executeCommand<{ repoRoot: string }[]>(HitchQuillSessionsBridgeExtensionCommand.DiscoverRepos);
			for (const repo of repos ?? []) {
				await this._refreshRepo(repo.repoRoot);
			}
		} catch (e) {
			this.logService.warn('[HitchQuillSessionsProvider] Failed to discover repos', e);
		}
	}

	private _refreshRepo(repoRoot: string): Promise<void> {
		const inFlight = this._repoRefreshesInFlight.get(repoRoot);
		if (inFlight) {
			return inFlight;
		}
		const refresh = this._doRefreshRepo(repoRoot).finally(() => {
			this._repoRefreshesInFlight.delete(repoRoot);
		});
		this._repoRefreshesInFlight.set(repoRoot, refresh);
		return refresh;
	}

	private async _doRefreshRepo(repoRoot: string): Promise<void> {
		let summaries: IHitchQuillSessionSummary[] | undefined;
		try {
			summaries = await this.commandService.executeCommand<IHitchQuillSessionSummary[]>(HitchQuillSessionsBridgeExtensionCommand.List, repoRoot);
		} catch (e) {
			this.logService.warn(`[HitchQuillSessionsProvider] Failed to list sessions for ${repoRoot}`, e);
			return;
		}
		if (!summaries) {
			return;
		}

		const workspace = this._resolveRepoWorkspace(repoRoot);
		const added: ISession[] = [];
		const changed: ISession[] = [];
		const seen = new Set<string>();

		for (const summary of summaries) {
			const resource = makeResource(repoRoot, summary.id);
			const key = resource.toString();
			seen.add(key);
			let session = this._sessionCache.get(key);
			if (!session) {
				// Publish the lightweight session immediately. Loading every full
				// transcript here blocked the entire Agents list behind a long
				// sequence of multi-megabyte daemon responses; closing the window
				// often revealed the list for just a moment as those calls settled.
				session = this.instantiationService.createInstance(HitchQuillSession, repoRoot, summary.id, workspace, undefined);
				this._sessionCache.set(key, session);
				added.push(session.toISession());
				this._queueHistoryLoad(repoRoot, summary.id, key, session);
			} else {
				changed.push(session.toISession());
				// Only re-fetch and reconcile this session's *messages* when
				// its `updatedAt` actually moved -- otherwise every window's
				// `.hitchquill/sessions.json` watcher firing for *any* session's
				// change would re-fetch full history for *every* other
				// cached session too, every time, for nothing.
				if (new Date(summary.updatedAt).getTime() > session.updatedAt.get().getTime()) {
					this._loadedHistoryKeys.delete(key);
					this._queueHistoryLoad(repoRoot, summary.id, key, session);
					// The session moved since we last saw it -- likely a turn
					// completed (possibly from a different window's daemon
					// process, which this window has no other way to learn
					// about; there's no shared daemon process to push updates
					// through -- see `_pollTimer`'s doc). Refresh its
					// context-usage reading too, so a secondary window's
					// indicator doesn't stay stuck at a stale percentage.
					this._refreshContextUsage(repoRoot, summary.id);
				}
				if (!this._loadedHistoryKeys.has(key)) {
					this._queueHistoryLoad(repoRoot, summary.id, key, session);
				}
			}
			session.setTitle(summary.title.trim() || localize('hitchquillSession.untitled', "New Session"));
			session.setUpdatedAt(new Date(summary.updatedAt));
			if (summary.isRunning) {
				session.setStatus(SessionStatus.InProgress);
			} else if (session.status.get() !== SessionStatus.Error) {
				session.setStatus(SessionStatus.Completed);
			}
		}

		// Drop cached sessions for this repo that no longer exist on disk.
		const removed: ISession[] = [];
		for (const [key, session] of this._sessionCache) {
			if (session.repoRoot === repoRoot && !seen.has(key)) {
				removed.push(session.toISession());
				this._sessionCache.delete(key);
				this._pendingHistoryKeys.delete(key);
				this._loadedHistoryKeys.delete(key);
				session.dispose();
			}
		}

		if (added.length || changed.length || removed.length) {
			this._onDidChangeSessions.fire({ added, removed, changed });
		}
		this._loadPendingHistories();

		void this._applyCurrentBranch(repoRoot, workspace);
	}

	private _queueHistoryLoad(repoRoot: string, sessionId: string, key: string, session: HitchQuillSession): void {
		if (this._pendingHistoryKeys.has(key)) {
			return;
		}
		this._pendingHistoryKeys.add(key);
		this._pendingHistoryLoads.push({ repoRoot, sessionId, key, session });
	}

	private _loadPendingHistories(): void {
		if (this._historyLoadRunning) {
			return;
		}
		this._historyLoadRunning = true;
		void (async () => {
			try {
				while (this._pendingHistoryLoads.length) {
					const pending = this._pendingHistoryLoads.shift()!;
					try {
						const history = await this.commandService.executeCommand<IHitchQuillSessionMessage[]>(HitchQuillSessionsBridgeExtensionCommand.GetHistory, pending.repoRoot, pending.sessionId);
						if (history && this._sessionCache.get(pending.key) === pending.session) {
							pending.session.reconcileHistory(history);
							this._loadedHistoryKeys.add(pending.key);
						}
					} catch (e) {
						this.logService.warn(`[HitchQuillSessionsProvider] Failed to fetch history for ${pending.repoRoot}/${pending.sessionId}`, e);
					} finally {
						this._pendingHistoryKeys.delete(pending.key);
					}
				}
			} finally {
				this._historyLoadRunning = false;
				if (this._pendingHistoryLoads.length) {
					this._loadPendingHistories();
				}
			}
		})();
	}

	private _resolveRepoWorkspace(repoRoot: string): ISessionWorkspace | undefined {
		return this.resolveWorkspace(URI.file(repoRoot));
	}

	/**
	 * MVP branch reflection (see class doc / HITCHQUILL_SESSIONS_PROVIDER.md):
	 * shows the repo's *current* checked-out branch on every session's
	 * workspace summary. There is no worktree creation or base-branch
	 * picker yet — that's the parity target for
	 * `baseAgentHostSessionsProvider`'s `SessionConfigKey.Branch` UX,
	 * called out as explicit follow-up.
	 */
	private async _applyCurrentBranch(repoRoot: string, workspace: ISessionWorkspace | undefined): Promise<void> {
		if (!workspace) {
			return;
		}
		let branchName: string | undefined;
		try {
			branchName = await this.commandService.executeCommand<string>(HitchQuillSessionsBridgeExtensionCommand.GetCurrentBranch, repoRoot);
		} catch {
			return;
		}
		if (!branchName) {
			return;
		}
		const folder = workspace.folders[0];
		const withBranch: ISessionWorkspace = {
			...workspace,
			folders: [{
				...folder,
				gitRepository: {
					uri: folder.root,
					workTreeUri: undefined,
					baseBranchName: undefined,
					branchName,
					gitHubInfo: constObservable(undefined),
				},
			}],
		};
		let changed = false;
		const changedSessions: ISession[] = [];
		for (const session of this._sessionCache.values()) {
			if (session.repoRoot === repoRoot) {
				session.setWorkspace(withBranch);
				changedSessions.push(session.toISession());
				changed = true;
			}
		}
		if (changed) {
			this._onDidChangeSessions.fire({ added: [], removed: [], changed: changedSessions });
		}
	}

	private _onPushUpdate(repoRoot: string, daemonSessionId: string, event: IHitchQuillSessionUpdateEvent): void {
		const resource = makeResource(repoRoot, daemonSessionId);
		const session = this._sessionCache.get(resource.toString()) ?? this._findNewSessionByResource(resource);
		if (!session) {
			return;
		}
		session.applyUpdate(event);
		this._onDidChangeSessions.fire({ added: [], removed: [], changed: [session.toISession()] });
		if (event.type === 'done') {
			this._refreshContextUsage(repoRoot, daemonSessionId);
		}
	}

	private _findNewSessionByResource(resource: URI): HitchQuillSession | undefined {
		for (const session of this._newSessions.values()) {
			if (session.resource.toString() === resource.toString()) {
				return session;
			}
		}
		return undefined;
	}

	getSessions(): ISession[] {
		return Array.from(this._sessionCache.values()).map(s => s.toISession());
	}

	getSessionTypes(_workspaceUri: URI): ISessionType[] {
		return [HitchQuillSessionType];
	}

	// -- Workspace --

	resolveWorkspace(uri: URI): ISessionWorkspace | undefined {
		if (uri.scheme !== Schemas.file) {
			return undefined;
		}
		const folder: ISessionFolder = {
			root: uri,
			workingDirectory: uri,
			name: basename(uri),
			description: undefined,
			gitRepository: undefined,
		};
		return {
			uri,
			label: basename(uri),
			description: this.labelService.getUriLabel(dirname(uri), { relative: false }),
			group: SESSION_WORKSPACE_GROUP_LOCAL,
			icon: Codicon.repo,
			folders: [folder],
			requiresWorkspaceTrust: true,
			isVirtualWorkspace: false,
		};
	}

	// -- Session lifecycle --

	createNewSession(workspaceUri: URI, sessionTypeId: string): ISession {
		if (sessionTypeId !== HitchQuillSessionType.id) {
			throw new Error(`Unsupported session type '${sessionTypeId}' for HitchQuill provider`);
		}
		const workspace = this.resolveWorkspace(workspaceUri);
		if (!workspace) {
			throw new Error(`Cannot resolve workspace for URI: ${workspaceUri.toString()}`);
		}
		// A draft session has no daemon-side session id yet — synthesized
		// locally and replaced by the real id once `sendRequest` creates it
		// on the daemon (see `sendRequest` below).
		const draftId = `draft-${Date.now()}-${Math.random().toString(36).slice(2)}`;
		const session = this.instantiationService.createInstance(HitchQuillSession, workspaceUri.fsPath, draftId, workspace, undefined);
		this._newSessions.set(session.sessionId, session);
		return session.toISession();
	}

	createQuickChat(_sessionTypeId: string): ISession {
		throw new Error('HitchQuillSessionsProvider does not support quick chats');
	}

	deleteNewSession(sessionId: string): void {
		if (this._newSessions.has(sessionId)) {
			this._newSessions.deleteAndDispose(sessionId);
		}
	}

	// -- Models --
	//
	// Real model discovery, backed by the same `daemon.listModels()` RPC the
	// regular HitchQuill Code window's own picker uses (see
	// `HitchQuillSessionsBridgeExtensionCommand.ListModels`'s doc) rather than
	// core's `ILanguageModelsService` registry -- HitchQuill's model
	// configuration lives in the extension's own settings
	// (`modelConfiguration.ts`), not that registry. `getModelsSnapshot` must
	// return synchronously, but discovery is a daemon RPC, so results are
	// cached per repo root and refreshed in the background; `onDidChangeModels`
	// fires once a refresh lands so the core picker re-reads a fresh snapshot.

	readonly onDidChangeModels: Event<void> = this._onDidChangeModels.event;

	private _toLanguageModel(model: IHitchQuillModelListResult['models'][number]): ILanguageModelChatMetadataAndIdentifier {
		return {
			identifier: model.id,
			metadata: {
				extension: new ExtensionIdentifier('hitchquill-dev.hitchquill'),
				name: model.displayName ?? model.id,
				id: model.id,
				vendor: model.ownedBy ?? 'hitchquill',
				version: '1',
				family: model.ownedBy ?? 'hitchquill',
				// The daemon doesn't report context-window sizes today; these
				// are display-only placeholders, not enforced limits (the
				// daemon/provider enforces the real ones).
				maxInputTokens: 128_000,
				maxOutputTokens: 8_192,
				isDefaultForLocation: {},
				isUserSelectable: true,
				capabilities: { toolCalling: model.supportsTools, vision: model.supportsImageInput },
			},
		};
	}

	/** Kicks off (at most one at a time per repo) a background refresh of {@link _modelsByRepoRoot}, firing {@link onDidChangeModels} when it lands. */
	private _refreshModels(repoRoot: string): void {
		if (this._modelsFetchInFlight.has(repoRoot)) {
			return;
		}
		this._modelsFetchInFlight.add(repoRoot);
		(async () => {
			try {
				const result = await this.commandService.executeCommand<IHitchQuillModelListResult>(HitchQuillSessionsBridgeExtensionCommand.ListModels, repoRoot);
				this._modelsByRepoRoot.set(repoRoot, result ?? { models: [] });
				if (result?.error?.needsDatabricksSignIn && !this._databricksSignInPrompted.has(repoRoot)) {
					this._databricksSignInPrompted.add(repoRoot);
					this.notificationService.prompt(Severity.Warning, localize('hitchquillSessionsProvider.databricksSignInExpired', "Databricks sign-in expired -- HitchQuill can't list models for {0} until you sign in again.", this.labelService.getUriLabel(URI.file(repoRoot))), [{
						label: localize('hitchquillSessionsProvider.signIn', "Sign in"),
						run: () => {
							this._databricksSignInPrompted.delete(repoRoot);
							void this.commandService.executeCommand(HitchQuillSessionsBridgeExtensionCommand.SignInWithDatabricks).then(() => this._refreshModels(repoRoot));
						},
					}]);
				} else if (!result?.error) {
					this._databricksSignInPrompted.delete(repoRoot);
				}
			} catch (e) {
				this.logService.warn(`[HitchQuillSessionsProvider] Failed to list models for ${repoRoot}`, e);
			} finally {
				this._modelsFetchInFlight.delete(repoRoot);
				this._onDidChangeModels.fire();
			}
		})();
	}

	/**
	 * Whether `modelId` (the daemon's own model id, matching
	 * `ILanguageModelChatMetadata.id` for the `hitchquill`-vendor models
	 * `languageModelProvider.ts` registers) supports reasoning effort --
	 * used by `hitchquillEffortPicker.ts` to hide itself for a model that
	 * doesn't (e.g. Claude Opus), instead of showing a control that does
	 * nothing for that model. `undefined` while the list hasn't loaded yet
	 * (kicks off a fetch); callers should treat that the same as `false`
	 * and re-check once {@link onDidChangeModels} fires.
	 */
	getRepoRoot(sessionId: string): string | undefined {
		return this._findSession(sessionId)?.repoRoot;
	}

	getDaemonSessionId(sessionId: string): string | undefined {
		return this._findSession(sessionId)?.daemonSessionId;
	}

	/**
	 * The real `IChatModel` resource backing this session (`HitchQuillSession
	 * #chatResource`) -- distinct from {@link ISession.resource} (the
	 * `hitchquill-session:`-scheme session-identity URI `IActiveSession`
	 * exposes), which is *not* what `IChatWidgetService
	 * #getWidgetBySessionResource` matches against. `hitchquillEffortPicker.ts`
	 * needs the real one to find this session's actual `ChatWidget` (to
	 * read its currently-selected language model); `IChat#resource`/
	 * `#modelId` would be the generic way to get at this, but HitchQuill's
	 * sessions don't populate a real multi-chat model (`modelId` is a
	 * permanently-`undefined` stub -- see that field's doc), so this is
	 * exposed directly instead of through that abstraction.
	 */
	getChatResource(sessionId: string): URI | undefined {
		return this._findSession(sessionId)?.chatResource;
	}

	modelSupportsReasoningEffort(repoRoot: string, modelId: string): boolean | undefined {
		const cached = this._modelsByRepoRoot.get(repoRoot);
		if (!cached) {
			this._refreshModels(repoRoot);
			return undefined;
		}
		return cached.models.find(m => m.id === modelId)?.supportsReasoningEffort === true;
	}

	getModelReasoningEffortLevels(repoRoot: string, modelId: string): readonly string[] {
		return this._modelsByRepoRoot.get(repoRoot)?.models.find(m => m.id === modelId)?.reasoningEffortLevels ?? [];
	}

	getModelsSnapshot(sessionId: string, desiredModelId?: string): ISessionModelsSnapshot {
		const session = this._findSession(sessionId);
		if (!session) {
			return { models: [], desiredModelResolution: { kind: 'notRequested' }, modelTarget: undefined };
		}
		const cached = this._modelsByRepoRoot.get(session.repoRoot);
		if (!cached) {
			this._refreshModels(session.repoRoot);
			return { models: [], desiredModelResolution: { kind: 'notRequested' }, modelTarget: undefined };
		}
		const auto: ILanguageModelChatMetadataAndIdentifier = {
			identifier: HITCHQUILL_AUTO_MODEL_ID,
			metadata: {
				extension: new ExtensionIdentifier('hitchquill-dev.hitchquill'),
				name: localize('hitchquillSessionsProvider.autoModel', "Auto"),
				id: HITCHQUILL_AUTO_MODEL_ID,
				vendor: 'hitchquill',
				version: '1',
				family: 'hitchquill',
				maxInputTokens: 128_000,
				maxOutputTokens: 8_192,
				isDefaultForLocation: {},
				isUserSelectable: true,
			},
		};
		const models = [auto, ...cached.models.map(model => this._toLanguageModel(model))];
		const identifier = desiredModelId || cached.selectedModelId || HITCHQUILL_AUTO_MODEL_ID;
		const model = models.find(m => m.identifier === identifier);
		const desiredModelResolution: ModelIdentifierResolution = model
			? { kind: 'available', model }
			: { kind: 'unavailable', identifier };
		return { models, desiredModelResolution, modelTarget: undefined };
	}

	getModelPickerOptions(_sessionId: string): ISessionModelPickerOptions {
		return {
			useGroupedModelPicker: false,
			showFeatured: false,
			showUnavailableFeatured: false,
			showManageModelsAction: false,
			showAutoModel: true,
		};
	}

	/**
	 * Surfaces a Databricks-specific sign-in action when that's concretely why
	 * this session has no real models, so the core model picker shows that
	 * instead of its generic "Sign in to use Copilot" prompt (which has nothing
	 * to do with HitchQuill/Databricks and would be actively misleading here).
	 */
	getModelsSetupAction(sessionId: string): ISessionModelsSetupAction | undefined {
		const session = this._findSession(sessionId);
		if (!session) {
			return undefined;
		}
		const cached = this._modelsByRepoRoot.get(session.repoRoot);
		if (!cached?.error?.needsDatabricksSignIn) {
			return undefined;
		}
		const repoRoot = session.repoRoot;
		return {
			label: localize('hitchquillSessionsProvider.modelPickerSignIn', "Sign in with Databricks..."),
			tooltip: localize('hitchquillSessionsProvider.modelPickerSignInTooltip', "Sign in to Databricks to choose a model."),
			run: () => {
				void this.commandService.executeCommand(HitchQuillSessionsBridgeExtensionCommand.SignInWithDatabricks).then(() => this._refreshModels(repoRoot));
			},
		};
	}

	setModel(sessionId: string, modelId: string): void {
		const session = this._findSession(sessionId);
		if (!session) {
			return;
		}
		const cached = this._modelsByRepoRoot.get(session.repoRoot);
		if (cached) {
			this._modelsByRepoRoot.set(session.repoRoot, { ...cached, selectedModelId: modelId });
			this._onDidChangeModels.fire();
		}
		// `HITCHQUILL_AUTO_MODEL_ID` and the extension's own `AUTO_MODEL_ID`
		// (`modelConfiguration.ts`) are the same literal ('auto') by
		// convention (see this file's doc comment on `HITCHQUILL_AUTO_MODEL_ID`),
		// so the identifier can be forwarded as-is.
		this.commandService.executeCommand(HitchQuillSessionsBridgeExtensionCommand.SetModel, modelId)
			.catch(e => this.logService.warn(`[HitchQuillSessionsProvider] setModel failed for ${sessionId}`, e));
	}

	setMode(sessionId: string, modeId: string): void {
		const session = this._findSession(sessionId);
		if (!session) {
			return;
		}
		session.setMode(modeId);
		// Unlike the model setting (one global value shared across every
		// session, per `SetModel`'s own doc above), mode is per-session --
		// `nativeChat.ts` needs to know which mode this specific daemon
		// session is in when it later builds the prompt request, so this
		// is keyed by `daemonSessionId`, not written to a single setting.
		this.commandService.executeCommand(HitchQuillSessionsBridgeExtensionCommand.SetMode, session.repoRoot, session.daemonSessionId, modeId)
			.catch(e => this.logService.warn(`[HitchQuillSessionsProvider] setMode failed for ${sessionId}`, e));
	}

	getEffort(sessionId: string): string | undefined {
		return this._findSession(sessionId)?.getEffort();
	}

	setEffort(sessionId: string, effort: string): void {
		const session = this._findSession(sessionId);
		if (!session) {
			return;
		}
		session.setEffort(effort);
		this.commandService.executeCommand(HitchQuillSessionsBridgeExtensionCommand.SetEffort, session.repoRoot, session.daemonSessionId, effort)
			.catch(e => this.logService.warn(`[HitchQuillSessionsProvider] setEffort failed for ${sessionId}`, e));
	}

	getMultitaskEnabled(sessionId: string): boolean {
		return this._findSession(sessionId)?.getMultitaskEnabled() === true;
	}

	getMultitaskEnabledObservable(sessionId: string): IObservable<boolean> | undefined {
		return this._findSession(sessionId)?.multitaskEnabled;
	}

	setMultitaskEnabled(sessionId: string, enabled: boolean): void {
		const session = this._findSession(sessionId);
		if (!session) {
			return;
		}
		session.setMultitaskEnabled(enabled);
		this.commandService.executeCommand(HitchQuillSessionsBridgeExtensionCommand.SetMultitask, session.repoRoot, session.daemonSessionId, enabled)
			.catch(e => this.logService.warn(`[HitchQuillSessionsProvider] setMultitask failed for ${sessionId}`, e));
	}

	getPermissionMode(sessionId: string): string | undefined {
		return this._findSession(sessionId)?.getPermissionMode();
	}

	/** Implements the optional `ISessionsProvider.setPermissionLevel` hook -- also used directly by `hitchquillPermissionPicker.ts`. */
	setPermissionLevel(sessionId: string, level: string): void {
		const session = this._findSession(sessionId);
		if (!session) {
			return;
		}
		session.setPermissionMode(level);
		this.commandService.executeCommand(HitchQuillSessionsBridgeExtensionCommand.SetPermissionMode, session.repoRoot, session.daemonSessionId, level)
			.catch(e => this.logService.warn(`[HitchQuillSessionsProvider] setPermissionLevel failed for ${sessionId}`, e));
	}

	// -- Session actions --

	async renameChat(sessionId: string, _chatUri: URI, title: string): Promise<void> {
		await this.renameSession(sessionId, title);
	}

	async renameSession(sessionId: string, title: string): Promise<void> {
		const session = this._findSession(sessionId);
		if (!session) {
			return;
		}
		session.setTitle(title);
		this._onDidChangeSessions.fire({ added: [], removed: [], changed: [session.toISession()] });
		try {
			await this.commandService.executeCommand(HitchQuillSessionsBridgeExtensionCommand.RenameSession, session.repoRoot, session.daemonSessionId, title);
		} catch (e) {
			this.logService.warn(`[HitchQuillSessionsProvider] renameSession failed for ${sessionId}`, e);
		}
	}

	async archiveSession(sessionId: string): Promise<void> {
		const session = this._findSession(sessionId);
		if (session) {
			session.setArchived(true);
			this._onDidChangeSessions.fire({ added: [], removed: [], changed: [session.toISession()] });
		}
	}

	async unarchiveSession(sessionId: string): Promise<void> {
		const session = this._findSession(sessionId);
		if (session) {
			session.setArchived(false);
			this._onDidChangeSessions.fire({ added: [], removed: [], changed: [session.toISession()] });
		}
	}

	async setSessionReadState(sessionId: string, isRead: boolean): Promise<void> {
		const session = this._findSession(sessionId);
		if (session && session.isRead.get() !== isRead) {
			session.setRead(isRead);
			this._onDidChangeSessions.fire({ added: [], removed: [], changed: [session.toISession()] });
		}
	}

	async deleteSession(sessionId: string): Promise<void> {
		const session = this._findSession(sessionId);
		if (!session) {
			return;
		}
		const isession = session.toISession();
		const key = session.resource.toString();
		this._sessionCache.delete(key);
		this._pendingHistoryKeys.delete(key);
		this._loadedHistoryKeys.delete(key);
		if (this._newSessions.has(sessionId)) {
			this._newSessions.deleteAndLeak(sessionId);
		}
		session.dispose();
		this._onDidChangeSessions.fire({ added: [], removed: [isession], changed: [] });
		try {
			await this.commandService.executeCommand(HitchQuillSessionsBridgeExtensionCommand.DeleteSession, session.repoRoot, session.daemonSessionId);
		} catch (e) {
			this.logService.warn(`[HitchQuillSessionsProvider] deleteSession failed for ${sessionId}`, e);
		}
	}

	async deleteSessions(sessionIds: readonly string[]): Promise<void> {
		for (const id of sessionIds) {
			await this.deleteSession(id);
		}
	}

	async deleteChat(sessionId: string, _chatUri: URI, _options?: IDeleteChatOptions): Promise<boolean> {
		// Single-chat sessions: deleting "the chat" means deleting the session.
		await this.deleteSession(sessionId);
		return true;
	}

	async createNewChat(sessionId: string, _prompt?: string): Promise<IChat> {
		const session = this._findSession(sessionId);
		if (!session) {
			throw new Error(`Unknown HitchQuill session '${sessionId}'`);
		}
		// No multi-chat support (see class doc) — the "new chat" is just the
		// session's single existing chat.
		return session.mainChat.get();
	}

	async forkChat(_sessionId: string, _sourceChat: URI, _turnId: string): Promise<IChat> {
		throw new Error('HitchQuillSessionsProvider does not support forking chats');
	}

	async sendRequest(sessionId: string, _chatResource: URI, options: ISendRequestOptions): Promise<ISession> {
		let session = this._findSession(sessionId);
		if (!session) {
			throw new Error(`Unknown HitchQuill session '${sessionId}'`);
		}

		const isNew = this._newSessions.has(sessionId);
		if (isNew) {
			// Materialize the draft into a real daemon session before sending.
			const repoRoot = session.repoRoot;
			const workspace = session.workspace.get();
			let daemonSessionId: string;
			try {
				daemonSessionId = await this.commandService.executeCommand<string>(HitchQuillSessionsBridgeExtensionCommand.CreateSession, repoRoot) as string;
			} catch (e) {
				this._newSessions.deleteAndDispose(sessionId);
				throw e;
			}
			// A brand-new session has no daemon history to restore.
			const real = this.instantiationService.createInstance(HitchQuillSession, repoRoot, daemonSessionId, workspace, undefined);
			real.setTitle(options.title || options.query.split('\n')[0].slice(0, 100) || localize('hitchquillSession.untitled', "New Session"));
			this._sessionCache.set(real.resource.toString(), real);
			this._newSessions.deleteAndLeak(sessionId);
			session = real;
			this._onDidChangeSessions.fire({ added: [real.toISession()], removed: [], changed: [] });
		}

		const dispatchKey = `${session.daemonSessionId}\n${options.query}`;
		const previousDispatch = this._recentDispatches.get(dispatchKey) ?? 0;
		if (Date.now() - previousDispatch < 1500) {
			this.logService.warn(`[HitchQuillSessionsProvider] ignored duplicate request for ${session.daemonSessionId}`);
			return session.toISession();
		}
		this._recentDispatches.set(dispatchKey, Date.now());
		setTimeout(() => this._recentDispatches.delete(dispatchKey), 1500);

		// Dispatch through the normal chat request pipeline against the
		// session's real chat model, exactly like
		// `LocalChatSessionsProvider#_dispatchSend` does. `hitchquill.local` --
		// this product's sole `isDefault` chat participant (see
		// `apps/hitchquill-code/extension/src/nativeChat.ts` and its
		// `package.json` contribution) -- picks the request up and drives the
		// right repo's daemon: its handler resolves the repo (and the
		// existing daemon session to continue) from the request's
		// `sessionResource`, via the `RegisterChatResource` mapping this
		// session's model registered with the extension host in its
		// constructor. The model's own `requestInProgress` (see
		// `HitchQuillSession#_trackModel`) then drives this session's status
		// observable, so there is nothing further to do here beyond
		// surfacing a synchronous dispatch failure.
		const sendOptions: IChatSendRequestOptions = {
			location: ChatAgentLocation.Chat,
			agentId: HITCHQUILL_CHAT_AGENT_ID,
			attachedContext: options.attachedContext,
		};
		let result: Awaited<ReturnType<IChatService['sendRequest']>>;
		try {
			result = await this.chatService.sendRequest(session.chatResource, options.query, sendOptions);
		} catch (e) {
			this.logService.error(`[HitchQuillSessionsProvider] sendRequest threw for ${sessionId}`, e);
			this._rollbackFailedNewSession(isNew, session);
			throw e;
		}
		if (result.kind === 'rejected') {
			this.logService.warn(`[HitchQuillSessionsProvider] sendRequest rejected for ${sessionId}: ${result.reason}`);
			this._rollbackFailedNewSession(isNew, session);
			throw new Error(`[HitchQuillSessionsProvider] sendRequest rejected: ${result.reason}`);
		}

		const finalISession = session.toISession();
		this._onDidChangeSessions.fire({ added: [], removed: [], changed: [finalISession] });
		return finalISession;
	}

	/** Undoes the just-materialized session from `sendRequest` when dispatch itself failed (mirrors `LocalChatSessionsProvider#_sendFirstChat`'s rollback on a `'rejected'` result). */
	private _rollbackFailedNewSession(isNew: boolean, session: HitchQuillSession): void {
		if (!isNew) {
			return;
		}
		const removed = session.toISession();
		const key = session.resource.toString();
		this._sessionCache.delete(key);
		this._pendingHistoryKeys.delete(key);
		this._loadedHistoryKeys.delete(key);
		session.dispose();
		this._onDidChangeSessions.fire({ added: [], removed: [removed], changed: [] });
	}

	// -- Helpers --

	private _findSession(sessionId: string): HitchQuillSession | undefined {
		const draft = this._newSessions.get(sessionId);
		if (draft) {
			return draft;
		}
		for (const session of this._sessionCache.values()) {
			if (session.sessionId === sessionId) {
				return session;
			}
		}
		return undefined;
	}

	override dispose(): void {
		for (const session of this._sessionCache.values()) {
			session.dispose();
		}
		this._sessionCache.clear();
		super.dispose();
	}
}
