import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { arch, homedir, platform, release } from "node:os";
import { resolve } from "node:path";
import {
	chatSupportLines,
	type SupportChat,
	scrubLine,
	supportDetails,
} from "@hitchquill/core/support";
import type { Session } from "@hitchquill/protocol";
import {
	type CommandHost,
	EXIT,
	releaseSwitchWords,
	textFlag,
} from "./host.js";

/** The app's version when built into it (hitchquill-app scripts/build.mjs). */
declare const HITCHQUILL_CLI_VERSION: string | undefined;
export const CLI_VERSION =
	typeof HITCHQUILL_CLI_VERSION === "string" ? HITCHQUILL_CLI_VERSION : "0.1.0";

/** Where the supervised daemon for this folder writes its log (see daemon.ts). */
export function daemonLogPath(
	workspace: string,
	env: NodeJS.ProcessEnv,
): string {
	const key = createHash("sha256")
		.update(resolve(workspace))
		.digest("hex")
		.slice(0, 20);
	return resolve(
		env.HITCHQUILL_STATE_HOME ?? homedir(),
		".hitchquill",
		"daemon",
		`${key}.log`,
	);
}

/** The last lines of a log file, credentials and the home folder removed. */
export async function tailLog(
	path: string,
	count: number,
	home: string,
	maxBytes = 64 * 1024,
): Promise<string[]> {
	const file = await open(path, "r").catch(() => undefined);
	if (!file) return [];
	try {
		const size = (await file.stat()).size;
		const length = Math.min(size, maxBytes);
		if (length === 0) return [];
		const buffer = Buffer.alloc(length);
		await file.read(buffer, 0, length, size - length);
		const lines = buffer.toString("utf8").split(/\r?\n/);
		if (size > length) lines.shift();
		return lines
			.filter((line) => line.trim())
			.slice(-count)
			.map((line) => scrubLine(line, home));
	} catch {
		return [];
	} finally {
		await file.close().catch(() => undefined);
	}
}

/** Puts text on the clipboard with whatever the system has. False when nothing did. */
export function copyWithSystemTool(text: string): Promise<boolean> {
	const candidates: Array<[string, string[]]> =
		process.platform === "darwin"
			? [["pbcopy", []]]
			: process.platform === "win32"
				? [["clip", []]]
				: [
						["wl-copy", []],
						["xclip", ["-selection", "clipboard"]],
						["xsel", ["--clipboard", "--input"]],
					];
	const attempt = (index: number): Promise<boolean> => {
		const candidate = candidates[index];
		if (!candidate) return Promise.resolve(false);
		return new Promise((done) => {
			const child = spawn(candidate[0], candidate[1], {
				stdio: ["pipe", "ignore", "ignore"],
			});
			child.on("error", () => done(attempt(index + 1)));
			child.on("close", (code) =>
				code === 0 ? done(true) : done(attempt(index + 1)),
			);
			child.stdin.on("error", () => undefined);
			child.stdin.end(text);
		});
	};
	return attempt(0);
}

type SupportClient = {
	getSession(id: string): Promise<Session | undefined>;
	listSessions(params: {
		limit: number;
		messageTail?: number;
		parentSessionId?: string;
	}): Promise<Session[]>;
};

/** The chat the person means: --chat, else the one updated last. */
async function chatLines(
	client: SupportClient,
	chatId: string | undefined,
	home: string,
	now: Date,
): Promise<{ id?: string; lines: string[]; missing?: string }> {
	let chat: Session | undefined;
	if (chatId) {
		chat = await client.getSession(chatId);
		if (!chat) return { lines: [], missing: chatId };
	} else {
		const all = await client.listSessions({ limit: 200, messageTail: 1 });
		chat = [...all].sort((a, b) =>
			(b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""),
		)[0];
		if (!chat) return { lines: [] };
	}
	const children = (
		(chat.contextMetadata as Record<string, unknown> | undefined)
			?.orchestrationParent === true
			? await client.listSessions({
					limit: 200,
					messageTail: 1,
					parentSessionId: chat.id,
				})
			: []
	) as SupportChat[];
	return {
		id: chat.id,
		lines: chatSupportLines(chat as unknown as SupportChat, {
			children,
			now,
			home,
		}),
	};
}

/**
 * The support report as text: the same lines as the app's "Copy details for
 * support" and "Copy Chat Details for Support". Never message text or titles;
 * credentials and the home folder are removed.
 */
export async function buildSupportReport(
	host: CommandHost,
): Promise<{ text: string; chatId?: string; daemon: string }> {
	const home = homedir();
	const now = (host.now ?? (() => new Date()))();
	const chatFlag = textFlag(host, "chat");
	let chat: { id?: string; lines: string[]; missing?: string } = { lines: [] };
	let daemon = "running";
	let failure: string | undefined;
	try {
		chat = await host.withClient((client) =>
			chatLines(client as unknown as SupportClient, chatFlag, home, now),
		);
	} catch (error) {
		daemon = "not reachable";
		failure = scrubLine(
			error instanceof Error ? error.message : String(error),
			home,
		);
	}
	if (chat.missing) throw new Error(`chat not found: ${chat.missing}`);
	const log = await tailLog(daemonLogPath(host.workspace, host.env), 40, home);
	const text = supportDetails({
		appVersion: CLI_VERSION,
		edition: "cli",
		platform: `${platform()} ${release()} ${arch()}, Node ${process.versions.node}`,
		readiness: {
			state: daemon,
			...(failure ? { message: failure } : {}),
		},
		log: failure ? [`Daemon: ${failure}`, ...log] : log,
		...(chat.lines.length ? { chat: chat.lines } : {}),
		now,
	});
	return { text, ...(chat.id ? { chatId: chat.id } : {}), daemon };
}

export async function supportCommand(
	host: CommandHost,
	rawArgs: string[],
): Promise<number> {
	releaseSwitchWords(host, rawArgs);
	const report = await buildSupportReport(host);
	const copied =
		host.flags["no-copy"] === true
			? false
			: await (host.copyToClipboard ?? copyWithSystemTool)(report.text);
	host.print(
		{
			report: report.text,
			chatId: report.chatId ?? null,
			daemon: report.daemon,
			copied,
		},
		`${report.text}\n\n${copied ? "Copied to the clipboard." : "Not copied (no clipboard tool found, or --no-copy); select and copy the text above."}`,
	);
	return EXIT.success;
}
