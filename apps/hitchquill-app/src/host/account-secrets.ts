/**
 * The app's secret storage: one private file per store in the app's own
 * folder, readable only by the signed-in user (mode 0600), and never the
 * macOS keychain.
 *
 * The keychain ties its "Always Allow" to the exact build that saved an item,
 * and HitchQuill's builds are not signed with an Apple Developer ID, so every
 * update asked for the login password again, and the app could not start
 * until someone answered. A private file never asks.
 *
 * Builds before 2.0.7 kept each value encrypted with the keychain's key. Such
 * a file is taken over once, in the background: the old values are decrypted
 * with the asynchronous API (so a keychain prompt, if macOS shows one, never
 * freezes the window), written back in plain form, and the keychain is not
 * used again. A refused or unanswered prompt is tried again at the next start,
 * up to LEGACY_TRIES times; after that the old values are dropped and the
 * person signs in again. Only the main process reads the file; the page never
 * sees a value.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { SecretStore } from "@shell/credentialBroker";

/** The keychain-backed decryption earlier builds need, through Electron's
 * asynchronous API so a prompt never blocks the main process. */
export function electronLegacyCipher(safeStorage: {
	isAsyncEncryptionAvailable(): Promise<boolean>;
	decryptStringAsync(data: Buffer): Promise<{ result: string }>;
}): LegacyCipher {
	return {
		available: () => safeStorage.isAsyncEncryptionAvailable(),
		decrypt: async (data) =>
			(await safeStorage.decryptStringAsync(data)).result,
	};
}

/** How an earlier build's encrypted values are read, once. */
export type LegacyCipher = {
	available(): Promise<boolean>;
	decrypt(encrypted: Buffer): Promise<string>;
};

/** Starts that may try the old keychain values before they are dropped. */
export const LEGACY_TRIES = 3;
/** How long a read waits for the carry-over before going on without it.
 * Under the credential broker's own 20 s limit: a read that outlasts that is
 * remembered as failed for the rest of the run (no sign-in, no agents). A read
 * that gives up here gets "not stored" for now, and the carried-over value
 * still reaches everyone through onDidChange when the prompt is answered. */
export const LEGACY_WAIT_MS = 10_000;

type FileShape = {
	version: 2;
	values: Record<string, string>;
	/** Values an earlier build encrypted, not yet carried over. */
	legacy?: Record<string, string>;
	legacyTries?: number;
};

function strings(value: unknown): Record<string, string> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	return Object.fromEntries(
		Object.entries(value).filter(
			(entry): entry is [string, string] => typeof entry[1] === "string",
		),
	);
}

export class PrivateFileStore implements SecretStore {
	private state: FileShape | undefined;
	private loading: Promise<FileShape> | undefined;
	private carrying: Promise<void> | undefined;
	private writing: Promise<void> = Promise.resolve();
	private readonly listeners = new Set<(event: { key: string }) => unknown>();

	constructor(
		private readonly path: string,
		private readonly legacy?: LegacyCipher,
		private readonly waitMs = LEGACY_WAIT_MS,
	) {}

	private load(): Promise<FileShape> {
		if (this.state) return Promise.resolve(this.state);
		this.loading ??= this.read().then((state) => {
			this.state = state;
			if (state.legacy && Object.keys(state.legacy).length)
				this.carrying = this.carryOver();
			return state;
		});
		return this.loading;
	}

	private async read(): Promise<FileShape> {
		let parsed: unknown;
		try {
			parsed = JSON.parse(await readFile(this.path, "utf8"));
		} catch {
			return { version: 2, values: {} };
		}
		const record =
			parsed && typeof parsed === "object" && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: {};
		if (record.version === 2)
			return {
				version: 2,
				values: strings(record.values),
				legacy: strings(record.legacy),
				legacyTries:
					typeof record.legacyTries === "number" ? record.legacyTries : 0,
			};
		// An earlier build's file: every value is keychain-encrypted.
		return { version: 2, values: {}, legacy: strings(record), legacyTries: 0 };
	}

	/** Decrypts what an earlier build left, once, without blocking anything. */
	private async carryOver(): Promise<void> {
		const state = this.state;
		if (!state?.legacy) return;
		const pending = state.legacy;
		state.legacyTries = (state.legacyTries ?? 0) + 1;
		const tries = state.legacyTries;
		// Counted before asking, so a prompt nobody answers still uses a try.
		await this.save();
		const moved: string[] = [];
		let refused = false;
		try {
			if (this.legacy && (await this.legacy.available())) {
				for (const [key, encrypted] of Object.entries(pending)) {
					try {
						const plain = await this.legacy.decrypt(
							Buffer.from(encrypted, "base64"),
						);
						// A value written since then is newer: keep it.
						if (!(key in state.values)) state.values[key] = plain;
						moved.push(key);
					} catch {
						refused = true;
						break;
					}
				}
			} else refused = true;
		} catch {
			refused = true;
		}
		for (const key of moved) delete pending[key];
		if (!Object.keys(pending).length || (refused && tries >= LEGACY_TRIES)) {
			delete state.legacy;
			delete state.legacyTries;
		}
		await this.save();
		for (const key of moved) this.changed(key);
	}

	/** Waits for the carry-over, but not for ever: an unanswered prompt must
	 * not hold a sign-in up. */
	private async settled(): Promise<void> {
		if (!this.carrying) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			this.carrying,
			new Promise<void>((done) => {
				timer = setTimeout(done, this.waitMs);
				timer.unref?.();
			}),
		]);
		clearTimeout(timer);
	}

	/** Starts the carry-over at launch, so it is not waiting on the first read. */
	async start(): Promise<void> {
		await this.load();
	}

	async get(key: string): Promise<string | undefined> {
		const state = await this.load();
		if (!(key in state.values) && state.legacy && key in state.legacy)
			await this.settled();
		return state.values[key];
	}

	async store(key: string, value: string): Promise<void> {
		const state = await this.load();
		state.values[key] = value;
		if (state.legacy) delete state.legacy[key];
		await this.save();
		this.changed(key);
	}

	async delete(key: string): Promise<void> {
		const state = await this.load();
		const had =
			key in state.values || Boolean(state.legacy && key in state.legacy);
		if (!had) return;
		delete state.values[key];
		if (state.legacy) delete state.legacy[key];
		await this.save();
		this.changed(key);
	}

	onDidChange(listener: (event: { key: string }) => unknown) {
		this.listeners.add(listener);
		return { dispose: () => this.listeners.delete(listener) };
	}

	private changed(key: string) {
		for (const listener of this.listeners) listener({ key });
	}

	private save(): Promise<void> {
		const run = async () => {
			await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
			const temporary = `${this.path}.${process.pid}.tmp`;
			await writeFile(
				temporary,
				JSON.stringify(this.state ?? { version: 2, values: {} }),
				{ mode: 0o600 },
			);
			await rename(temporary, this.path);
		};
		this.writing = this.writing.then(run, run);
		return this.writing;
	}
}

/** A store that keeps nothing between runs, for the preview-less tests and
 * for when the app runs without Electron. */
export class MemoryStore implements SecretStore {
	readonly values = new Map<string, string>();
	async get(key: string) {
		return this.values.get(key);
	}
	async store(key: string, value: string) {
		this.values.set(key, value);
	}
	async delete(key: string) {
		this.values.delete(key);
	}
}
