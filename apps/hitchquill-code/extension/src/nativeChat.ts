import { randomUUID } from "node:crypto";
import type {
	ImageAttachment,
	PromptParams,
	ToolRequest,
} from "@hitchquill/protocol";
import * as vscode from "vscode";
import { resolveRequestedModel } from "./languageModelProvider";
import type { AgentEvent, DaemonClient } from "./rpc";

const MAX_REFERENCE_BYTES = 2 * 1024 * 1024;
const IMAGE_MIME_TYPES = new Set([
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
]);
function isBinaryReference(value: unknown): value is {
	mimeType: string;
	data(): Thenable<Uint8Array>;
	reference?: vscode.Uri;
} {
	return (
		!!value &&
		typeof value === "object" &&
		"mimeType" in value &&
		typeof value.mimeType === "string" &&
		"data" in value &&
		typeof value.data === "function"
	);
}

/** Preserve the native Agents composer attachments when forwarding to HitchQuill. */
async function collectRequestReferences(
	references: readonly vscode.ChatPromptReference[],
	resolveSessionReference?: (
		resource: string,
	) => Promise<{ title: string; content: string } | undefined>,
): Promise<{ context: PromptParams["context"]; images: ImageAttachment[] }> {
	const context: PromptParams["context"] = [];
	const images: ImageAttachment[] = [];
	for (const reference of references) {
		const value = reference.value;
		if (
			value &&
			typeof value === "object" &&
			"sessionReference" in value &&
			value.sessionReference === true &&
			"sessionResource" in value &&
			typeof value.sessionResource === "string"
		) {
			const session = await resolveSessionReference?.(value.sessionResource);
			if (session)
				context.push({
					path: `chat:${session.title}`,
					content: session.content,
					reason: "user-attached chat",
				});
			continue;
		}
		if (isBinaryReference(value)) {
			if (!IMAGE_MIME_TYPES.has(value.mimeType)) continue;
			const bytes = await value.data();
			if (bytes.byteLength > MAX_REFERENCE_BYTES)
				throw new Error(
					`Image attachment exceeds the ${MAX_REFERENCE_BYTES / 1024 / 1024} MB limit`,
				);
			images.push({
				id: reference.id || randomUUID(),
				mimeType: value.mimeType as ImageAttachment["mimeType"],
				dataBase64: Buffer.from(bytes).toString("base64"),
				name: value.reference?.path.split("/").pop(),
				sizeBytes: bytes.byteLength,
			});
			continue;
		}
		const uri =
			value instanceof vscode.Uri
				? value
				: value instanceof vscode.Location
					? value.uri
					: undefined;
		if (uri?.scheme === "file") {
			const stat = await vscode.workspace.fs.stat(uri);
			if (stat.type & vscode.FileType.Directory) {
				context.push({
					path: uri.fsPath,
					content: `Attached directory: ${uri.fsPath}. Inspect only relevant files as needed.`,
					reason: "user-attached folder",
				});
				continue;
			}
			const bytes = await vscode.workspace.fs.readFile(uri);
			if (bytes.byteLength > MAX_REFERENCE_BYTES)
				throw new Error(
					`Attached file ${uri.fsPath} exceeds the ${MAX_REFERENCE_BYTES / 1024 / 1024} MB limit`,
				);
			if (/\.(png|jpe?g|gif|webp)$/i.test(uri.path)) {
				const extension = uri.path.split(".").pop()?.toLowerCase();
				const mimeType =
					extension === "jpg" || extension === "jpeg"
						? "image/jpeg"
						: `image/${extension}`;
				images.push({
					id: reference.id || randomUUID(),
					mimeType: mimeType as ImageAttachment["mimeType"],
					dataBase64: Buffer.from(bytes).toString("base64"),
					name: uri.path.split("/").pop(),
					sizeBytes: bytes.byteLength,
				});
			} else {
				context.push({
					path: uri.fsPath,
					content: Buffer.from(bytes).toString("utf8"),
					reason: "user-attached file",
				});
			}
		} else if (typeof value === "string") {
			if (Buffer.byteLength(value, "utf8") > MAX_REFERENCE_BYTES)
				throw new Error(
					`Attached reference ${reference.id} exceeds the ${MAX_REFERENCE_BYTES / 1024 / 1024} MB limit`,
				);
			context.push({
				path: reference.id,
				content: value,
				reason: "user-attached reference",
			});
		}
	}
	return { context, images };
}

/**
 * Builds the live (not-yet-complete) `ChatToolInvocationPart` for a
 * `tool_request` event -- a real, clickable, expandable card (this
 * participant has the `chatParticipantAdditions` proposal enabled, see
 * `package.json`'s `enabledApiProposals`), not just a text line. `run` gets
 * `ChatTerminalToolInvocationData` so the command renders the same way a
 * restored-history terminal card does (see `hitchquillSessionsProvider.ts`'s
 * `toSerializableChatRequests`); `task` gets `ChatSubagentToolInvocationData`
 * for the same reason. Everything else gets a generic invocation message,
 * same label every unrecognized tool always got.
 */
function buildToolInvocationPart(
	request: ToolRequest,
): vscode.ChatToolInvocationPart {
	const part = new vscode.ChatToolInvocationPart(request.tool, request.id);
	// Both the initial part and its completion must opt into partial updates.
	// If only the completion does, core has already committed the request as a
	// standalone row and renders the result as a second row.
	part.enablePartialUpdate = true;
	switch (request.tool) {
		case "run": {
			const commandLine = [request.command, ...request.args].join(" ").trim();
			part.invocationMessage = `Running ${commandLine}`;
			part.toolSpecificData = {
				commandLine: { original: commandLine },
				language: "shellscript",
			};
			break;
		}
		case "task":
			part.invocationMessage = `Delegating: ${request.description}`;
			part.toolSpecificData = {
				description: request.description,
				prompt: request.prompt,
			};
			break;
		case "readFile":
			part.invocationMessage = `Reading ${request.path}`;
			part.toolSpecificData = { input: request.path, output: "Reading…" };
			break;
		case "listDir":
			part.invocationMessage = `Listing ${request.path}`;
			part.toolSpecificData = { input: request.path, output: "Listing…" };
			break;
		case "grepSearch":
			part.invocationMessage = `Searching for ${request.pattern}`;
			part.toolSpecificData = { input: request.pattern, output: "Searching…" };
			break;
		case "semanticSearch":
			part.invocationMessage = `Searching the codebase for ${request.query}`;
			part.toolSpecificData = { input: request.query, output: "Searching…" };
			break;
		default:
			part.invocationMessage = `Using ${request.tool}`;
			part.toolSpecificData = {
				input: JSON.stringify(request, null, 2),
				output: "Running…",
			};
	}
	part.isComplete = false;
	return part;
}

/**
 * The completed counterpart to {@link buildToolInvocationPart}, built once
 * the matching `tool_result` event arrives and pushed with the same
 * `toolCallId` and `enablePartialUpdate: true` -- core treats that as an
 * in-place update to the existing card (same identity, so its expand/collapse
 * state survives) rather than a second, duplicate one. Without this,
 * "Running <command>" was the only thing ever shown for a call, with no
 * signal it had actually finished (or what it produced) even minutes later.
 */
function buildToolResultPart(
	request: ToolRequest,
	result: string,
): vscode.ChatToolInvocationPart {
	const part = new vscode.ChatToolInvocationPart(request.tool, request.id);
	part.enablePartialUpdate = true;
	part.isComplete = true;
	switch (request.tool) {
		case "run": {
			const commandLine = [request.command, ...request.args].join(" ").trim();
			part.pastTenseMessage = `Ran ${commandLine}`;
			part.toolSpecificData = {
				commandLine: { original: commandLine },
				language: "shellscript",
				output: { text: result },
			};
			break;
		}
		case "task":
			part.pastTenseMessage = `Delegated: ${request.description}`;
			part.toolSpecificData = {
				description: request.description,
				prompt: request.prompt,
				result,
			};
			break;
		case "readFile":
			part.pastTenseMessage = `Read ${request.path}`;
			part.toolSpecificData = { input: request.path, output: result };
			break;
		case "listDir":
			part.pastTenseMessage = `Listed ${request.path}`;
			part.toolSpecificData = { input: request.path, output: result };
			break;
		case "grepSearch":
			part.pastTenseMessage = `Searched for ${request.pattern}`;
			part.toolSpecificData = { input: request.pattern, output: result };
			break;
		case "semanticSearch":
			part.pastTenseMessage = `Searched the codebase for ${request.query}`;
			part.toolSpecificData = { input: request.query, output: result };
			break;
		default:
			part.pastTenseMessage = `Used ${request.tool}`;
			part.toolSpecificData = {
				input: JSON.stringify(request, null, 2),
				output: result,
			};
	}
	return part;
}

/**
 * Maps both current picker values and persisted legacy values to the shared
 * daemon permission vocabulary. Legacy "Allow all" / "Autopilot" / bypass
 * sessions become unrestricted, legacy auto becomes review, and acceptEdits
 * remains readable so an existing draft keeps its historical behavior.
 */
export function toDaemonPermissionMode(
	pickerMode: string | undefined,
):
	| "review"
	| "sandbox"
	| "allowlist"
	| "unrestricted"
	| "acceptEdits"
	| undefined {
	switch (pickerMode) {
		case "review":
		case "sandbox":
		case "allowlist":
		case "unrestricted":
			return pickerMode;
		case "allowAll":
		case "autopilot":
		case "bypass":
			return "unrestricted";
		case "acceptEdits":
			return "acceptEdits";
		case "auto":
			return "review";
		default:
			return undefined;
	}
}

/** What a chat request should actually be run against: a specific repo's daemon and (for a continuing HitchQuill session) its existing daemon-side session id. */
export interface IResolvedDaemonTarget {
	readonly daemon: DaemonClient;
	/** The daemon session id to continue, if this request belongs to an existing HitchQuill session rather than a one-off ask. */
	readonly sessionId?: string;
	/** The mode (Ask/Plan/Agent/Debug) `HitchQuillSessionsProvider`'s mode picker last set for this session, if any -- see `SetMode`'s doc in `hitchquillSessionsBridge.ts`. Defaults to "Agent" when absent, same as the regular window. */
	readonly mode?: string;
	/** The reasoning-effort level `HitchQuillSessionsProvider`'s effort picker last set for this session, if any -- see `SetEffort`'s doc in `hitchquillSessionsBridge.ts`. Safe to forward even for a model that ignores it; the daemon gates this server-side. */
	readonly reasoningEffort?:
		| "none"
		| "low"
		| "medium"
		| "high"
		| "xhigh"
		| "max";
	/** The permission mode `HitchQuillSessionsProvider`'s permission picker last set for this session, if any -- see `SetPermissionMode`'s doc in `hitchquillSessionsBridge.ts`. Defaults to the review posture when absent. */
	readonly permissionMode?:
		| "review"
		| "sandbox"
		| "allowlist"
		| "unrestricted"
		| "acceptEdits";
}

/**
 * Resolves which per-repo `DaemonClient` (and, for a HitchQuill Agents-window
 * session, which existing daemon session id) a chat request should be
 * executed against, given the real `IChatModel` resource the request was
 * sent to (`request.sessionResource`, from the `chatParticipantPrivate`
 * proposal -- see `package.json`'s `enabledApiProposals`). Returns
 * `undefined` for the common single-repo-window case (nothing registered a
 * mapping for this resource), in which case the caller falls back to its own
 * default daemon and a fresh one-off session id, exactly as before.
 *
 * Populated by `HitchQuillSessionsProvider` (core, `vs/sessions`) the moment it
 * creates a real chat model for a HitchQuill session, via the
 * `RegisterChatResource` bridge command -- see `hitchquillSessionsBridge.ts`.
 */
export type ResolveDaemonForRequest = (
	sessionResource: vscode.Uri,
) => IResolvedDaemonTarget | undefined;

export function registerNativeChatParticipant(
	daemon: DaemonClient,
	extensionUri: vscode.Uri,
	resolveDaemonForRequest?: ResolveDaemonForRequest,
	resolveSessionReference?: (
		resource: string,
	) => Promise<{ title: string; content: string } | undefined>,
	resolveSavedContext?: (
		sessionId: string,
		prompt: string,
		daemon: DaemonClient,
		sessionResource: vscode.Uri,
	) => Promise<PromptParams["context"]>,
): vscode.ChatParticipant {
	const participant = vscode.chat.createChatParticipant(
		"hitchquill.local",
		async (request, context, response, token) => {
			// Multi-repo Agents-window sessions are backed by a chat model
			// created against a specific repo's daemon and a specific
			// pre-existing daemon session (see `HitchQuillSessionsProvider`); a
			// normal single-repo window never registers a mapping, so this
			// resolves to the same fixed `daemon` and fresh one-off session
			// it always used.
			const target = resolveDaemonForRequest?.(request.sessionResource);
			const daemonForRequest = target?.daemon ?? daemon;
			if (request.command === "workspace") {
				await vscode.commands.executeCommand("hitchquill.openAgentsWorkspace");
				response.markdown(
					"The HitchQuill Multi-Agent Workspace is open. Local agents do not require a HitchQuill Code account.",
				);
				return;
			}
			if (request.command === "new" || !request.prompt.trim()) {
				await vscode.commands.executeCommand("hitchquill.newChat");
				response.markdown(
					"Opened a full HitchQuill chat backed by the local daemon.",
				);
				return;
			}

			const sessionId = target?.sessionId ?? randomUUID();
			const attachments = await collectRequestReferences(
				request.references,
				resolveSessionReference,
			);
			const savedContext = target?.sessionId
				? ((await resolveSavedContext?.(
						sessionId,
						request.prompt,
						daemonForRequest,
						request.sessionResource,
					)) ?? [])
				: [];
			let settled = false;
			// Keyed by ToolRequest#id -- lets the matching tool_result event
			// (below) describe what actually finished, since it carries
			// nothing but a requestId and a result string of its own.
			const pendingToolRequests = new Map<string, ToolRequest>();
			// Emitted once, up front -- a `command`-kind part (from
			// `response.button(...)`) hides any progress() part that already
			// precedes it (chatProgressContentPart.ts only renders a progress
			// line if nothing but other progress messages follows it), so
			// this has to come before the "Thinking…" progress() call below,
			// not after it.
			response.button({
				command: "hitchquill.openAgentsWorkspace",
				title: "Open Multi-Agent Workspace",
			});
			// Core's own generic "working" shimmer (chatListRenderer.ts's
			// shouldShowWorkingProgress) never renders for this participant:
			// it's suppressed whenever `agentOrSlashCommandDetected` is set,
			// which core sets for any non-default chat agent -- i.e. always,
			// for a custom participant like this one (chatModel.ts's
			// `!agent.isDefault || !!slashCommand`). With nothing else shown
			// until the first real event arrives, a run that takes a moment
			// to produce its first token or tool call looked completely idle
			// -- "no way to see if a chat is running" -- unlike the regular
			// window's webview, which flips its own status line the instant
			// it dispatches the prompt. Emit an immediate progress line so
			// there's always something live on screen from the moment the
			// request is sent; it's superseded the instant real content
			// streams in (a tool_request now pushes a real
			// ChatToolInvocationPart, a different content-part kind that
			// this hiding rule doesn't apply to, so it stacks below rather
			// than hiding this line either way).
			response.progress("Thinking…");
			await new Promise<void>((resolve, reject) => {
				const finish = (error?: Error) => {
					if (settled) return;
					settled = true;
					updates.dispose();
					cancellation.dispose();
					error ? reject(error) : resolve();
				};
				const updates = daemonForRequest.onUpdate(
					(updatedSessionId, _runId, event: AgentEvent) => {
						if (updatedSessionId !== sessionId) return;
						if (event.type === "text") response.markdown(event.text);
						else if (event.type === "tool_request") {
							response.push(buildToolInvocationPart(event.request));
							pendingToolRequests.set(event.request.id, event.request);
						} else if (event.type === "tool_result") {
							const request = pendingToolRequests.get(event.requestId);
							pendingToolRequests.delete(event.requestId);
							if (request)
								response.push(buildToolResultPart(request, event.result));
						} else if (event.type === "error") {
							// A user-initiated Stop arrives here too (the
							// daemon's own abort reason for the run, e.g.
							// "cancelled by client") -- rejecting with that
							// raw message made a deliberate Stop look like a
							// genuine failure (core shows the session as
							// "Failed", not "Cancelled"). `token`'s own
							// cancellation handler below already finishes
							// cleanly for a Stop core itself knows about;
							// this event can still arrive first over the
							// daemon's separate event stream, so it needs
							// the same clean finish for the case `cancelled`
							// confirms it's the same thing, not an unrelated
							// error that happens to follow a Stop.
							finish(event.cancelled ? undefined : new Error(event.message));
						} else if (event.type === "done") {
							finish();
						}
					},
				);
				const cancellation = token.onCancellationRequested(() => {
					void daemonForRequest.cancel(sessionId).finally(() => finish());
				});
				void daemonForRequest
					.start()
					.then(async () => {
						const firstMessage = context.history.length === 0;
						const { runId } = await daemonForRequest.prompt(
							sessionId,
							request.prompt,
							[...savedContext, ...attachments.context],
							resolveRequestedModel(request),
							target?.mode ?? "Agent",
							false,
							undefined,
							undefined,
							target?.reasoningEffort,
							target?.permissionMode,
							attachments.images,
						);
						if (firstMessage) {
							void daemonForRequest
								.generateTitle(request.prompt, sessionId, runId)
								.then(async ({ title }) => {
									const cleaned = title
										.trim()
										.replace(/\s+/g, " ")
										.slice(0, 80);
									if (cleaned)
										await daemonForRequest.renameSession(sessionId, cleaned);
								})
								.catch(() => {
									/* A title is optional; the prompt must not fail for it. */
								});
						}
					})
					.catch((error) =>
						finish(error instanceof Error ? error : new Error(String(error))),
					);
			});
		},
	);
	participant.iconPath = vscode.Uri.joinPath(extensionUri, "media", "icon.svg");
	return participant;
}
