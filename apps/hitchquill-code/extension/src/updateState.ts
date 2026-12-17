import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { fileLock } from "./credentialBroker";

/**
 * What the updater knows (the last check, a downloaded build waiting to be
 * installed, the sequence number, which version was announced, and a download in
 * progress), kept in one file that every window reads fresh.
 *
 * It used to live in the extension's globalState. Each window's extension host
 * reads that once, when it starts, and never sees what another window writes
 * afterwards, so two windows on the same app disagreed: one said "1.1.0
 * available" and another "1.1.1 available", an update downloaded in one did not
 * show as ready in the other, each announced the same version, and clicking in the
 * out-of-date one acted on facts that were no longer true.
 *
 * Reads come from a copy refreshed from the file (`refresh()`, on a timer and
 * before a decision); writes go through the file under a lock, so two windows
 * writing at once don't lose each other's change.
 */
export class SharedUpdateState {
	private data: Record<string, unknown> = {};
	private writes: Promise<unknown> = Promise.resolve();

	constructor(
		private readonly file: string,
		/** What an earlier version kept in globalState, taken over the first time
		 * (when there is no file yet). */
		private readonly seed: () => Record<string, unknown>,
		private readonly onChange: () => void = () => undefined,
	) {}

	get<T>(key: string): T | undefined;
	get<T>(key: string, fallback: T): T;
	get<T>(key: string, fallback?: T): T | undefined {
		const value = this.data[key];
		return value === undefined ? fallback : (value as T);
	}

	/** Reads the file into the copy; `onChange` fires when it differs. */
	async refresh(): Promise<void> {
		const next = await this.read();
		if (JSON.stringify(next) === JSON.stringify(this.data)) return;
		this.data = next;
		this.onChange();
	}

	async update(key: string, value: unknown): Promise<void> {
		await this.write((data) => {
			if (value === undefined) delete data[key];
			else data[key] = value;
			return true;
		});
	}

	/** Sets `key` to `value` only if it is not already that, and says whether this
	 * call did: of several windows that find the same news, one announces it. */
	async claim(key: string, value: unknown): Promise<boolean> {
		let claimed = false;
		await this.write((data) => {
			if (JSON.stringify(data[key]) === JSON.stringify(value)) return false;
			data[key] = value;
			claimed = true;
			return true;
		});
		return claimed;
	}

	private async read(): Promise<Record<string, unknown>> {
		try {
			const parsed = JSON.parse(await readFile(this.file, "utf8"));
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
				return parsed as Record<string, unknown>;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		return this.seeded();
	}

	private seeded(): Record<string, unknown> {
		const out: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(this.seed()))
			if (value !== undefined) out[key] = value;
		return out;
	}

	private write(
		change: (data: Record<string, unknown>) => boolean,
	): Promise<void> {
		const run = async () => {
			await mkdir(path.dirname(this.file), { recursive: true });
			await fileLock(`${this.file}.lock`)(async () => {
				const data = await this.read();
				if (change(data)) {
					const temporary = `${this.file}.${process.pid}.tmp`;
					await writeFile(temporary, JSON.stringify(data), { mode: 0o600 });
					await rename(temporary, this.file);
				}
				const changed = JSON.stringify(data) !== JSON.stringify(this.data);
				this.data = data;
				if (changed) this.onChange();
			});
		};
		const next = this.writes.then(run, run);
		this.writes = next.catch(() => undefined);
		return next;
	}
}

/** A download another window is running: recent enough to be believed, and not
 * this window's own. A window that quit mid-download leaves a record that goes
 * stale after `staleMs`, and then does not block anyone. */
export function downloadInOtherWindow(
	record: { windowId?: string; at?: number } | undefined,
	ownWindowId: string,
	now = Date.now(),
	staleMs = 20_000,
): boolean {
	return Boolean(
		record?.windowId &&
			record.windowId !== ownWindowId &&
			typeof record.at === "number" &&
			now - record.at < staleMs,
	);
}
