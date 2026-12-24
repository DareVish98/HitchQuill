/**
 * Installs a newer HitchQuill app: downloads the build the signed channel
 * manifest names, checks it against the manifest's size and SHA-256, unpacks
 * it beside the app's data and checks its signature, then, on "Restart",
 * swaps it in for the running app once the app has quit and opens it. The
 * running app is kept until the new one is in place, so a failed swap never
 * leaves the person without one.
 */
import { createHash } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { UpdateArtifact } from "@hitchquill/core/update";

export type UpdateCandidate = {
	version: string;
	sequence: number;
	artifact: UpdateArtifact;
};

export type UpdateState =
	| { status: "idle" }
	| { status: "downloading"; version: string; percent: number }
	| { status: "ready"; version: string }
	| { status: "failed"; version: string; message: string }
	| { status: "unsupported"; message: string };

export type InstallerDeps = {
	fetch: typeof fetch;
	/** Where downloads and unpacked builds are kept. */
	dir: string;
	/** The running HitchQuill.app, or undefined when this copy can't replace
	 * itself (run from a checkout, or not on a Mac). */
	appBundle: string | undefined;
	/** Runs a program and resolves when it exits 0. */
	run(command: string, args: string[]): Promise<void>;
	/** Starts a script that outlives the app. */
	spawnDetached(script: string): void;
	pid: number;
	quit(): void;
	/** Told whenever the state changes, for the page. */
	changed(state: UpdateState): void;
};

export const APP_BUNDLE_NAME = "HitchQuill.app";

/** The .app a binary at `execPath` belongs to (…/X.app/Contents/MacOS/X). */
export function bundleOf(execPath: string): string | undefined {
	const match = /^(.*\/[^/]+\.app)\/Contents\/MacOS\/[^/]+$/.exec(execPath);
	return match?.[1];
}

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** The script that swaps the new app in once this one has quit. */
export function swapScript(options: {
	pid: number;
	current: string;
	next: string;
	backup: string;
}): string {
	const { pid, current, next, backup } = options;
	return `#!/bin/bash
# Swaps in the updated HitchQuill app once the running one has quit.
for _ in $(seq 1 240); do
  kill -0 ${pid} 2>/dev/null || break
  sleep 0.5
done
CURRENT=${quote(current)}
NEXT=${quote(next)}
BACKUP=${quote(backup)}
# The folders' background agents run the old copy too: as the installer does,
# each folder whose agent is stopped is written to resume-after-update, so the
# new version picks up the chats the stop cut short.
# Found by the program each runs (ps comm), as the installer does: a shell
# whose command line merely names the app is not an agent.
agent_pids() {
  ps -xo pid=,comm= | while read -r PID COMM; do
    case "$COMM" in "$CURRENT/Contents/"*)
      case "$(ps -o args= -p "$PID" 2>/dev/null)" in *" --registry "*) echo "$PID" ;; esac ;;
    esac
  done
}
AGENTS="$(agent_pids)"
if [ -n "$AGENTS" ]; then
  for PID in $AGENTS; do
    REGISTRY="$(ps -o args= -p "$PID" 2>/dev/null | sed -n 's/.* --registry \\(.*\\)$/\\1/p')"
    [ -f "$REGISTRY" ] || continue
    FOLDER="$(plutil -extract workspace raw -o - "$REGISTRY" 2>/dev/null || true)"
    [ -n "$FOLDER" ] || continue
    MARK="$(dirname "$REGISTRY")/resume-after-update"
    [ -f "$MARK" ] || echo "stopped $(date +%s)" > "$MARK"
    echo "$FOLDER" >> "$MARK"
  done
  kill -TERM $AGENTS 2>/dev/null || true
  for _ in $(seq 1 60); do
    [ -n "$(agent_pids)" ] || break
    sleep 0.5
  done
  LEFT="$(agent_pids)"
  [ -z "$LEFT" ] || kill -KILL $LEFT 2>/dev/null || true
fi
rm -rf "$BACKUP"
if mv "$CURRENT" "$BACKUP"; then
  if mv "$NEXT" "$CURRENT"; then
    rm -rf "$BACKUP"
  else
    mv "$BACKUP" "$CURRENT"
  fi
fi
xattr -dr com.apple.quarantine "$CURRENT" 2>/dev/null || true
# As the installer does: the copy starts only if its programs can run.
chmod -R u+rw,go+r "$CURRENT" 2>/dev/null || true
find "$CURRENT" -path "*/Contents/MacOS/*" -type f -exec chmod 755 {} + 2>/dev/null || true
open "$CURRENT"
`;
}

export class UpdateInstaller {
	private state: UpdateState = { status: "idle" };
	private staged:
		| { version: string; sequence: number; app: string }
		| undefined;
	private running: Promise<void> | undefined;

	constructor(private readonly deps: InstallerDeps) {}

	current(): UpdateState {
		return this.state;
	}

	/** The version waiting for a restart, and the channel sequence to
	 * remember once it runs. */
	ready(): { version: string; sequence: number } | undefined {
		return this.staged
			? { version: this.staged.version, sequence: this.staged.sequence }
			: undefined;
	}

	private set(next: UpdateState): void {
		this.state = next;
		this.deps.changed(next);
	}

	/** Downloads and unpacks `candidate`; a second call for the same version
	 * waits for the first. */
	prepare(candidate: UpdateCandidate): Promise<void> {
		if (!this.deps.appBundle) {
			const message =
				"This copy of HitchQuill can't update itself. Install the new version with the installer.";
			this.set({ status: "unsupported", message });
			return Promise.reject(new Error(message));
		}
		if (this.staged?.version === candidate.version) return Promise.resolve();
		if (this.running) return this.running;
		this.running = this.download(candidate).finally(() => {
			this.running = undefined;
		});
		return this.running;
	}

	private async download(candidate: UpdateCandidate): Promise<void> {
		const { artifact, version } = candidate;
		if (!/^https:\/\//.test(artifact.url))
			throw new Error("The update is not served over HTTPS");
		await mkdir(this.deps.dir, { recursive: true });
		const zip = join(this.deps.dir, `${version}.zip`);
		const unpacked = join(this.deps.dir, version);
		this.set({ status: "downloading", version, percent: 0 });
		try {
			const response = await this.deps.fetch(artifact.url, {
				signal: AbortSignal.timeout(30 * 60_000),
			});
			if (!response.ok || !response.body)
				throw new Error(`The download answered HTTP ${response.status}`);
			const hash = createHash("sha256");
			let received = 0;
			let shown = 0;
			const count = new Transform({
				transform: (chunk: Buffer, _encoding, done) => {
					hash.update(chunk);
					received += chunk.byteLength;
					const percent = artifact.size
						? Math.min(99, Math.floor((received / artifact.size) * 100))
						: 0;
					if (percent >= shown + 5) {
						shown = percent;
						this.set({ status: "downloading", version, percent });
					}
					done(null, chunk);
				},
			});
			await pipeline(
				Readable.fromWeb(
					response.body as import("node:stream/web").ReadableStream,
				),
				count,
				createWriteStream(zip),
			);
			if (artifact.size && (await stat(zip)).size !== artifact.size)
				throw new Error("The download is not the size the update says");
			if (hash.digest("hex") !== artifact.sha256)
				throw new Error("The download does not match the signed update");
			await rm(unpacked, { recursive: true, force: true });
			await this.deps.run("ditto", ["-x", "-k", zip, unpacked]);
			const app = join(unpacked, APP_BUNDLE_NAME);
			if (!existsSync(app))
				throw new Error(`The update has no ${APP_BUNDLE_NAME}`);
			await this.deps.run("codesign", ["--verify", "--deep", "--strict", app]);
			await rm(zip, { force: true });
			this.staged = { version, sequence: candidate.sequence, app };
			this.set({ status: "ready", version });
		} catch (error) {
			await rm(zip, { force: true }).catch(() => {});
			const message = error instanceof Error ? error.message : String(error);
			this.set({ status: "failed", version, message });
			throw error;
		}
	}

	/** Quits and opens the new version in this one's place. */
	restart(): void {
		const current = this.deps.appBundle;
		if (!this.staged || !current) throw new Error("No update is ready");
		this.deps.spawnDetached(
			swapScript({
				pid: this.deps.pid,
				current,
				next: this.staged.app,
				backup: join(this.deps.dir, "previous.app"),
			}),
		);
		this.deps.quit();
	}
}
