/**
 * The app's secure storage: each secret encrypted with the operating
 * system's key (Electron's safeStorage: the Keychain on macOS, DPAPI on
 * Windows, the secret service on Linux) and kept in one file in the app's own
 * folder. Nothing is ever written in plain text: without OS encryption a
 * write fails. Only the main process reads it; the page never sees a value.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { SecretStore } from "@shell/credentialBroker";

export type Cipher = {
	available(): boolean;
	encrypt(plain: string): Buffer;
	decrypt(encrypted: Buffer): string;
};

export class EncryptedFileStore implements SecretStore {
	private values: Record<string, string> | undefined;
	private writing: Promise<void> = Promise.resolve();
	private readonly listeners = new Set<(event: { key: string }) => unknown>();

	constructor(
		private readonly path: string,
		private readonly cipher: Cipher,
	) {}

	private async load(): Promise<Record<string, string>> {
		if (this.values) return this.values;
		try {
			const parsed: unknown = JSON.parse(await readFile(this.path, "utf8"));
			this.values =
				parsed && typeof parsed === "object" && !Array.isArray(parsed)
					? Object.fromEntries(
							Object.entries(parsed).filter(
								(entry): entry is [string, string] =>
									typeof entry[1] === "string",
							),
						)
					: {};
		} catch {
			this.values = {};
		}
		return this.values;
	}

	async get(key: string): Promise<string | undefined> {
		const stored = (await this.load())[key];
		if (stored === undefined) return undefined;
		if (!this.cipher.available())
			throw new Error("Secure storage is not available on this computer");
		return this.cipher.decrypt(Buffer.from(stored, "base64"));
	}

	async store(key: string, value: string): Promise<void> {
		if (!this.cipher.available())
			throw new Error(
				"Secure storage is not available on this computer, so HitchQuill will not keep this secret",
			);
		const values = await this.load();
		values[key] = this.cipher.encrypt(value).toString("base64");
		await this.save();
		this.changed(key);
	}

	async delete(key: string): Promise<void> {
		const values = await this.load();
		if (!(key in values)) return;
		delete values[key];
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
			await writeFile(temporary, JSON.stringify(this.values ?? {}), {
				mode: 0o600,
			});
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
