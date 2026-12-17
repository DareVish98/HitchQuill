import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	constants,
	createWriteStream,
	existsSync,
	readFileSync,
} from "node:fs";
import {
	access,
	mkdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import {
	compareSemver,
	installableVersions,
	isNewerSemver,
	type SignedUpdateManifest,
	type SignedUpdateVersionIndex,
	selectUpdateDecision,
	type TrustedUpdateKey,
	type UpdateArtifact,
	verifyUpdateArtifact,
	verifyUpdateManifest,
	verifyUpdateVersionIndex,
} from "@hitchquill/core/update";
import * as vscode from "vscode";
import { artifactServerUrl, serverConfigured } from "./artifacts";
import {
	showModalInformation,
	showModalWarning,
	showQuickPick,
} from "./dialogs";
import { downloadInOtherWindow, SharedUpdateState } from "./updateState";
import { runningTerminalCommands } from "./updateTerminals";

const execFileAsync = promisify(execFile);

/** Whether an unpacked Mac app has what it needs to start: its executable,
 * Info.plist and the Electron framework. A bundle missing any of them must
 * never replace the installed app. */
export async function macBundleComplete(bundlePath: string): Promise<boolean> {
	const name = path.basename(bundlePath, ".app");
	for (const [relative, directory] of [
		[`Contents/MacOS/${name}`, false],
		["Contents/Info.plist", false],
		["Contents/Frameworks/Electron Framework.framework", true],
	] as const) {
		const info = await stat(path.join(bundlePath, relative)).catch(
			() => undefined,
		);
		if (!info || (directory ? !info.isDirectory() : !info.isFile()))
			return false;
	}
	return true;
}

type Channel = "stable" | "beta" | "nightly";
type Manifest = SignedUpdateManifest;
type Artifact = UpdateArtifact;
type TrustedKey = TrustedUpdateKey;

/** Whether version `a` is newer than `b`, by the rules the update decision
 * uses, so a beta is older than its own release. */
/**
 * Where updates come from: `hitchquill.updates.endpoint`, or unset, the server
 * HitchQuill signs in to. `github:owner/repo` reads the signed files straight from
 * that repository's GitHub releases, so an install with no server still
 * updates. Empty when there is neither: the app then never checks.
 */
export function updateEndpoint(
	configured: string,
	hasServer: boolean = serverConfigured(),
): string {
	const value = configured.trim();
	if (/^github:[\w.-]+\/[\w.-]+$/.test(value)) return value;
	// No update address and no server: there is nowhere to ask.
	if (!value && !hasServer) return "";
	return (value || artifactServerUrl()).replace(/\/+$/, "");
}

/** The address of a channel manifest, its list of versions, or one kept version. */
export function updateUrl(
	endpoint: string,
	channel: string,
	which: { versions?: boolean; version?: string } = {},
): string {
	const github = /^github:(.+)$/.exec(endpoint);
	if (github) {
		const base = `https://github.com/${github[1]}/releases/download/channels`;
		if (which.version)
			return `${base}/archive-${encodeURIComponent(which.version)}.json`;
		if (which.versions) return `${base}/index-${channel}.json`;
		return `${base}/${channel}.json`;
	}
	if (which.version)
		return `${endpoint}/v1/updates/${channel}/versions/${encodeURIComponent(which.version)}`;
	if (which.versions) return `${endpoint}/v1/updates/${channel}/versions`;
	return `${endpoint}/v1/updates/${channel}`;
}

function isNewerVersion(a: string, b: string): boolean {
	return isNewerSemver(a, b);
}

const LAST_CHECK_KEY = "hitchquill.update.lastCheck";
const NOTIFIED_KEY = "hitchquill.update.notifiedVersion";
const SEQUENCE_KEY = "hitchquill.update.sequence";
const INSTALLER_KEY = "hitchquill.update.currentInstaller";
const PREVIOUS_INSTALLER_KEY = "hitchquill.update.previousInstaller";
const DOWNLOADING_KEY = "hitchquill.update.downloading";
/** A downloaded build being unpacked (the app is 875 MB: it takes a while), by
 * which window. Until it is done there is nothing to restart into. */
const PREPARING_KEY = "hitchquill.update.preparing";
/** An unpack does not take this long; a record older than that is a window that
 * quit part way. */
const PREPARING_STALE_MS = 120_000;
/** The newest version that was already out when the person chose an older one
 * ("Install a different version"). Anything up to it is not announced again;
 * something newer is. */
const HELD_KEY = "hitchquill.update.heldAt";

/** What the last check found, so the status bar and its dialog can say so
 * without asking the server again. "held" is a newer version that exists but
 * that the person chose not to have (they went back to an older one). */
type LastCheck = {
	at: string;
	status: "up-to-date" | "available" | "held" | "failed";
	latest?: string;
	notesUrl?: string;
	problem?: string;
};

export class HitchQuillUpdateService implements vscode.Disposable {
	private timer: NodeJS.Timeout | undefined;
	private statusItem: vscode.StatusBarItem | undefined;
	/** The check came from the card, which shows the answer itself: no banner
	 * (it would open behind the card). Failures still say so. */
	private quiet = false;
	private checking = false;
	private readonly stagingByZip = new Map<
		string,
		Promise<string | undefined>
	>();
	private offeredStaged = false;
	/** The version this window is unpacking right now. */
	private preparing: string | undefined;
	private checkInFlight: Promise<void> | undefined;
	/** Set while a build is downloading, so the status bar can say so. */
	private downloading: { version: string; percent: number } | undefined;
	private readonly installationId: string;
	/** Tells this window's download from another window's in the shared state. */
	private readonly windowId = randomUUID();
	/** What the updater knows, shared by every window (see updateState.ts). */
	private readonly state: SharedUpdateState;
	private lastProgressWrite = 0;

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly output: vscode.LogOutputChannel,
	) {
		this.installationId =
			context.globalState.get<string>("hitchquill.update.installationId") ??
			randomUUID();
		void context.globalState.update(
			"hitchquill.update.installationId",
			this.installationId,
		);
		this.state = new SharedUpdateState(
			path.join(context.globalStorageUri.fsPath, "update-state.json"),
			// What earlier versions kept in globalState, taken over once.
			() => ({
				[LAST_CHECK_KEY]: context.globalState.get(LAST_CHECK_KEY),
				[NOTIFIED_KEY]: context.globalState.get(NOTIFIED_KEY),
				[SEQUENCE_KEY]: context.globalState.get(SEQUENCE_KEY),
				[INSTALLER_KEY]: context.globalState.get(INSTALLER_KEY),
				[PREVIOUS_INSTALLER_KEY]: context.globalState.get(
					PREVIOUS_INSTALLER_KEY,
				),
			}),
			() => this.renderStatus(),
		);
	}

	start(): void {
		this.statusItem = vscode.window.createStatusBarItem(
			"hitchquill.version",
			vscode.StatusBarAlignment.Right,
			90,
		);
		this.statusItem.name = "HitchQuill: version";
		// A click opens the card (the editor's own "show the tooltip" command); the card has the
		// actions: check now, restart to update, release notes, update settings.
		this.statusItem.command = "statusBar.entry.showTooltip";
		this.renderStatus();
		// Another window can check, download or finish an update at any time: read
		// what it wrote now, and again every few seconds, so every window says the
		// same thing.
		void this.state.refresh().catch(() => undefined);
		const follow = setInterval(
			() => void this.state.refresh().catch(() => undefined),
			4_000,
		);
		follow.unref();
		const minutes = Math.max(
			5,
			vscode.workspace
				.getConfiguration("hitchquill.updates")
				.get<number>("checkIntervalMinutes", 10),
		);
		this.timer = setInterval(
			() => void this.check(false),
			minutes * 60 * 1_000,
		);
		this.timer.unref();
		setTimeout(() => void this.check(false), 30_000).unref();
		// A build downloaded earlier and never installed (the app was quit instead
		// of restarted): ask again at launch, once, without waiting for the network.
		setTimeout(() => void this.offerStagedAtLaunch(), 8_000).unref();
	}

	private async offerStagedAtLaunch(): Promise<void> {
		await this.state.refresh().catch(() => undefined);
		const staged = this.stagedUpdate();
		if (
			this.offeredStaged ||
			this.downloading ||
			this.downloadingElsewhere() ||
			!staged ||
			process.platform !== "darwin"
		)
			return;
		this.offeredStaged = true;
		// Windows restored together all find the same build waiting: the first
		// asks (the parent process is the same for every window of one launch).
		if (
			!(await this.state.claim(
				"hitchquill.update.launchOffer",
				`${process.ppid}:${staged.version}`,
			))
		)
			return;
		try {
			await this.offerMacRestart(staged.version, staged.path);
		} catch (error) {
			this.output.warn(`Staged update offer failed: ${String(error)}`);
		}
	}

	/**
	 * The card's "Check for updates". The status bar text follows a check, but a
	 * card that is already open keeps the content it was shown with: it kept
	 * saying "Up to date" beside "1.2.23 available", with no download button.
	 * When the check changed what it found, show the card again so it reads and
	 * offers the new state.
	 */
	async checkFromCard(): Promise<void> {
		const before = this.lastCheck();
		await this.check(true, false, true);
		const after = this.lastCheck();
		if (before?.status === after?.status && before?.latest === after?.latest)
			return;
		await Promise.resolve(
			vscode.commands.executeCommand("statusBar.entry.showTooltip"),
		).catch(() => undefined);
	}

	/** `install`: the person already chose this update (the card's "Update to
	 * X"), so download it now instead of announcing it and asking again. */
	async check(manual = true, install = false, quiet = false): Promise<void> {
		// One at a time: clicking again while a check or a download is running must
		// not start a second one (two downloads would write the same file).
		const busy = this.downloading ?? this.downloadingElsewhere();
		if (busy) {
			// From the card, which already says "Downloading X: n%", a message would
			// open behind it and look like the click did nothing.
			if (manual && !quiet && !install)
				void vscode.window.showInformationMessage(
					`HitchQuill Code ${busy.version} is downloading (${busy.percent}%)${this.downloading ? "" : " in another window"}.`,
				);
			return;
		}
		if (this.checkInFlight) {
			// A plain check already running answers a plain check. "Update to X" is
			// a request to download: it waits for the check (briefly: a check only
			// waits on the network now) and then goes on, never returns with nothing.
			if (!install) return this.checkInFlight;
			await Promise.race([
				this.checkInFlight.catch(() => undefined),
				new Promise((resolve) => setTimeout(resolve, 15_000)),
			]);
			if (this.checkInFlight && !install) return this.checkInFlight;
		}
		// "Update to X" is also from the card: nothing newer is then answered in the card.
		this.quiet = quiet || install;
		this.checkInFlight = this.checkOnce(manual, install).finally(() => {
			this.checkInFlight = undefined;
		});
		return this.checkInFlight;
	}

	/** What is being unpacked, here or in another window, if anything. */
	private preparingNow(): { version: string; here: boolean } | undefined {
		if (this.preparing) return { version: this.preparing, here: true };
		const record = this.state.get<{
			version: string;
			windowId?: string;
			at?: number;
		}>(PREPARING_KEY);
		return downloadInOtherWindow(
			record,
			this.windowId,
			Date.now(),
			PREPARING_STALE_MS,
		) && record
			? { version: record.version, here: false }
			: undefined;
	}

	/** A download another window is running, if one is. */
	private downloadingElsewhere():
		| { version: string; percent: number }
		| undefined {
		const record = this.state.get<{
			version: string;
			percent: number;
			windowId?: string;
			at?: number;
		}>(DOWNLOADING_KEY);
		return downloadInOtherWindow(record, this.windowId) ? record : undefined;
	}

	private async checkOnce(manual: boolean, install = false): Promise<void> {
		this.checking = true;
		this.renderStatus();
		try {
			// What the other windows have found or downloaded since the last look.
			await this.state.refresh().catch(() => undefined);
			await this.runCheck(manual, install);
		} finally {
			this.checking = false;
			this.renderStatus();
		}
	}

	/** A build that was downloaded and verified but not installed yet (the person
	 * chose Later, or dismissed the question): it is newer than what runs. */
	private stagedUpdate(): { version: string; path: string } | undefined {
		const staged = this.state.get<{
			version: string;
			path: string;
		}>(INSTALLER_KEY);
		if (!staged || !existsSync(staged.path)) return undefined;
		return isNewerVersion(staged.version, this.currentVersion())
			? staged
			: undefined;
	}

	/** What the last check found, as it stands now: "1.0.6 is available" written
	 * before an update to 1.0.6 is no longer true once 1.0.6 is what runs. */
	private lastCheck(): LastCheck | undefined {
		const last = this.state.get<LastCheck>(LAST_CHECK_KEY);
		if (
			(last?.status === "available" || last?.status === "held") &&
			!(last.latest && isNewerVersion(last.latest, this.currentVersion()))
		)
			return { at: last.at, status: "up-to-date" };
		return last;
	}

	private async runCheck(manual: boolean, install = false): Promise<void> {
		const config = vscode.workspace.getConfiguration("hitchquill.updates");
		if (!config.get<boolean>("enabled", true) && !manual) return;
		// Unset (earlier builds wrote "" into everyone's settings) means the
		// organization's control plane, the same host HitchQuill signs in to, or
		// with no server, no checks at all.
		const endpoint = updateEndpoint(config.get<string>("endpoint", ""));
		const channel = config.get<Channel>("channel", "stable");
		if (!endpoint) {
			if (manual)
				void vscode.window.showInformationMessage(
					"This install has no update source. Download new versions from the HitchQuill releases page, or set hitchquill.updates.endpoint.",
				);
			return;
		}
		if (this.trustedKeys().length === 0) {
			if (manual)
				void vscode.window.showWarningMessage(
					"This build has no update signing key, so it can't verify updates. Reinstall the latest release.",
				);
			return;
		}
		try {
			const response = await fetch(updateUrl(endpoint, channel), {
				headers: { Accept: "application/json" },
				signal: AbortSignal.timeout(20_000),
			});
			if (!response.ok)
				throw new Error(`update endpoint returned HTTP ${response.status}`);
			const manifest = (await response.json()) as Manifest;
			this.verifyManifest(manifest, channel);
			const currentVersion = this.context.extension.packageJSON
				.version as string;
			const currentSequence = this.state.get<number>(SEQUENCE_KEY, 0);
			const decision = selectUpdateDecision(manifest, {
				currentVersion,
				currentSequence,
				installationId: this.installationId,
			});
			if (decision.kind === "none") {
				// Downloaded earlier and not installed yet: that is not "up to date",
				// it is waiting for a restart. Ask again.
				const staged = this.stagedUpdate();
				if (staged && process.platform === "darwin") {
					this.renderStatus();
					if (manual && !this.quiet) {
						this.checking = false;
						this.renderStatus();
						await this.offerMacRestart(staged.version, staged.path);
					}
					return;
				}
				await this.remember({
					at: new Date().toISOString(),
					status: "up-to-date",
				});
				if (manual && !this.quiet)
					void vscode.window.showInformationMessage(
						"HitchQuill Code is up to date for this rollout.",
					);
				return;
			}
			const artifact = manifest.artifacts.find(
				(item) =>
					item.component === "hitchquill-code" &&
					item.platform === process.platform &&
					item.architecture === process.arch,
			);
			if (!artifact)
				throw new Error("no update artifact matches this operating system");
			// The person went back to an older version on purpose: a newer one that
			// was already out then is theirs to ask for, not something to announce
			// every ten minutes. A revoked install or a rollback is not that.
			const held = this.state.get<string>(HELD_KEY);
			if (
				decision.kind === "upgrade" &&
				!manual &&
				held &&
				compareSemver(manifest.version, held) <= 0
			) {
				await this.remember({
					at: new Date().toISOString(),
					status: "held",
					latest: manifest.version,
					notesUrl: manifest.releaseNotesUrl,
				});
				return;
			}
			await this.remember({
				at: new Date().toISOString(),
				status: "available",
				latest: manifest.version,
				notesUrl: manifest.releaseNotesUrl,
			});
			// An automatic check runs every few minutes: announce a version once. The
			// status bar keeps showing it, and a manual check always asks again.
			if (manual) await this.state.update(NOTIFIED_KEY, manifest.version);
			else if (!(await this.state.claim(NOTIFIED_KEY, manifest.version)))
				return;
			if (install) {
				this.checking = false;
				this.renderStatus();
				await this.download(manifest, artifact);
				return;
			}
			if (this.quiet) return;
			const urgent = decision.kind === "replace-revoked";
			const rollingBack = decision.kind === "rollback";
			const message = urgent
				? `HitchQuill ${currentVersion} was revoked. Verified replacement ${manifest.version} is available.`
				: rollingBack
					? `A verified rollback to HitchQuill Code ${manifest.version} is available: ${decision.reason}`
					: `HitchQuill Code ${manifest.version} is available (${channel}).`;
			this.checking = false;
			this.renderStatus();
			// Not awaited. The check is over once it has said so; a toast that slid
			// into the notification center is never answered, and waiting for it kept
			// this check "in flight" for good, so the card's "Update to X" found a
			// check running and silently did nothing.
			void this.announce(manifest, artifact, message, urgent || rollingBack);
		} catch (error) {
			this.output.warn(`Update check failed: ${String(error)}`);
			await this.remember({
				at: new Date().toISOString(),
				status: "failed",
				problem: error instanceof Error ? error.message : String(error),
			});
			if (manual)
				void vscode.window.showErrorMessage(
					`HitchQuill update check failed: ${String(error)}`,
				);
			await this.telemetry("check-failed", undefined, String(error));
		}
	}

	/** The toast that says a version is out, and what its buttons do. Runs on its
	 * own, apart from the check that found the version. */
	private async announce(
		manifest: Manifest,
		artifact: Artifact,
		message: string,
		warning: boolean,
	): Promise<void> {
		try {
			const action = await (warning
				? vscode.window.showWarningMessage
				: vscode.window.showInformationMessage)(
				message,
				"View Notes",
				"Download",
			);
			if (action === "View Notes")
				await vscode.env.openExternal(
					vscode.Uri.parse(manifest.releaseNotesUrl),
				);
			if (action === "Download") await this.download(manifest, artifact);
		} catch (error) {
			this.output.warn(`Update announcement failed: ${String(error)}`);
		}
	}

	/** The person clicked Download: a failure is theirs to know about even
	 * on an automatic check, and it is a download failure, not a failed
	 * check. */
	private async download(
		manifest: Manifest,
		artifact: Artifact,
	): Promise<void> {
		const elsewhere = this.downloadingElsewhere();
		if (elsewhere) {
			void vscode.window.showInformationMessage(
				`HitchQuill Code ${elsewhere.version} is already downloading in another window (${elsewhere.percent}%).`,
			);
			return;
		}
		try {
			await this.stage(manifest, artifact);
		} catch (error) {
			this.output.warn(`Update download failed: ${String(error)}`);
			await this.telemetry("download-failed", undefined, String(error));
			const retry = await vscode.window.showErrorMessage(
				`HitchQuill update download failed: ${error instanceof Error ? error.message : String(error)}`,
				"Retry",
			);
			if (retry === "Retry") await this.download(manifest, artifact);
		}
	}

	/**
	 * Unpacks the downloaded zip next to itself, once. The "Restart now" prompt
	 * stays open with the unpacked app waiting to be installed, so a second
	 * request (the card's "Restart to update" link) used to delete it and unpack
	 * again underneath that prompt; when the delete failed halfway, the prompt
	 * then installed a half-deleted app over the working one. Now a request
	 * waits for the one in progress, and reuses a finished unpacking.
	 */
	private stageMacApp(
		zip: string,
		bundle: string,
		version: string,
	): Promise<string | undefined> {
		const pending = this.stagingByZip.get(zip);
		if (pending) return pending;
		const run = (async () => {
			let staging = path.join(path.dirname(zip), "app");
			const name = path.basename(bundle);
			if (
				(await macBundleComplete(path.join(staging, name))) &&
				(await stat(path.join(staging, ".extracted")).catch(() => undefined))
			)
				return path.join(staging, name);
			// Say so while it unpacks: the card and status bar show a spinner, not a
			// restart that cannot work yet.
			this.preparing = version;
			await this.state
				.update(PREPARING_KEY, {
					version,
					windowId: this.windowId,
					at: Date.now(),
				})
				.catch(() => undefined);
			this.renderStatus();
			try {
				// Not fs.rm: inside the app Electron treats node_modules.asar as an
				// archive it cannot delete, so rm left it behind and failed with
				// ENOTEMPTY. When even rm cannot clear an old folder, unpack beside it
				// rather than give up.
				try {
					await execFileAsync("/bin/rm", ["-rf", staging]);
				} catch (error) {
					this.output.warn(`Could not clear ${staging}: ${String(error)}`);
					staging = path.join(path.dirname(zip), `app-${Date.now()}`);
				}
				await execFileAsync("ditto", ["-x", "-k", zip, staging]);
				const fresh = path.join(staging, name);
				if (!(await macBundleComplete(fresh))) return undefined;
				await writeFile(
					path.join(staging, ".extracted"),
					new Date().toISOString(),
				);
				return fresh;
			} finally {
				this.preparing = undefined;
				await this.state
					.update(PREPARING_KEY, undefined)
					.catch(() => undefined);
				this.renderStatus();
			}
		})().finally(() => this.stagingByZip.delete(zip));
		this.stagingByZip.set(zip, run);
		return run;
	}

	/**
	 * Installs a verified Mac build over the running app and restarts into
	 * it. The zip was downloaded by this process, so it carries no
	 * quarantine flag and the ad-hoc-signed app opens without a prompt.
	 * Returns false when it can't (the app's folder isn't writable, say),
	 * leaving the plain "open the download" path.
	 */
	private async offerMacRestart(
		version: string,
		zip: string,
		/** The person already chose this version and confirmed it: restart without
		 * asking again. */
		chosen = false,
	): Promise<boolean> {
		// appRoot is <bundle>.app/Contents/Resources/app.
		const bundle = path.resolve(vscode.env.appRoot, "..", "..", "..");
		if (!bundle.endsWith(".app")) return false;
		try {
			await access(path.dirname(bundle), constants.W_OK);
		} catch {
			return false;
		}
		const fresh = await this.stageMacApp(zip, bundle, version);
		if (!fresh) return false;
		const staging = path.dirname(fresh);
		const terminals = await runningTerminalCommands(bundle);
		const choice = chosen
			? "Restart now"
			: await vscode.window.showInformationMessage(
					`HitchQuill Code ${version} is ready. Restart to update?${terminals > 0 ? ` This also stops the hqai command running in ${terminals === 1 ? "a terminal" : `${terminals} terminals`}.` : ""}`,
					"Restart now",
					"Later",
				);
		if (choice !== "Restart now") return true;
		await this.telemetry("install-started", version);
		// Waits for this app to quit, swaps the bundle (restoring the old one
		// if the move fails) and opens the new one.
		const script = path.join(path.dirname(zip), "install.sh");
		await writeFile(
			script,
			`#!/bin/bash
APP=${JSON.stringify(bundle)}
FRESH=${JSON.stringify(fresh)}
STAGING=${JSON.stringify(staging)}
ZIP=${JSON.stringify(zip)}
NAME=${JSON.stringify(path.basename(bundle, ".app"))}
# Everything this script does is written next to it, so a restart that does not
# come back can be explained afterwards instead of guessed at.
exec >> ${JSON.stringify(path.join(path.dirname(zip), "install.log"))} 2>&1
say() { echo "$(date +%H:%M:%S) $*"; }
# What this script runs in. A relaunch that fails from here but works from a
# shell cannot be explained without it: who started this, in which session, with
# which environment.
say "context: ppid=$PPID user=$(id -un) cwd=$(pwd) session=$(launchctl managername 2>&1)"
say "context: parent=$(ps -o pid=,command= -p "$PPID" 2>&1 | cut -c1-120)"
say "context: environment names: $(env | cut -d= -f1 | sort | tr '\\n' ' ')"
say "waiting for the old app to exit"
# Every process of the old app, helpers included: opening the app while one is
# still shutting down only wakes the old copy, and the new one never starts.
# The crashpad handler is the exception: it stays up for about a minute after the
# app quits and used to hold this script for the whole 60 seconds.
#
# The agent daemons are the other exception. They are started detached from the
# app so that they outlive a window, which also means they outlive a quit: one
# was left behind by every restart and held this script for the full 60 seconds
# (and the new app would have connected to the old daemon). Once the app itself
# has gone they are asked to stop (SIGTERM is their normal, orderly shutdown),
# and the new app starts its own.
#
# A \`hqai\` command open in a terminal runs from this bundle too (cli/index.js
# and its own daemon, cli/hitchquill-agent.js), but it is not the app and does not
# quit with it: it held this script for the whole wait, and then counted as the
# new app having started even when it had not. It is stopped with the daemons,
# since its files are about to be replaced (SIGTERM cancels its run and exits).
CLI_DIR="$APP/Contents/Resources/app/extensions/hitchquill/cli/"
alive() { pgrep -fl "$APP/Contents/" | grep -v chrome_crashpad_handler | grep -v hitchquill-agent.mjs | grep -vF "$CLI_DIR" >/dev/null; }
# The app itself, without a terminal's \`hqai\` command that runs from it.
app_running() { pgrep -fl "$APP/Contents/MacOS/" | grep -vF "$CLI_DIR" >/dev/null; }
for _ in $(seq 1 120); do
  alive || break
  sleep 0.5
done
say "terminal hitchquill commands: $(pgrep -f "$CLI_DIR" | wc -l | tr -d ' ') running; stopping them"
pkill -TERM -f "$CLI_DIR" 2>/dev/null
pkill -TERM -f "$APP/Contents/.*hitchquill-agent.mjs" 2>/dev/null
for _ in $(seq 1 20); do
  pgrep -f "$APP/Contents/.*hitchquill-agent.mjs" >/dev/null || pgrep -f "$CLI_DIR" >/dev/null || break
  sleep 0.5
done
say "daemons: $(pgrep -f "$APP/Contents/.*hitchquill-agent.mjs" | wc -l | tr -d ' ') still running; terminal hitchquill commands: $(pgrep -f "$CLI_DIR" | wc -l | tr -d ' ') still running"
pkill -f "$APP/Contents/.*chrome_crashpad_handler" 2>/dev/null
# The new app must be whole before it replaces the working one. If it is not
# (something else deleted part of it while this waited), unpack it again from
# the verified download, and if that fails too keep the installed app.
complete() {
  [ -x "$FRESH/Contents/MacOS/$NAME" ] && [ -f "$FRESH/Contents/Info.plist" ] && [ -d "$FRESH/Contents/Frameworks/Electron Framework.framework" ]
}
if ! complete; then
  say "the new app is incomplete; unpacking it again from the download"
  /bin/rm -rf "$STAGING"
  ditto -x -k "$ZIP" "$STAGING"
fi
if complete; then
  say "old app gone; swapping the bundle"
  rm -rf "$APP.previous"
  if mv "$APP" "$APP.previous" && mv "$FRESH" "$APP"; then
    rm -rf "$APP.previous"
    say "swapped"
  elif [ ! -d "$APP" ] && [ -d "$APP.previous" ]; then
    mv "$APP.previous" "$APP"
    say "swap failed; put the old app back"
  fi
else
  say "the new app is still incomplete; keeping the installed app"
fi
xattr -dr com.apple.quarantine "$APP" 2>/dev/null
# Open it, and again if it has not come up: a launch right after the swap can be
# dropped, or answered by the old copy that is still being torn down. From the
# second try, -n starts a new instance whatever Launch Services believes.
# Success is the app still running some seconds after it appeared. A copy that
# starts, cannot start beside something, and quits within seconds is a failed
# launch; the script used to stop at the first sight of its process and so never
# tried again.
# Whatever the app prints goes to app-output.log, and from the third try the
# executable is started directly, not through Launch Services: a launch that
# quits within seconds, with no crash report, is explained by what it says.
APPLOG=${JSON.stringify(path.join(path.dirname(zip), "app-output.log"))}
: > "$APPLOG"
for TRY in 1 2 3 4 5 6 7 8; do
  if [ "$TRY" = 1 ]; then open --stdout "$APPLOG" --stderr "$APPLOG" "$APP"; say "open (try $TRY) exited $?"
  elif [ "$TRY" = 2 ]; then open -n --stdout "$APPLOG" --stderr "$APPLOG" "$APP"; say "open -n (try $TRY) exited $?"
  else
    # With a clean environment: the one this script inherits comes from the old
    # app (VSCODE_IPC_HOOK and friends) and \`open\` passes it on to the new one.
    nohup env -i HOME="$HOME" USER="$(id -un)" PATH=/usr/bin:/bin:/usr/sbin:/sbin "$APP/Contents/MacOS/HitchQuill Code" >> "$APPLOG" 2>&1 < /dev/null &
    say "started the executable directly with a clean environment (try $TRY)"
  fi
  TRIED_AT="$(date '+%Y-%m-%d %H:%M:%S')"
  SEEN=""
  for _ in $(seq 1 10); do
    sleep 1
    if app_running; then SEEN=yes; break; fi
  done
  if [ -n "$SEEN" ]; then
    say "a process appeared; checking that it stays up"
    sleep 15
    if app_running; then say "the app is running"; exit 0; fi
    say "it exited within 15s"
  else
    say "no process after 10s"
  fi
  say "app output so far: $(tail -c 600 "$APPLOG" 2>/dev/null | tr '\\n' ' ')"
  # What the system said about this launch (why a process exits is often only here).
  /usr/bin/log show --start "$TRIED_AT" --style compact --predicate 'process == "HitchQuill Code" OR process == "syspolicyd" OR process == "amfid" OR (process == "launchd" AND eventMessage CONTAINS "dev.hitchquill.code")' 2>/dev/null | grep -v "^Filtering\\|^Timestamp\\|AMFI: .*adhoc\\|CT signature\\|CMS blob\\|(Security) Sec" | cut -c1-260 | tail -n 14
  sleep 3
done
say "gave up: the app did not stay up"
`,
			{ mode: 0o700 },
		);
		await this.startRestartScript(script);
		await vscode.commands.executeCommand("workbench.action.quit");
		return true;
	}

	/**
	 * Runs the restart script as a launchd job, not as a child of this app. A
	 * script started from here relaunched an app that quit within seconds, from a
	 * shell it never did, and the cause was not found in the context of the child
	 * (its environment, working directory and a stand-in parent were all tried).
	 * A launchd job has no ancestor among the processes that are about to exit and
	 * a clean environment. Falls back to a detached child when launchctl refuses.
	 */
	private async startRestartScript(script: string): Promise<void> {
		const label = "dev.hitchquill.code.update";
		const uid = process.getuid?.();
		if (uid !== undefined) {
			const plist = path.join(path.dirname(script), "install.plist");
			const xmlEscape = (text: string) =>
				text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
			try {
				await writeFile(
					plist,
					`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>/bin/bash</string><string>${xmlEscape(script)}</string></array>
<key>RunAtLoad</key><true/>
<key>LimitLoadToSessionType</key><string>Aqua</string>
</dict></plist>
`,
				);
				// A job left from an earlier update would make the next bootstrap fail.
				await execFileAsync("/bin/launchctl", [
					"bootout",
					`gui/${uid}/${label}`,
				]).catch(() => undefined);
				await execFileAsync("/bin/launchctl", [
					"bootstrap",
					`gui/${uid}`,
					plist,
				]);
				return;
			} catch (error) {
				this.output.warn(
					`Could not start the restart as a launchd job (${String(error)}); starting it from here.`,
				);
			}
		}
		spawn("/bin/bash", [script], { detached: true, stdio: "ignore" }).unref();
	}

	/**
	 * From the version card: install any release the channel has kept, newer or
	 * older than this one. The list, the chosen release's manifest and its build
	 * are all checked against the signing key this build was released with, and the
	 * channel's current manifest (fetched fresh) says which releases are revoked or
	 * too old to run. Going back is never silent: it is only ever this.
	 */
	async installOtherVersion(): Promise<void> {
		const busy = this.downloading ?? this.downloadingElsewhere();
		if (busy) {
			void vscode.window.showInformationMessage(
				`HitchQuill Code ${busy.version} is downloading (${busy.percent}%)${this.downloading ? "" : " in another window"}.`,
			);
			return;
		}
		const keys = this.trustedKeys();
		if (keys.length === 0) {
			void vscode.window.showWarningMessage(
				"This build has no update signing key, so it can't verify other versions. Reinstall the latest release.",
			);
			return;
		}
		const config = vscode.workspace.getConfiguration("hitchquill.updates");
		const endpoint = updateEndpoint(config.get<string>("endpoint", ""));
		const channel = config.get<Channel>("channel", "stable");
		if (!endpoint) {
			void vscode.window.showInformationMessage(
				"This install has no update source. Download new versions from the HitchQuill releases page, or set hitchquill.updates.endpoint.",
			);
			return;
		}
		const running = this.currentVersion();
		try {
			const current = await this.fetchSigned<Manifest>(
				updateUrl(endpoint, channel),
			);
			this.verifyManifest(current, channel);
			const index = verifyUpdateVersionIndex(
				await this.fetchSigned<SignedUpdateVersionIndex>(
					updateUrl(endpoint, channel, { versions: true }),
				),
				{ trustedKeys: keys, channel },
			);
			const choices = installableVersions(index, current, {
				platform: process.platform,
				architecture: process.arch,
			});
			if (!choices.some((entry) => entry.version !== running)) {
				void vscode.window.showInformationMessage(
					"There is no other version of HitchQuill Code to install for this machine.",
				);
				return;
			}
			// The newest release that exists, as far as this install can tell.
			const newest =
				compareSemver(current.version, running) >= 0
					? current.version
					: running;
			const picked = await showQuickPick(
				choices.map((entry) => ({
					label: entry.version,
					description:
						entry.version === running
							? "installed"
							: entry.version === newest
								? "latest"
								: undefined,
					detail: [
						entry.summary,
						new Date(entry.publishedAt).toLocaleDateString(undefined, {
							day: "numeric",
							month: "short",
						}),
					]
						.filter(Boolean)
						.join(" · "),
					entry,
				})),
				{
					title: "Install a different version",
					placeHolder: `You have HitchQuill Code ${running}. Your chats, settings and sign-ins stay as they are.`,
				},
			);
			if (!picked) return;
			const version = picked.entry.version;
			if (version === running) {
				void vscode.window.showInformationMessage(
					`HitchQuill Code ${running} is already installed.`,
				);
				return;
			}
			const kept = await this.fetchSigned<Manifest>(
				updateUrl(endpoint, channel, { version }),
			);
			verifyUpdateManifest(kept, {
				trustedKeys: keys,
				channel,
				currentSequence: 0,
				archived: true,
			});
			// What was chosen is what was verified, and the list vouches for it.
			if (kept.version !== version || kept.sequence !== picked.entry.sequence)
				throw new Error(`the manifest for ${version} is for another release`);
			const artifact = kept.artifacts.find(
				(item) =>
					item.component === "hitchquill-code" &&
					item.platform === process.platform &&
					item.architecture === process.arch,
			);
			if (!artifact)
				throw new Error(`${version} has no build for this machine`);
			const older = compareSemver(version, running) < 0;
			const confirm = older ? showModalWarning : showModalInformation;
			const answer = await confirm(
				`Install HitchQuill Code ${version}?`,
				{
					modal: true,
					detail: older
						? `That is older than the ${running} you have. HitchQuill will download it, quit every window and open them again on ${version}. Your chats, settings and sign-ins stay as they are.\n\nYou won't be told about ${newest} or anything before it again; Check for Updates still finds it.`
						: `HitchQuill will download it, quit every window and open them again on ${version}.`,
				},
				`Install ${version}`,
			);
			if (answer !== `Install ${version}`) return;
			const heldAt = compareSemver(version, newest) < 0 ? newest : undefined;
			await this.telemetry("install-other-started", version);
			await this.installChosen(kept, artifact, { heldAt });
		} catch (error) {
			this.output.warn(`Install a different version failed: ${String(error)}`);
			void vscode.window.showErrorMessage(
				`HitchQuill couldn't prepare that version: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	private async installChosen(
		manifest: Manifest,
		artifact: Artifact,
		chosen: { heldAt?: string },
	): Promise<void> {
		try {
			await this.stage(manifest, artifact, chosen);
		} catch (error) {
			this.output.warn(
				`Download of ${manifest.version} failed: ${String(error)}`,
			);
			await this.telemetry("download-failed", undefined, String(error));
			const retry = await vscode.window.showErrorMessage(
				`HitchQuill download failed: ${error instanceof Error ? error.message : String(error)}`,
				"Retry",
			);
			if (retry === "Retry")
				await this.installChosen(manifest, artifact, chosen);
		}
	}

	private async fetchSigned<T>(url: string): Promise<T> {
		const response = await fetch(url, {
			headers: { Accept: "application/json" },
			signal: AbortSignal.timeout(20_000),
		});
		if (!response.ok)
			throw new Error(`update endpoint returned HTTP ${response.status}`);
		return (await response.json()) as T;
	}

	async rollback(): Promise<void> {
		const previous = this.state.get<{
			version: string;
			path: string;
		}>(PREVIOUS_INSTALLER_KEY);
		if (!previous || !(await stat(previous.path).catch(() => undefined))) {
			void vscode.window.showWarningMessage(
				"No verified rollback installer is available locally.",
			);
			return;
		}
		const choice = await showModalWarning(
			`Open the verified HitchQuill Code ${previous.version} rollback installer?`,
			{ modal: true },
			"Open Installer",
		);
		if (choice === "Open Installer") {
			await this.telemetry("rollback-started", previous.version);
			await vscode.env.openExternal(vscode.Uri.file(previous.path));
		}
	}

	private currentVersion(): string {
		return String(this.context.extension.packageJSON.version ?? "");
	}

	private async remember(last: LastCheck): Promise<void> {
		await this.state.update(LAST_CHECK_KEY, last);
		this.renderStatus();
	}

	/** The status bar's version: the release number, and a pointer when a
	 * newer one is known. Hovering opens a card with what was found and the
	 * actions; clicking checks now. (The About box shows the editor's version,
	 * not HitchQuill's.) */
	private renderStatus(): void {
		if (!this.statusItem) return;
		const version = this.currentVersion();
		const last = this.lastCheck();
		const newer = last?.status === "available" ? last.latest : undefined;
		const ready = this.stagedUpdate();
		const downloading = this.downloading ?? this.downloadingElsewhere();
		const preparing = this.preparingNow();
		this.statusItem.text = downloading
			? `$(cloud-download) Downloading ${downloading.version} · ${downloading.percent}%`
			: preparing
				? `$(sync~spin) Unpacking ${preparing.version}…`
				: ready
					? `$(debug-restart) v${version} · ${ready.version} ready`
					: this.checking
						? `$(sync~spin) v${version}`
						: newer
							? `$(arrow-circle-up) v${version} · ${newer} available`
							: `v${version}`;
		this.statusItem.tooltip = this.hoverCard(
			version,
			last,
			ready?.version,
			preparing?.version,
		);
		this.statusItem.show();
	}

	private hoverCard(
		version: string,
		last: LastCheck | undefined,
		ready?: string,
		preparing?: string,
	): vscode.MarkdownString {
		const config = vscode.workspace.getConfiguration("hitchquill.updates");
		const channel = config.get<string>("channel", "stable");
		const minutes = config.get<number>("checkIntervalMinutes", 10);
		const when = last
			? new Date(last.at).toLocaleTimeString(undefined, {
					hour: "2-digit",
					minute: "2-digit",
				})
			: undefined;
		const downloading = this.downloading ?? this.downloadingElsewhere();
		const status = preparing
			? `$(sync~spin) **Unpacking ${preparing}…** Restart will be offered in a moment.`
			: ready
				? `**${ready} is downloaded.** Restart to update.`
				: downloading
					? `Downloading ${downloading.version}: ${downloading.percent}%${this.downloading ? "" : " (in another window)"}`
					: this.checking
						? "Checking now…"
						: last?.status === "available"
							? `**${last.latest} is available.** You have ${version}.`
							: last?.status === "held"
								? `You chose ${version}. ${last.latest} is the latest.`
								: last?.status === "up-to-date"
									? `Up to date · checked ${when}`
									: last?.status === "failed"
										? `Last check failed: ${last.problem ?? "unknown error"}`
										: "Not checked yet";
		const lines = [
			`**HitchQuill Code ${version}**`,
			status,
			`${channel} channel · checks every ${minutes} min`,
			[
				preparing
					? "$(sync~spin) Preparing to restart…"
					: `[$(refresh) ${ready ? `Restart to update to ${ready}` : last?.status === "available" || last?.status === "held" ? `Update to ${last.latest}` : "Check for updates"}](command:${ready ? "hitchquill.restartToUpdate" : last?.status === "available" || last?.status === "held" ? "hitchquill.installUpdate" : "hitchquill.checkFromCard"})`,
				`[$(history) Install a different version…](command:hitchquill.installOtherVersion)`,
				...(last?.notesUrl
					? [`[$(book) Release notes](command:hitchquill.versionNotes)`]
					: []),
				`[$(gear) Update settings](command:hitchquill.versionSettings)`,
			].join("  \n"),
		];
		const card = new vscode.MarkdownString(lines.join("\n\n"), true);
		card.isTrusted = {
			enabledCommands: [
				"hitchquill.checkForUpdates",
				"hitchquill.installUpdate",
				"hitchquill.restartToUpdate",
				"hitchquill.checkFromCard",
				"hitchquill.installOtherVersion",
				"hitchquill.versionNotes",
				"hitchquill.versionSettings",
			],
		};
		return card;
	}

	/** From the card, when an update is downloaded and checked: restart into it
	 * now. Not a check and not a download: another download of the same build
	 * (or a check that finds a newer one) must not stand between the click and
	 * the restart, and nothing is asked again. */
	async restartToUpdate(): Promise<void> {
		const preparing = this.preparingNow();
		if (preparing && !preparing.here) {
			// Another window is unpacking it; a second unpack beside it is what once
			// left a half-deleted app. This one offers the restart when it is done.
			void vscode.window.showInformationMessage(
				`HitchQuill Code ${preparing.version} is still being unpacked in another window. Try again in a moment.`,
			);
			return;
		}
		const staged = this.stagedUpdate();
		if (!staged || process.platform !== "darwin") {
			await this.check(true, false, true);
			return;
		}
		if (!(await this.offerMacRestart(staged.version, staged.path, true)))
			void vscode.window.showWarningMessage(
				`HitchQuill Code ${staged.version} could not be prepared. Download it again from the version card.`,
			);
	}

	/** From the hover card: the notes for the version that was found. */
	async openNotes(): Promise<void> {
		const url = this.state.get<LastCheck>(LAST_CHECK_KEY)?.notesUrl;
		if (url) await vscode.env.openExternal(vscode.Uri.parse(url));
	}

	/** From the hover card: the channel and how often to check. */
	async openSettings(): Promise<void> {
		await vscode.commands.executeCommand(
			"workbench.action.openSettings",
			"hitchquill.updates",
		);
	}

	dispose(): void {
		if (this.timer) clearInterval(this.timer);
		this.statusItem?.dispose();
	}

	/** Keys from settings (organization-managed) plus the one this build was
	 * released with (update-trusted-keys.json, written by
	 * scripts/setup-mac-release-runner.sh). */
	private trustedKeys(): TrustedKey[] {
		let bundled: TrustedKey[] = [];
		try {
			bundled = JSON.parse(
				readFileSync(
					path.join(this.context.extensionPath, "update-trusted-keys.json"),
					"utf8",
				),
			) as TrustedKey[];
		} catch {
			// A development build has none.
		}
		return [
			...vscode.workspace
				.getConfiguration("hitchquill.updates")
				.get<TrustedKey[]>("trustedKeys", []),
			...(Array.isArray(bundled) ? bundled : []),
		];
	}

	private verifyManifest(manifest: Manifest, channel: Channel): void {
		const keys = this.trustedKeys();
		const currentSequence = this.state.get<number>(SEQUENCE_KEY, 0);
		verifyUpdateManifest(manifest, {
			trustedKeys: keys,
			channel,
			currentSequence,
		});
	}

	/**
	 * Downloads the build. It is large and the connection can drop part way (a
	 * proxy may cut a long response), so when it stops short the download asks for
	 * the rest with a Range request instead of failing or starting over.
	 */
	private async fetchResumable(
		artifact: Artifact,
		temporary: string,
		onProgress?: (fraction: number) => void,
	): Promise<void> {
		const attempts = 20;
		for (let attempt = 1; attempt <= attempts; attempt += 1) {
			const have = await stat(temporary)
				.then((info) => info.size)
				.catch(() => 0);
			if (artifact.size && have >= artifact.size) return;
			try {
				const response = await fetch(artifact.url, {
					headers: have > 0 ? { range: `bytes=${have}-` } : {},
					signal: AbortSignal.timeout(10 * 60_000),
				});
				if (response.status === 416 && have > 0) return;
				if (!response.ok || !response.body)
					throw new Error(`artifact download returned HTTP ${response.status}`);
				// A server that ignores Range sends the whole file again.
				const resumed = have > 0 && response.status === 206;
				if (have > 0 && !resumed) await rm(temporary, { force: true });
				let seen = resumed ? have : 0;
				const counter = new Transform({
					transform(chunk: Buffer, _encoding, done) {
						seen += chunk.length;
						if (artifact.size) onProgress?.(seen / artifact.size);
						done(null, chunk);
					},
				});
				await pipeline(
					Readable.fromWeb(response.body as never),
					counter,
					createWriteStream(temporary, {
						flags: resumed ? "a" : "w",
						mode: 0o600,
					}),
				);
				const now = await stat(temporary).then((info) => info.size);
				if (!artifact.size || now >= artifact.size) return;
			} catch (error) {
				if (attempt === attempts) throw error;
				this.output.warn(
					`Update download interrupted (${error instanceof Error ? error.message : String(error)}); resuming.`,
				);
				await new Promise((resolve) => setTimeout(resolve, 1_000));
			}
		}
	}

	/**
	 * The download with a visible sign of life: a progress notification with the
	 * percentage, and the status bar item reads "Downloading 1.0.3 · 45%". It
	 * ends when the file is in, before the restart question.
	 */
	private async downloadWithProgress(
		version: string,
		artifact: Artifact,
		temporary: string,
	): Promise<void> {
		this.downloading = { version, percent: 0 };
		this.renderStatus();
		await this.publishProgress(version, 0, true);
		try {
			await vscode.window.withProgress(
				{
					location: vscode.ProgressLocation.Notification,
					title: `Downloading HitchQuill Code ${version}`,
				},
				async (progress) => {
					let shown = 0;
					await this.fetchResumable(artifact, temporary, (fraction) => {
						const percent = Math.min(100, Math.floor(fraction * 100));
						if (percent <= shown) return;
						progress.report({
							increment: percent - shown,
							message: `${percent}%`,
						});
						shown = percent;
						this.downloading = { version, percent };
						this.renderStatus();
						void this.publishProgress(version, percent);
					});
				},
			);
		} finally {
			this.downloading = undefined;
			await this.state
				.update(DOWNLOADING_KEY, undefined)
				.catch(() => undefined);
			this.renderStatus();
		}
	}

	/** Tells the other windows this one is downloading, and how far along: at most
	 * once a second, and a record that stops being refreshed (the window quit)
	 * stops counting after twenty. */
	private async publishProgress(
		version: string,
		percent: number,
		force = false,
	): Promise<void> {
		if (!force && Date.now() - this.lastProgressWrite < 1_000) return;
		this.lastProgressWrite = Date.now();
		await this.state
			.update(DOWNLOADING_KEY, {
				version,
				percent,
				windowId: this.windowId,
				at: Date.now(),
			})
			.catch(() => undefined);
	}

	private async stage(
		manifest: Manifest,
		artifact: Artifact,
		/** Set when the person chose this version by name, and confirmed it: no
		 * second question before the restart. `heldAt` is the newest version that
		 * was out then, when they chose something older (up to it is not
		 * announced again). */
		chosen?: { heldAt?: string },
	): Promise<void> {
		const directory = vscode.Uri.joinPath(
			this.context.globalStorageUri,
			"updates",
			manifest.version,
		).fsPath;
		await mkdir(directory, { recursive: true });
		const temporary = path.join(directory, `${artifact.name}.partial`);
		const target = path.join(directory, artifact.name);
		await rm(temporary, { force: true });
		await this.downloadWithProgress(manifest.version, artifact, temporary);
		const content = await readFile(temporary);
		verifyUpdateArtifact(content, artifact.sha256, artifact.size);
		await rename(temporary, target);
		await writeFile(
			path.join(directory, "verified.json"),
			JSON.stringify({
				version: manifest.version,
				sequence: manifest.sequence,
				sha256: artifact.sha256,
				verifiedAt: new Date().toISOString(),
			}),
			{ mode: 0o600 },
		);
		const prior = this.state.get<{
			version: string;
			path: string;
		}>(INSTALLER_KEY);
		if (prior) await this.state.update(PREVIOUS_INSTALLER_KEY, prior);
		await this.state.update(INSTALLER_KEY, {
			version: manifest.version,
			path: target,
		});
		// An older release's sequence must never lower the counter: it is what
		// stops stale metadata from replacing what is installed.
		await this.state.update(
			SEQUENCE_KEY,
			Math.max(this.state.get<number>(SEQUENCE_KEY, 0), manifest.sequence),
		);
		await this.state.update(HELD_KEY, chosen?.heldAt);
		this.renderStatus();
		await this.telemetry("download-verified", manifest.version);
		if (
			process.platform === "darwin" &&
			artifact.name.endsWith(".zip") &&
			(await this.offerMacRestart(
				manifest.version,
				target,
				chosen !== undefined,
			))
		)
			return;
		const action = await vscode.window.showInformationMessage(
			`HitchQuill Code ${manifest.version} was downloaded and verified. Installation requires confirmation.`,
			"Open Installer",
		);
		if (action === "Open Installer") {
			await this.telemetry("install-started", manifest.version);
			await vscode.env.openExternal(vscode.Uri.file(target));
		}
	}

	private async telemetry(
		event: string,
		version?: string,
		error?: string,
	): Promise<void> {
		const endpoint = vscode.workspace
			.getConfiguration("hitchquill.updates")
			.get<string>("telemetryEndpoint", "");
		if (!endpoint) return;
		await fetch(endpoint, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				event,
				version,
				platform: process.platform,
				architecture: process.arch,
				errorCode: error
					? createHash("sha256").update(error).digest("hex")
					: undefined,
				// Never include prompts, source, transcripts, paths, or user content.
			}),
			signal: AbortSignal.timeout(5_000),
		}).catch(() => undefined);
	}
}
