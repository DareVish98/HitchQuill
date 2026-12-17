import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import * as path from "node:path";
import type * as vscode from "vscode";
import { fileLock } from "./credentialBroker";

/**
 * Where HitchQuill keeps its credentials: a file only the signed-in user can read
 * (mode 0600) in the extension's storage, not the macOS keychain.
 *
 * The keychain item is tied to the program that created it, and every release is
 * a different program to it (no Apple team ID), so after every update macOS asked
 * for the login password at the first launch. A file has no such rule. The price
 * is the one chats already pay: anyone who can read the user's files can read
 * these, where the keychain asks for the login password.
 *
 * What an earlier build kept in the keychain is taken over once, key by key, the
 * first time each is asked for (one password prompt on that update), and the
 * keychain is never read for a key again. A profile that never used the keychain
 * (a new user) never touches it.
 */
type Document = {
	version: 1;
	/** Whether to look in the keychain for a key not yet seen: true only for a
	 * profile that existed before this file did. */
	legacy: boolean;
	/** When this file was made; the keychain is looked in for LEGACY_DAYS after. */
	createdAt: number;
	values: Record<string, string>;
	/** Keys already taken over from the keychain (or known to be absent there). */
	checked: string[];
	/** Every key the keychain held has been taken over: it is never read again. */
	migrated?: boolean;
};

const POLL_MS = 3_000;
/** A key nobody asked for in this long was not in use: stop reading the keychain. */
const LEGACY_DAYS = 45;

export class FileSecretStore implements vscode.SecretStorage {
	private readonly listeners = new Set<
		(event: vscode.SecretStorageChangeEvent) => unknown
	>();
	private watching: ReturnType<typeof setInterval> | undefined;
	private lastSeen: Record<string, string> | undefined;
	private writes: Promise<unknown> = Promise.resolve();

	constructor(
		private readonly file: string,
		/** The editor's own secret storage (the keychain), read to take over what
		 * an earlier build kept there. */
		private readonly legacyStore: vscode.SecretStorage | undefined,
		/** Whether this profile existed before this file did. */
		private readonly existingProfile: boolean,
	) {}

	readonly onDidChange: vscode.Event<vscode.SecretStorageChangeEvent> = (
		listener,
		thisArgs,
		disposables,
	) => {
		const bound = thisArgs ? listener.bind(thisArgs) : listener;
		this.listeners.add(bound);
		this.startWatching();
		const disposable = {
			dispose: () => {
				this.listeners.delete(bound);
				if (!this.listeners.size && this.watching) {
					clearInterval(this.watching);
					this.watching = undefined;
				}
			},
		};
		disposables?.push(disposable);
		return disposable;
	};

	async get(key: string): Promise<string | undefined> {
		const document = await this.read();
		const value = document.values[key];
		if (value !== undefined) return value;
		if (
			!document.legacy ||
			document.migrated ||
			document.checked.includes(key) ||
			Date.now() - document.createdAt > LEGACY_DAYS * 86_400_000
		)
			return undefined;
		let taken: string | undefined;
		try {
			taken = await this.legacyStore?.get(key);
		} catch {
			// The keychain said no (or timed out): ask again next time, not never.
			return undefined;
		}
		await this.update((current) => {
			if (taken !== undefined && current.values[key] === undefined)
				current.values[key] = taken;
			if (!current.checked.includes(key)) current.checked.push(key);
		});
		return (await this.read()).values[key];
	}

	/**
	 * Takes over everything the keychain holds, now, in one go (one password
	 * prompt) instead of key by key as each is first asked for: a key asked for
	 * only later, say the old history key when an old chat is opened, would
	 * otherwise read the keychain after some later update and prompt again. A key
	 * the keychain refuses is left for the next start.
	 */
	async migrateAll(): Promise<void> {
		const document = await this.read();
		if (
			!document.legacy ||
			document.migrated ||
			!this.legacyStore ||
			Date.now() - document.createdAt > LEGACY_DAYS * 86_400_000
		)
			return;
		let keys: string[];
		try {
			keys = [...(await this.legacyStore.keys())];
		} catch {
			return;
		}
		let complete = true;
		for (const key of keys) {
			const current = await this.read();
			if (current.values[key] !== undefined || current.checked.includes(key))
				continue;
			await this.get(key);
			if (!(await this.read()).checked.includes(key)) complete = false;
		}
		if (complete)
			await this.update((current) => {
				current.migrated = true;
			});
	}

	async store(key: string, value: string): Promise<void> {
		await this.update((document) => {
			document.values[key] = value;
			if (!document.checked.includes(key)) document.checked.push(key);
		});
		this.emit(key);
	}

	async delete(key: string): Promise<void> {
		await this.update((document) => {
			delete document.values[key];
			if (!document.checked.includes(key)) document.checked.push(key);
		});
		this.emit(key);
	}

	async keys(): Promise<string[]> {
		return Object.keys((await this.read()).values);
	}

	private emit(key: string): void {
		for (const listener of [...this.listeners]) listener({ key });
	}

	private startWatching(): void {
		if (this.watching) return;
		void this.read().then((document) => {
			this.lastSeen ??= { ...document.values };
		});
		this.watching = setInterval(() => {
			void this.read().then((document) => {
				const before = this.lastSeen ?? {};
				const after = document.values;
				this.lastSeen = { ...after };
				for (const key of new Set([
					...Object.keys(before),
					...Object.keys(after),
				]))
					if (before[key] !== after[key]) this.emit(key);
			});
		}, POLL_MS);
		this.watching.unref?.();
	}

	private async read(): Promise<Document> {
		try {
			const parsed = JSON.parse(
				await readFile(this.file, "utf8"),
			) as Partial<Document>;
			if (parsed.version === 1 && parsed.values && parsed.checked)
				return parsed as Document;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		return {
			version: 1,
			legacy: this.existingProfile && this.legacyStore !== undefined,
			createdAt: Date.now(),
			values: {},
			checked: [],
		};
	}

	/** A read-modify-write that no other window can interleave with. */
	private update(change: (document: Document) => void): Promise<void> {
		const run = async () => {
			await mkdir(path.dirname(this.file), { recursive: true });
			await fileLock(`${this.file}.lock`)(async () => {
				const document = await this.read();
				change(document);
				const temporary = `${this.file}.${process.pid}.tmp`;
				await writeFile(temporary, JSON.stringify(document), { mode: 0o600 });
				await rename(temporary, this.file);
			});
		};
		const next = this.writes.then(run, run);
		this.writes = next.catch(() => undefined);
		return next;
	}
}

const stores = new WeakMap<object, FileSecretStore>();

/**
 * The one secret store for this window. Call it before anything else saves
 * state: whether the profile is an existing one is read from what is already
 * there.
 */
export function appSecrets(context: {
	globalStorageUri: { fsPath: string };
	globalState: { keys(): readonly string[] };
	secrets: vscode.SecretStorage;
}): FileSecretStore {
	const existing = stores.get(context);
	if (existing) return existing;
	const file = path.join(context.globalStorageUri.fsPath, "secrets.json");
	const store = new FileSecretStore(
		file,
		context.secrets,
		context.globalState.keys().length > 0,
	);
	stores.set(context, store);
	return store;
}
