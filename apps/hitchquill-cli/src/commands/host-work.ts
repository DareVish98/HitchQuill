import type { HitchQuillClient } from "@hitchquill/client";
import type { HitchQuillAgent } from "@hitchquill/sdk";

/**
 * What a command group in this folder needs from the CLI's entry point. The
 * entry point owns output, prompts, the daemon and the sign-in, so the groups
 * stay small and can be tested with a fake host.
 */
export type Flags = Record<string, string | boolean | string[]>;

export type WorkHost = {
	flags: Flags;
	env: NodeJS.ProcessEnv;
	workspace: string;
	/** True for --json and --jsonl: results are one structured record. */
	json: boolean;
	signal: AbortSignal;
	/** A result. Structured output with --json; `human` (or the JSON) otherwise. */
	out(value: unknown, human?: string): void;
	/** Asks a yes or no question on the terminal. False when nobody can answer. */
	confirm(question: string, yesByDefault?: boolean): Promise<boolean>;
	/** An error the entry point reports as a usage mistake. */
	usage(message: string): Error;
	/** Runs `use` with a started local daemon, and stops it after. */
	withClient<T>(
		use: (client: HitchQuillClient) => Promise<T>,
		options?: { workspace?: string },
	): Promise<T>;
	/** A client for the person's server (HITCHQUILL_API_URL and HITCHQUILL_API_TOKEN). */
	cloudAgent(): HitchQuillAgent;
	/** Starts a chat and follows it to the end. Resolves to the exit code. */
	runChat(
		client: HitchQuillClient,
		options: {
			sessionId: string;
			prompt: string;
			mode?: string;
			model?: string;
			reasoningEffort?: string;
			permissionMode?: "review" | "sandbox" | "unrestricted";
			runId?: string;
			/** For a chat that may be busy: take this after what it is doing. */
			delivery?: "after_run";
		},
	): Promise<{ exitCode: number; runId: string }>;
	/** Opens a link in the default browser. */
	openUrl(url: string): Promise<void>;
};

export const flagText = (value: Flags[string] | undefined) =>
	typeof value === "string" ? value : undefined;

export const flagValues = (value: Flags[string] | undefined): string[] =>
	Array.isArray(value) ? value : typeof value === "string" ? [value] : [];

/** A table of rows as aligned columns for a terminal. */
export function table(header: string[], rows: string[][]): string {
	const widths = header.map((title, column) =>
		Math.max(title.length, ...rows.map((row) => (row[column] ?? "").length)),
	);
	const line = (row: string[]) =>
		row
			.map((cell, column) => cell.padEnd(widths[column] ?? 0))
			.join("  ")
			.trimEnd();
	return [line(header), ...rows.map(line)].join("\n");
}
