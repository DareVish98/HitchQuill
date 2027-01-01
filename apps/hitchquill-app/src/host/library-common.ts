/**
 * What every part of the Library's host shares: what an answer may carry
 * back to the page, the home folder's daemon, the team server, and plain
 * error words.
 */
import { homedir } from "node:os";
import type { HitchQuillClient } from "@hitchquill/client";
import { accountService } from "./account.js";
import { RequestError } from "./check.js";
import type { HostContext } from "./types.js";

/** The Library's sections, as the shell names them. */
export const SECTIONS = [
	"agents",
	"skills",
	"connectors",
	"canvases",
	"orchestrations",
	"memory",
	"usage",
	"activity",
	"scheduled",
	"signins",
	"history",
	"notifications",
	"scheduledSettings",
	"orchestrationSettings",
	"feedback",
	"settings",
] as const;
export type Section = (typeof SECTIONS)[number];

/** What an action answers: a note, the sections to redraw, messages for the
 * page as the shell's host would post them, and a screen to go to. */
export type Reply = {
	notice?: { text: string; tone: "ok" | "error" };
	refresh?: Section[];
	messages?: Array<Record<string, unknown>>;
	memoryCount?: number;
	signedIn?: boolean;
	open?: { route: string; arg?: Record<string, unknown> };
	/** A connector whose sign-in ends on a loopback address: the page asks
	 * for the address the person's browser landed on. */
	pasteSignIn?: string;
};

export const ok = (text: string, refresh: Section[] = []): Reply => ({
	notice: { text, tone: "ok" },
	refresh,
});

export const failed = (text: string, refresh: Section[] = []): Reply => ({
	notice: { text, tone: "error" },
	refresh,
});

export const redraw = (...refresh: Section[]): Reply => ({ refresh });

export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The home folder (chats that belong to no project): the Library's daemon. */
export async function homeFolder(context: HostContext): Promise<string> {
	const folders = await context.folders();
	return folders.find((folder) => folder.home)?.path ?? homedir();
}

export function homeClient(context: HostContext): Promise<HitchQuillClient> {
	return context.client();
}

/** The team's HitchQuill server, when this build has one (the account
 * service's configuration). Without one, Sign-ins and My feedback are left
 * out and nothing asks the person to sign in, as in the shell. */
export async function serverUrl(
	context: HostContext,
): Promise<string | undefined> {
	return (await accountService(context)).config().serverUrl || undefined;
}

/** "~/src/app" for a path under the home folder. */
export function tilde(path: string, home = homedir()): string {
	return path === home || path.startsWith(`${home}/`)
		? `~${path.slice(home.length)}`
		: path;
}

export function need<T>(value: T | undefined, what: string): T {
	if (value === undefined) throw new RequestError(`${what} is gone`);
	return value;
}
