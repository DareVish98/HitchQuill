/**
 * A chat's requests: open it, send, stop, answer an approval. A run's events
 * stream to the page as `{ topic: "run", folder, sessionId, runId, event }`
 * and end with `{ topic: "run", ..., end: true }`.
 */
import type { RunHandle } from "@hitchquill/client";
import { PromptParams } from "@hitchquill/protocol";
import { id, oneOf, optionalText, RequestError, text } from "./check.js";
import { type Handlers, type HostContext, handler } from "./types.js";

const runs = new Map<string, RunHandle>();

function folderOf(input: Record<string, unknown>): string | undefined {
	return optionalText(input.folder, "folder", 4096);
}

async function stream(
	context: HostContext,
	folder: string | undefined,
	handle: RunHandle,
) {
	const { sessionId, runId } = handle;
	runs.set(runId, handle);
	try {
		for await (const event of handle.events)
			context.send("run", { folder, sessionId, runId, event });
		context.send("run", { folder, sessionId, runId, end: true });
	} catch (error) {
		context.send("run", {
			folder,
			sessionId,
			runId,
			end: true,
			error: (error as Error).message,
		});
	} finally {
		runs.delete(runId);
	}
}

export const chatHandlers: Handlers = {
	"chat.list": handler(
		(input) => ({ folder: folderOf(input) }),
		async ({ folder }, context) =>
			(await (await context.client(folder)).listSessionSummaries()).filter(
				(chat) => !chat.parentSessionId && !chat.sideChat,
			),
	),
	"chat.get": handler(
		(input) => ({
			folder: folderOf(input),
			sessionId: id(input.sessionId, "sessionId"),
		}),
		async ({ folder, sessionId }, context) =>
			(await (await context.client(folder)).getSession(sessionId)) ?? null,
	),
	"chat.create": handler(
		(input) => ({
			folder: folderOf(input),
			title: optionalText(input.title, "title", 200),
		}),
		async ({ folder, title }, context) =>
			(await context.client(folder)).createSession(title ? { title } : {}),
	),
	"chat.send": handler(
		(input) => ({
			folder: folderOf(input),
			sessionId: id(input.sessionId, "sessionId"),
			prompt: text(input.prompt, "prompt", { max: 200_000 }),
		}),
		async ({ folder, sessionId, prompt }, context) => {
			const handle = await (await context.client(folder)).prompt(
				PromptParams.parse({ sessionId, prompt }),
			);
			void stream(context, folder, handle);
			return { runId: handle.runId, queued: handle.queued };
		},
	),
	"chat.stop": handler(
		(input) => ({ runId: id(input.runId, "runId") }),
		async ({ runId }) => {
			const handle = runs.get(runId);
			if (handle) await handle.cancel();
			return { stopped: Boolean(handle) };
		},
	),
	"chat.decide": handler(
		(input) => ({
			folder: folderOf(input),
			sessionId: id(input.sessionId, "sessionId"),
			runId: id(input.runId, "runId"),
			requestId: id(input.requestId, "requestId"),
			decision: oneOf(input.decision, "decision", ["approve", "deny"] as const),
		}),
		async ({ folder, ...decision }, context) =>
			(await context.client(folder)).decideApproval({
				...decision,
				choice: decision.decision === "approve" ? "this-time" : "deny",
			}),
	),
};

export { RequestError };
