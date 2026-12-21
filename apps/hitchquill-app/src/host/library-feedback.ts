/**
 * Library → My feedback: notes the person sent their workspace's
 * administrators, with the team's replies, through the team's server. Only
 * there when a server is set up, as in the shell.
 */

import { accountService } from "./account.js";
import { id, list, RequestError, record, text } from "./check.js";
import { errorText, failed, type Reply } from "./library-common.js";
import { signedIn } from "./library-server.js";
import { type Handlers, type HostContext, handler } from "./types.js";

export const FEEDBACK_MAX_FILES = 5;
export const FEEDBACK_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const FEEDBACK_MAX_TOTAL_BYTES = 8 * 1024 * 1024;

const limits = {
	maxFiles: FEEDBACK_MAX_FILES,
	maxFileBytes: FEEDBACK_MAX_FILE_BYTES,
	maxTotalBytes: FEEDBACK_MAX_TOTAL_BYTES,
};

export async function feedbackData(context: HostContext) {
	if (!(await signedIn(context)))
		return { signedIn: false, items: [], ...limits };
	return { ...(await (await accountService(context)).myFeedback()), ...limits };
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const bytes = (base64: string) => Math.floor((base64.length * 3) / 4);

export function checkFeedbackFiles(value: unknown) {
	const files = list(
		value ?? [],
		"files",
		(entry, name) => {
			const file = record(entry, name);
			const base64 = text(file.base64, `${name}.base64`, {
				max: Math.ceil((FEEDBACK_MAX_FILE_BYTES * 4) / 3) + 4,
			});
			if (!BASE64.test(base64)) throw new RequestError(`${name} is not a file`);
			return {
				name: text(file.name, `${name}.name`, { max: 255 }),
				contentType: text(file.contentType, `${name}.contentType`, {
					max: 255,
				}),
				base64,
			};
		},
		FEEDBACK_MAX_FILES,
	);
	if (
		files.some((file) => bytes(file.base64) > FEEDBACK_MAX_FILE_BYTES) ||
		files.reduce((sum, file) => sum + bytes(file.base64), 0) >
			FEEDBACK_MAX_TOTAL_BYTES
	)
		throw new RequestError("Attach up to 5 files, 5 MB each and 8 MB in all.");
	return files;
}

export const feedbackHandlers: Handlers = {
	"library.sendFeedback": handler(
		(input) => ({
			text: text(input.text, "text", { max: 20_000 }).trim(),
			files: checkFeedbackFiles(input.files),
		}),
		async ({ text: body, files }, context): Promise<Reply> => {
			try {
				await (await accountService(context)).sendFeedback(body, files);
			} catch (error) {
				return failed(
					`Couldn't send your feedback: ${errorText(error)}. Try again in a moment.`,
				);
			}
			return {
				messages: [{ type: "feedbackSent" }],
				notice: { text: "Thanks, your feedback was sent.", tone: "ok" },
			};
		},
	),
	"library.replyFeedback": handler(
		(input) => ({
			id: id(input.id, "id"),
			text: text(input.text, "text", { max: 4000 }).trim(),
		}),
		async ({ id: item, text: body }, context): Promise<Reply> => {
			try {
				await (await accountService(context)).replyToFeedback(item, body);
			} catch (error) {
				return failed(
					`Couldn't send your message: ${errorText(error)}. Try again in a moment.`,
				);
			}
			return { messages: [{ type: "feedbackReplySent", id: item }] };
		},
	),
};
