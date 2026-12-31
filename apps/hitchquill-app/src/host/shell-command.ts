// The `hqai` command for this app, like HitchQuill Code's: the CLI ships in
// the app (dist/cli/hqai, scripts/bundle-cli.mjs), and a small shim in
// ~/.local/bin runs it. Both apps write the same shim, which runs the
// HitchQuill app's copy first and HitchQuill Code's when the app is not
// installed (packages/core/src/shell-command.ts).
import { join } from "node:path";
import {
	installShim,
	pathAdvice,
	removeOldNpmCli,
	type ShimResult,
} from "@hitchquill/core/shell-command";

export interface CommandReport {
	result: ShimResult;
	/** The npm installs that were taken away. */
	removed: string[];
	/** What to tell the person: a sentence, never empty. */
	message: string;
	tone: "info" | "warning";
}

/** This app's bundled launcher, from the app's Resources/app folder. */
export function bundledLauncher(appPath: string): string {
	return join(appPath, "dist", "cli", "hqai");
}

/** Writes (or repairs) the command, and says how it went. */
export async function installCommand(appPath: string): Promise<CommandReport> {
	const npm = await removeOldNpmCli();
	const result = await installShim({ cli: bundledLauncher(appPath) });
	return { result, removed: npm.removed, ...describe(result) };
}

export function describe(
	result: ShimResult,
	home?: string,
): Pick<CommandReport, "message" | "tone"> {
	if (result.status === "unavailable")
		return {
			message: `${result.detail ?? "The hqai command is not available."} Update HitchQuill and try again.`,
			tone: "warning",
		};
	if (result.status === "foreign")
		return {
			message: `${result.detail ?? result.path} No HitchQuill app created it, so it was left alone. Remove it, then try again.`,
			tone: "warning",
		};
	if (result.status === "error")
		return {
			message: `Couldn't create the hqai command in ${result.path}: ${result.detail ?? "unknown error"}`,
			tone: "warning",
		};
	const advice = pathAdvice(result, home);
	if (advice) return { message: advice, tone: "info" };
	return {
		message:
			result.status === "current"
				? "The hqai command is already set up. Open a new terminal tab and run: hqai"
				: "Installed. Open a new terminal tab and run: hqai",
		tone: "info",
	};
}

/**
 * At every start of an installed app: makes `hqai` run a bundled CLI, so it
 * is right on first launch and after an update moved or replaced the app.
 * Never throws, and never for a development build (it must not point the
 * person's command at a checkout).
 */
export async function keepCommandCurrent(options: {
	appPath: string;
	packaged: boolean;
	platform?: NodeJS.Platform;
	log: (message: string) => void;
}): Promise<CommandReport | undefined> {
	if (!options.packaged || (options.platform ?? process.platform) !== "darwin")
		return undefined;
	try {
		const report = await installCommand(options.appPath);
		for (const root of report.removed)
			options.log(`[hqai] removed the old npm install ${root}`);
		options.log(`[hqai] ${report.result.status} ${report.result.path}`);
		return report;
	} catch (error) {
		options.log(
			`[hqai] ${error instanceof Error ? error.message : String(error)}`,
		);
		return undefined;
	}
}
