import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { HitchQuillClient } from "@hitchquill/client";
import type { Message } from "@hitchquill/protocol";
import { findSkill } from "./skills.js";

export const CHAT_MODES = ["ask", "plan", "agent", "debug"] as const;

/** The same five choices the app's permission picker offers. */
export const PERMISSION_MODES = [
	{
		id: "review",
		label: "Review each action",
		detail: "ask before every edit, command and tool",
	},
	{
		id: "acceptEdits",
		label: "Accept edits",
		detail: "apply file edits; still ask before commands",
	},
	{
		id: "sandbox",
		label: "Auto-review / sandbox",
		detail: "run commands in the sandbox; ask when something leaves it",
	},
	{
		id: "allowlist",
		label: "Allowlist",
		detail: "run only commands you have already allowed",
	},
	{
		id: "unrestricted",
		label: "Unrestricted",
		detail: "run everything without asking",
	},
] as const;
export type PermissionModeId = (typeof PERMISSION_MODES)[number]["id"];

export const AMBER = "\u001b[33m";
export const RESET = "\u001b[0m";

export function isPermissionMode(value: string): value is PermissionModeId {
	return PERMISSION_MODES.some((mode) => mode.id === value);
}

/** Unrestricted is the one mode that deserves a warning colour. */
export function permissionTag(mode: string, color: boolean): string {
	const text = `perm:${mode}`;
	return mode === "unrestricted" && color ? `${AMBER}${text}${RESET}` : text;
}

export type Attachment = { path: string; content: string; reason: string };

/** The part of the TUI's state these commands read and change. */
export type ChatCommandState = {
	sessionId: string;
	mode: string;
	permissionMode?: string;
	transcript: string[];
	attachments?: Attachment[];
};

export type UserTurn = { number: number; id: string; text: string };

/** The user's messages, oldest first, numbered from 1: what `/rewind` offers. */
export function userTurns(messages: readonly Message[]): UserTurn[] {
	return messages
		.filter((message) => message.role === "user")
		.map((message, index) => ({
			number: index + 1,
			id: message.id,
			text: message.content.replace(/\s+/g, " ").trim(),
		}));
}

const clip = (text: string, length = 70) =>
	text.length > length ? `${text.slice(0, length - 1)}…` : text;

export function describeTurns(turns: readonly UserTurn[]): string[] {
	return turns.slice(-15).map((turn) => `  ${turn.number}. ${clip(turn.text)}`);
}

/** What the transcript shows after the chat is rewound or re-opened. */
export function transcriptOf(messages: readonly Message[]): string[] {
	const lines: string[] = [];
	for (const message of messages) {
		if (message.role === "user") lines.push(`you: ${message.content}`);
		else if (message.role === "assistant")
			lines.push(`assistant: ${message.content}`);
	}
	return lines;
}

export type RewindOutcome = {
	sessionId: string;
	removedMessages: number;
	restoredFiles: string[];
};

/** Rewind to just before the Nth user message. Chat only unless `restoreCode`. */
export async function rewindToTurn(
	client: HitchQuillClient,
	sessionId: string,
	turn: number,
	restoreCode: boolean,
): Promise<RewindOutcome> {
	const session = await client.getSession(sessionId);
	const turns = userTurns(session?.messages ?? []);
	const target = turns.find((candidate) => candidate.number === turn);
	if (!target)
		throw new Error(
			turns.length
				? `no message ${turn}; choose 1 to ${turns.length}`
				: "this chat has no messages to rewind",
		);
	return client.rewindSession({
		sessionId,
		toMessageId: target.id,
		restoreCode,
	});
}

const sizeLimit = 1_000_000;

/** Reads a file for `/attach`, inside the workspace and no larger than the
 * limit the `@file` mention uses. */
export async function readAttachment(
	workspace: string,
	file: string,
): Promise<Attachment> {
	const root = resolve(workspace);
	const path = resolve(root, file);
	const info = await stat(path).catch(() => undefined);
	if (!info?.isFile()) throw new Error(`not a file: ${file}`);
	if (info.size > sizeLimit)
		throw new Error(`${file} is larger than ${sizeLimit / 1_000_000} MB`);
	return {
		path: path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path,
		content: await readFile(path, "utf8"),
		reason: "tui-attach",
	};
}

/** Handles the chat commands that act on the session. Returns false for a
 * command it does not own, so the TUI falls back to its own list. */
export async function chatSlash(
	command: string,
	args: string[],
	state: ChatCommandState,
	client: HitchQuillClient,
	workspace: string,
): Promise<boolean> {
	const say = (...lines: string[]) => state.transcript.push(...lines);
	try {
		if (command === "/rewind") {
			const session = await client.getSession(state.sessionId);
			const turns = userTurns(session?.messages ?? []);
			const files = args.includes("--files") || args[0] === "files";
			if (files) {
				const id = args.find((item) => item !== "--files" && item !== "files");
				if (!id) {
					const checkpoints = await client.listCheckpoints();
					say(
						...(checkpoints.length
							? checkpoints
									.slice(-10)
									.map(
										(item) =>
											`  ${item.id}  ${item.paths.length} file${item.paths.length === 1 ? "" : "s"}`,
									)
							: ["no checkpoints"]),
						"restore files only: /rewind files CHECKPOINT_ID",
					);
				} else {
					const restored = await client.restoreCheckpoint({ checkpointId: id });
					say(
						`restored ${restored.paths.length} file${restored.paths.length === 1 ? "" : "s"} from ${id}`,
					);
				}
				return true;
			}
			const number = Number(args.find((item) => /^\d+$/.test(item)));
			if (!number) {
				say(
					...(turns.length
						? [
								"rewind to just before a message:",
								...describeTurns(turns),
								"/rewind N          chat only",
								"/rewind N --code   chat and the files those turns changed",
								"/rewind files [ID] restore a checkpoint's files only",
							]
						: ["nothing to rewind yet"]),
				);
				return true;
			}
			const result = await rewindToTurn(
				client,
				state.sessionId,
				number,
				args.includes("--code"),
			);
			const after = await client.getSession(state.sessionId);
			state.transcript.splice(
				0,
				state.transcript.length,
				...transcriptOf(after?.messages ?? []),
			);
			say(
				`rewound ${result.removedMessages} message${result.removedMessages === 1 ? "" : "s"}${
					result.restoredFiles.length
						? ` and restored ${result.restoredFiles.length} file${result.restoredFiles.length === 1 ? "" : "s"}`
						: ""
				}`,
			);
		} else if (command === "/fork") {
			const title = args.join(" ").trim() || undefined;
			const forked = await client.forkSession({
				sessionId: state.sessionId,
				...(title ? { title } : {}),
			});
			state.sessionId = forked.id;
			say(`forked; now in ${forked.id}`);
		} else if (
			command === "/compact" &&
			(args.length === 0 || args[0] === "now")
		) {
			const result = await client.compactSession(state.sessionId);
			say(
				`compacted: ${result.beforeTokens} → ${result.afterTokens} tokens (undo: /compact rollback ${result.compactionId})`,
			);
		} else if (command === "/mode") {
			const wanted = args[0]?.toLowerCase();
			if (!wanted) say(`mode: ${state.mode} (${CHAT_MODES.join(", ")})`);
			else if ((CHAT_MODES as readonly string[]).includes(wanted)) {
				state.mode = wanted;
				say(`mode: ${wanted}`);
			} else say(`unknown mode "${wanted}"; choose ${CHAT_MODES.join(", ")}`);
		} else if (command === "/perm") {
			const wanted = args[0];
			if (wanted === "grants") {
				const policy = await client.getCommandPolicy();
				say(
					policy.grants.length
						? `allowed commands: ${policy.grants.map((grant) => grant.commandPattern).join(", ")}`
						: "no commands are allowed yet",
				);
			} else if (!wanted) {
				const current = state.permissionMode ?? "review";
				say(
					`permission mode: ${current}`,
					...PERMISSION_MODES.map(
						(mode) =>
							`  ${mode.id === current ? "*" : " "} ${mode.id.padEnd(13)} ${mode.detail}`,
					),
					"/perm MODE to change; /perm grants lists the allowlist",
				);
			} else if (isPermissionMode(wanted)) {
				state.permissionMode = wanted;
				// Runs already going pick it up; a chat with no run yet reads it from
				// the next prompt, so a refusal here is not an error.
				await client
					.setSessionPermissionMode(state.sessionId, wanted)
					.catch(() => undefined);
				say(
					wanted === "unrestricted"
						? "permission mode: unrestricted — commands and edits run without asking"
						: `permission mode: ${wanted}`,
				);
			} else
				say(
					`unknown permission mode "${wanted}"; choose ${PERMISSION_MODES.map((mode) => mode.id).join(", ")}`,
				);
		} else if (command === "/attach") {
			const file = args.join(" ").trim();
			if (!file) say("usage: /attach FILE");
			else {
				const attachment = await readAttachment(workspace, file);
				state.attachments = [
					...(state.attachments ?? []).filter(
						(item) => item.path !== attachment.path,
					),
					attachment,
				];
				say(`attached ${attachment.path} to your next message`);
			}
		} else if (command === "/skill") {
			const { skills } = await client.listSkills();
			const name = args.join(" ").trim();
			if (!name)
				say(
					...(skills.length
						? skills.map(
								(skill) =>
									`  ${skill.id}  ${skill.status === "ready" ? "" : `(${skill.status}) `}${skill.name}`,
							)
						: ["no skills installed"]),
					"/skill NAME attaches a skill to your next message",
				);
			else {
				const skill = findSkill(skills, name);
				if (!skill.enabled || !skill.trusted)
					throw new Error(
						`${skill.name} is ${skill.enabled ? "not trusted" : "off"}; run: hqai skills enable ${skill.id}${skill.enabled ? "" : " --trust"}`,
					);
				const read = await client.readSkill({ id: skill.id });
				state.attachments = [
					...(state.attachments ?? []).filter(
						(item) => item.reason !== `skill:${skill.id}`,
					),
					{
						path: read.path,
						content: read.content,
						reason: `skill:${skill.id}`,
					},
				];
				say(`attached skill ${read.name} to your next message`);
			}
		} else return false;
	} catch (error) {
		say(
			`${command}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	return true;
}
