import type { HitchQuillClient } from "@hitchquill/client";
import { secureApiUrl } from "../safety.js";

/**
 * What the usage / auto / effort / support / feedback commands need from the
 * CLI. index.ts builds one; tests build their own, so none of these commands
 * has to start a daemon or print to the real terminal to be tested.
 */
export type CommandHost = {
	flags: Record<string, string | boolean | string[]>;
	env: NodeJS.ProcessEnv;
	workspace: string;
	json: boolean;
	signal: AbortSignal;
	/** Prints `data` for --json/--jsonl and `text` for a person. */
	print(data: unknown, text: string): void;
	/** A mistake in how the command was typed (exit code 2). */
	usageError(message: string): Error;
	/** Starts (or reuses) the daemon for the call, and stops it after. */
	withClient<T>(fn: (client: HitchQuillClient) => Promise<T>): Promise<T>;
	/** Test seam; defaults to the global fetch. */
	fetch?: typeof fetch;
	/** Test seam for copying to the clipboard. */
	copyToClipboard?: (text: string) => Promise<boolean>;
	now?: () => Date;
};

export const EXIT = { success: 0, failure: 1, unavailable: 4 } as const;

/** Flags that take no value. The argument parser lets them swallow the next word. */
const SWITCHES = [
	"json",
	"jsonl",
	"quiet",
	"month",
	"day",
	"check",
	"full",
	"copy",
	"no-copy",
	"dry-run",
	"on",
	"off",
	"reset",
	"list",
];

/**
 * `hqai feedback --json "message"` would otherwise read the message as the
 * value of --json. Switches that took a word hand it back, in front.
 */
export function releaseSwitchWords(
	host: CommandHost,
	args: string[],
): string[] {
	const handed: string[] = [];
	for (const name of SWITCHES) {
		const value = host.flags[name];
		if (typeof value === "string") {
			handed.push(value);
			host.flags[name] = true;
		} else if (Array.isArray(value)) {
			handed.push(...value);
			host.flags[name] = true;
		}
	}
	return [...handed, ...args];
}

export function textFlag(host: CommandHost, name: string): string | undefined {
	const value = host.flags[name];
	return typeof value === "string" ? value : undefined;
}

export function listFlag(host: CommandHost, name: string): string[] {
	const value = host.flags[name];
	if (Array.isArray(value)) return value;
	return typeof value === "string" ? [value] : [];
}

/** The control plane the person's API token belongs to. */
export function serverAccess(host: CommandHost): {
	baseUrl: string;
	token: string;
} {
	const url = host.env.HITCHQUILL_API_URL;
	const token = host.env.HITCHQUILL_API_TOKEN;
	if (!url || !token)
		throw new Error(
			"HITCHQUILL_API_URL and HITCHQUILL_API_TOKEN are required to reach the HitchQuill server",
		);
	return { baseUrl: secureApiUrl(url).replace(/\/+$/, ""), token };
}

export async function serverRequest(
	host: CommandHost,
	path: string,
	init: { method?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<{ status: number; body: unknown }> {
	const { baseUrl, token } = serverAccess(host);
	const response = await (host.fetch ?? fetch)(`${baseUrl}${path}`, {
		method: init.method ?? "GET",
		headers: {
			authorization: `Bearer ${token}`,
			accept: "application/json",
			...(init.body === undefined
				? {}
				: { "content-type": "application/json" }),
		},
		...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
		redirect: "manual",
		signal: AbortSignal.any([
			host.signal,
			AbortSignal.timeout(init.timeoutMs ?? 15_000),
		]),
	});
	const body = await response.json().catch(() => undefined);
	return { status: response.status, body };
}
