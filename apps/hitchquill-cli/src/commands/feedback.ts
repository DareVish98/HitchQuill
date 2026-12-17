import { readFile, stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import {
	type CommandHost,
	EXIT,
	listFlag,
	releaseSwitchWords,
	serverRequest,
	textFlag,
} from "./host.js";
import { buildSupportReport, CLI_VERSION } from "./support.js";

/** The app's limits, and the server's: 5 files, 5 MB each, 8 MB in all, 4,000 characters. */
export const FEEDBACK_MAX_FILES = 5;
export const FEEDBACK_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const FEEDBACK_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
export const FEEDBACK_MAX_TEXT = 4000;

const TYPES: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".pdf": "application/pdf",
	".txt": "text/plain",
	".md": "text/markdown",
	".log": "text/plain",
	".json": "application/json",
	".csv": "text/csv",
};

export type FeedbackFile = {
	name: string;
	contentType: string;
	base64: string;
	sizeBytes: number;
};

/** Reads the files and checks them against the limits before anything is sent. */
export async function readFeedbackFiles(
	paths: readonly string[],
): Promise<FeedbackFile[]> {
	if (paths.length > FEEDBACK_MAX_FILES)
		throw new Error(`attach at most ${FEEDBACK_MAX_FILES} files`);
	const files: FeedbackFile[] = [];
	let total = 0;
	for (const path of paths) {
		const info = await stat(path).catch(() => undefined);
		if (!info?.isFile()) throw new Error(`not a file: ${path}`);
		if (info.size === 0) throw new Error(`file is empty: ${path}`);
		if (info.size > FEEDBACK_MAX_FILE_BYTES)
			throw new Error(`${basename(path)} is over 5 MB`);
		total += info.size;
		if (total > FEEDBACK_MAX_TOTAL_BYTES)
			throw new Error("the files together are over 8 MB");
		const bytes = await readFile(path);
		files.push({
			name: basename(path).slice(0, 200),
			contentType:
				TYPES[extname(path).toLowerCase()] ?? "application/octet-stream",
			base64: bytes.toString("base64"),
			sizeBytes: info.size,
		});
	}
	return files;
}

type FeedbackItem = {
	id: string;
	text: string;
	status: string;
	attachments: Array<{ id: string; name: string; sizeBytes: number }>;
	replies: Array<{
		id: string;
		name?: string;
		text: string;
		createdAt: string;
	}>;
	createdAt: string;
};

export async function feedbackCommand(
	host: CommandHost,
	rawArgs: string[],
): Promise<number> {
	const args = releaseSwitchWords(host, rawArgs);
	if (args[0] === "list" && args.length === 1) return list(host);
	const message = args.join(" ").trim();
	if (!message)
		throw host.usageError(
			'feedback needs a message: hqai feedback "message" [--attach FILE ...] [--chat ID], or hqai feedback list',
		);
	if (message.length > FEEDBACK_MAX_TEXT)
		throw host.usageError(
			`the message is over ${FEEDBACK_MAX_TEXT} characters`,
		);

	let files: FeedbackFile[];
	try {
		files = await readFeedbackFiles(listFlag(host, "attach"));
	} catch (error) {
		throw host.usageError(
			error instanceof Error ? error.message : String(error),
		);
	}

	// --chat adds that chat's ids and run states, the same lines the support
	// report has: never its messages or title. It is shown below before it is sent.
	let text = message;
	let chatDetails: string | undefined;
	const chat = textFlag(host, "chat");
	if (chat) {
		const report = await buildSupportReport(host);
		chatDetails = report.text;
		text = `${message}\n\n---\nChat details (ids and run states only):\n${report.text}`;
		if (text.length > FEEDBACK_MAX_TEXT)
			throw host.usageError(
				"the message plus the chat details are over 4,000 characters; shorten the message",
			);
	}
	const summary = {
		message: text,
		attachments: files.map(({ name, sizeBytes }) => ({ name, sizeBytes })),
	};
	if (host.flags["dry-run"] === true) {
		host.print(
			{ sent: false, ...summary },
			`Would send:\n${text}\n${files.length ? `\nFiles: ${files.map((file) => `${file.name} (${file.sizeBytes} bytes)`).join(", ")}\n` : ""}\nNothing was sent (--dry-run).`,
		);
		return EXIT.success;
	}

	const { status } = await serverRequest(host, "/v1/feedback", {
		method: "POST",
		body: {
			text,
			appVersion: `cli ${CLI_VERSION}`,
			...(files.length
				? {
						attachments: files.map(({ name, contentType, base64 }) => ({
							name,
							contentType,
							base64,
						})),
					}
				: {}),
		},
		timeoutMs: 60_000,
	});
	if (status === 413)
		throw new Error("The files are too large (5 files, 5 MB each, 8 MB total)");
	if (status === 401 || status === 403)
		throw new Error("The server did not accept the API token; sign in again");
	if (status === 429)
		throw new Error("Too much feedback at once; try again later");
	if (status < 200 || status >= 300) throw new Error(`HTTP ${status}`);
	host.print(
		{ sent: true, chatDetails: chatDetails !== undefined, ...summary },
		`Sent. ${files.length ? `${files.length} file${files.length === 1 ? "" : "s"} attached. ` : ""}See replies with: hqai feedback list`,
	);
	return EXIT.success;
}

async function list(host: CommandHost): Promise<number> {
	const { status, body } = await serverRequest(host, "/v1/feedback/mine");
	if (status === 401 || status === 403)
		throw new Error("The server did not accept the API token; sign in again");
	const items = (body as { feedback?: FeedbackItem[] } | undefined)?.feedback;
	if (status !== 200 || !items)
		throw new Error("Couldn't load your feedback. Try again in a moment.");
	const lines = items.length
		? items.flatMap((item) => [
				`${item.id.slice(0, 8)}  ${item.createdAt.slice(0, 10)}  ${item.status.replace("_", " ")}${item.attachments.length ? `  ${item.attachments.length} file(s)` : ""}`,
				`  ${item.text.split("\n")[0]?.slice(0, 100) ?? ""}`,
				...item.replies.map(
					(reply) =>
						`  reply${reply.name ? ` from ${reply.name}` : ""}: ${reply.text.split("\n")[0]?.slice(0, 100) ?? ""}`,
				),
			])
		: ["You have not sent any feedback."];
	host.print({ feedback: items }, lines.join("\n"));
	return EXIT.success;
}
