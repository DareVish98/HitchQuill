import { randomUUID } from "node:crypto";
import { mkdir, open, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const CredentialKey = {
	providerApiKey: "hitchquill.provider.apiKey",
	oauthClientSecret: "hitchquill.provider.oauthClientSecret",
	databricksOAuthRefreshToken:
		"hitchquill.provider.databricksOAuthRefreshToken",
	gitlabToken: "hitchquill.gitlab.token",
	sessionEncryptionKey: "hitchquill.session.encryptionKey",
	installationId: "hitchquill.installation.id",
	/** HitchQuill Artifacts client token; issued by the daemon's sign-in flow. */
	artifactServerToken: "hitchquill.artifacts.serverToken",
} as const;

export type CredentialKey = (typeof CredentialKey)[keyof typeof CredentialKey];

export interface SecretStore {
	get(key: string): PromiseLike<string | undefined>;
	store(key: string, value: string): PromiseLike<void>;
	delete(key: string): PromiseLike<void>;
	/** Fires for writes from this or another window (secure storage is
	 * shared by every window of the profile). */
	onDidChange?: (listener: (event: { key: string }) => unknown) => {
		dispose(): unknown;
	};
}

/** The editor's `Memento`: ordinary app storage, not the OS keychain. */
export type PlainStore = {
	get(key: string): string | undefined;
	update(key: string, value: string): PromiseLike<void>;
};

export type DaemonCredentials = {
	/** Only opens chat history an earlier version encrypted; chats are saved as
	 * plain JSON now, so there may be no key and none is ever made. */
	sessionEncryptionKey?: string;
	installationId: string;
	providerApiKey?: string;
	oauthClientSecret?: string;
	databricksRefreshToken?: string;
	gitlabToken?: string;
	artifactServerToken?: string;
};

export type SessionRecoveryKeyExport = {
	format: "hitchquill-session-recovery-key";
	version: 1;
	key: string;
	securityGuidance: string;
};

export class CredentialAccessError extends Error {
	constructor(
		readonly reason: "locked" | "cancelled" | "unavailable" | "timeout",
		options?: ErrorOptions,
	) {
		super(
			reason === "cancelled"
				? "HitchQuill credential access was cancelled. Relaunch HitchQuill to try again."
				: reason === "locked"
					? "HitchQuill could not unlock the login Keychain. Unlock it in Keychain Access, then relaunch HitchQuill."
					: reason === "timeout"
						? "HitchQuill timed out waiting for Keychain access. Check for a pending Keychain prompt (it may be behind another window), approve or deny it, then retry."
						: "HitchQuill could not access secure credential storage.",
			options,
		);
		this.name = "CredentialAccessError";
	}
}

const CREDENTIAL_ACCESS_TIMEOUT_MS = 20_000;

/**
 * All Keychain reads/writes share one serialized queue (see `serialize()`),
 * so a single OS credential prompt that never gets shown/approved -- e.g.
 * dismissed silently, or opened behind another window right as focus moves
 * back from a browser during an OAuth flow -- would otherwise wedge every
 * future credential access for the rest of the session, not just the one
 * call that triggered it.
 */
function withAccessTimeout<T>(promise: PromiseLike<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			reject(new CredentialAccessError("timeout"));
		}, CREDENTIAL_ACCESS_TIMEOUT_MS);
		Promise.resolve(promise).then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

/**
 * The extension host is the sole broker for HitchQuill credentials. Calls are
 * serialized so a locked Keychain cannot produce concurrent OS prompts, and a
 * cancellation is memoized until an explicit user-initiated credential change.
 */
function copyOf(bytes: Buffer | undefined): Buffer | undefined {
	return bytes ? Buffer.from(bytes) : undefined;
}

export class CredentialBroker {
	private readonly values = new Map<CredentialKey, Buffer | undefined>();
	private readonly pending = new Map<
		CredentialKey,
		Promise<Buffer | undefined>
	>();
	private readonly generations = new Map<CredentialKey, number>();
	private accessQueue = Promise.resolve();
	private sessionKey?: Promise<string | undefined>;
	private installationId?: Promise<string>;
	private disposed = false;

	/**
	 * `plain` is the app's own storage. The installation id is a random label,
	 * not a secret, so when `plain` is given it lives there and the keychain is
	 * not asked for it (or written to) on every start.
	 */
	constructor(
		private readonly store: SecretStore,
		private readonly plain?: PlainStore,
	) {}

	async daemonCredentials(options: {
		providerKind: string;
		databricksAuth: string;
	}): Promise<DaemonCredentials> {
		// Chats are saved as plain JSON, so nothing needs a key to start. One that
		// is already stored (made by an earlier version) is handed over so history
		// it encrypted can be opened and rewritten as plain JSON. A key is never
		// made here, and a locked or declined secure store does not stop the
		// daemon: it asks again only if it meets encrypted history.
		const sessionEncryptionKey = await this.existingSessionKey().catch(
			() => undefined,
		);
		const installationId = await this.requireInstallationId();
		const providerApiKey =
			options.providerKind === "local" ||
			options.providerKind === "openai-compatible" ||
			(options.providerKind === "databricks" &&
				options.databricksAuth === "pat")
				? await this.text(CredentialKey.providerApiKey)
				: undefined;
		const oauthClientSecret =
			options.providerKind === "databricks" &&
			options.databricksAuth === "oauth-m2m"
				? await this.text(CredentialKey.oauthClientSecret)
				: undefined;
		const databricksRefreshToken =
			options.providerKind === "databricks" &&
			options.databricksAuth === "oauth-user"
				? await this.text(CredentialKey.databricksOAuthRefreshToken)
				: undefined;
		// Optional sign-ins: a locked or cancelled read of either must not
		// stop the daemon (and so chat) from starting. They're left out, and
		// the features that need them ask for a sign-in.
		const gitlabToken = await this.text(CredentialKey.gitlabToken).catch(
			() => undefined,
		);
		const artifactServerToken = await this.text(
			CredentialKey.artifactServerToken,
		).catch(() => undefined);
		return {
			...(sessionEncryptionKey ? { sessionEncryptionKey } : {}),
			installationId,
			...(providerApiKey ? { providerApiKey } : {}),
			...(oauthClientSecret ? { oauthClientSecret } : {}),
			...(databricksRefreshToken ? { databricksRefreshToken } : {}),
			...(gitlabToken ? { gitlabToken } : {}),
			...(artifactServerToken ? { artifactServerToken } : {}),
		};
	}

	/** Explicit user retry after unlocking or re-enabling secure storage. A
	 * rejected credential read stays memoized until this method is called so
	 * automatic daemon restarts cannot reopen an OS prompt indefinitely. */
	retryCredentialAccess(): void {
		this.assertActive();
		for (const value of this.values.values()) value?.fill(0);
		this.values.clear();
		this.pending.clear();
		this.sessionKey = undefined;
		this.installationId = undefined;
	}

	async exportSessionRecoveryKey(): Promise<SessionRecoveryKeyExport> {
		const key = await this.existingSessionKey();
		if (!key) {
			throw new Error(
				"There is no history key to export. Chats are saved without encryption now; a key only exists on a computer that saved chats with an earlier version.",
			);
		}
		assertRecoveryKey(key);
		return {
			format: "hitchquill-session-recovery-key",
			version: 1,
			key,
			securityGuidance:
				"Store this key like a password. Anyone with the key and history file can read the encrypted transcript. HitchQuill will never upload it automatically.",
		};
	}

	async importSessionRecoveryKey(
		input: SessionRecoveryKeyExport | string,
	): Promise<void> {
		const key = typeof input === "string" ? input : input.key;
		if (
			typeof input !== "string" &&
			(input.format !== "hitchquill-session-recovery-key" ||
				input.version !== 1)
		) {
			throw new Error("Unsupported HitchQuill session recovery-key format");
		}
		assertRecoveryKey(key);
		await this.serialize(async () =>
			withAccessTimeout(
				this.store.store(CredentialKey.sessionEncryptionKey, key),
			),
		);
		this.replace(CredentialKey.sessionEncryptionKey, Buffer.from(key, "utf8"));
		this.sessionKey = Promise.resolve(key);
	}

	async text(key: CredentialKey): Promise<string | undefined> {
		const value = await this.read(key);
		const text = value?.toString("utf8");
		value?.fill(0);
		return text;
	}

	async userSet(key: CredentialKey, value: string): Promise<void> {
		this.assertActive();
		await this.serialize(async () =>
			withAccessTimeout(this.store.store(key, value)),
		);
		this.replace(key, Buffer.from(value, "utf8"));
	}

	/** Updates the cache synchronously (so the next spawn reads the new value
	 * even while the OS write is in flight), then persists it. */
	setNow(key: CredentialKey, value: string | undefined): Promise<void> {
		this.assertActive();
		this.replace(
			key,
			value === undefined ? undefined : Buffer.from(value, "utf8"),
		);
		return this.serialize(async () =>
			withAccessTimeout(
				value === undefined
					? this.store.delete(key)
					: this.store.store(key, value),
			),
		);
	}

	async userDelete(key: CredentialKey): Promise<void> {
		this.assertActive();
		await this.serialize(async () => withAccessTimeout(this.store.delete(key)));
		this.replace(key, undefined);
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		for (const value of this.values.values()) value?.fill(0);
		this.values.clear();
		this.pending.clear();
		this.sessionKey = undefined;
		this.installationId = undefined;
	}

	/** The stored history key, if there is one. Never makes a key. */
	private existingSessionKey(): Promise<string | undefined> {
		this.sessionKey ??= this.read(CredentialKey.sessionEncryptionKey).then(
			(value) => value?.toString("utf8"),
		);
		return this.sessionKey;
	}

	private requireInstallationId(): Promise<string> {
		this.installationId ??= this.loadOrCreateInstallationId();
		return this.installationId;
	}

	private async loadOrCreateInstallationId(): Promise<string> {
		if (this.plain) {
			const known = this.plain.get(CredentialKey.installationId);
			if (known) return known;
			const id = randomUUID();
			await this.plain.update(CredentialKey.installationId, id);
			return id;
		}
		const existing = await this.read(CredentialKey.installationId);
		if (existing) return existing.toString("utf8");
		const id = randomUUID();
		await this.serialize(async () =>
			withAccessTimeout(this.store.store(CredentialKey.installationId, id)),
		);
		this.replace(CredentialKey.installationId, Buffer.from(id, "utf8"));
		return id;
	}

	private read(key: CredentialKey): Promise<Buffer | undefined> {
		this.assertActive();
		// Every caller gets its own copy, taken now. The cached bytes are wiped
		// when a value is replaced or access is retried, and a reader that had
		// been handed the cached buffer itself got a string of NUL bytes (a blank
		// "Bearer" header) if that happened before it resumed.
		if (this.values.has(key))
			return Promise.resolve(copyOf(this.values.get(key)));
		const inFlight = this.pending.get(key);
		if (inFlight) return inFlight.then(copyOf);
		const generation = this.generations.get(key) ?? 0;
		const request = this.serialize(async () => {
			try {
				const value = await withAccessTimeout(this.store.get(key));
				// A value set while this read was in flight is newer than the
				// one storage returned; keep it.
				if ((this.generations.get(key) ?? 0) !== generation)
					return copyOf(this.values.get(key));
				const bytes =
					value === undefined ? undefined : Buffer.from(value, "utf8");
				this.values.set(key, bytes);
				return copyOf(bytes);
			} catch (error) {
				throw credentialError(error);
			}
		});
		// Keep rejected requests memoized. Repeated daemon reconnects must not
		// reopen a cancelled or locked Keychain prompt.
		this.pending.set(key, request);
		void request.then(
			() => this.pending.delete(key),
			() => undefined,
		);
		return request.then(copyOf);
	}

	/** Another window (or this one) wrote `key`: cache what is stored now,
	 * so this window stops handing daemons a value that has since been
	 * rotated, signed out or replaced. */
	adoptStored(key: CredentialKey, value: string | undefined): void {
		if (this.disposed) return;
		this.replace(
			key,
			value === undefined ? undefined : Buffer.from(value, "utf8"),
		);
		if (key === CredentialKey.sessionEncryptionKey) this.sessionKey = undefined;
	}

	private replace(key: CredentialKey, value: Buffer | undefined): void {
		this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
		this.values.get(key)?.fill(0);
		this.values.set(key, value);
		this.pending.delete(key);
	}

	private serialize<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.accessQueue.then(operation, operation);
		this.accessQueue = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	private assertActive(): void {
		if (this.disposed)
			throw new Error("HitchQuill credential broker is disposed");
	}
}

export type CreationLock = <T>(task: () => Promise<T>) => Promise<T>;

/**
 * A mutex across windows (separate extension hosts) built on an exclusive
 * file. Windows restored together on a fresh profile each found no session
 * key, made their own and stored it: the last write won, and history the
 * other windows' daemons encrypted could no longer be read. A lock older
 * than 30s is from a crashed window; past the timeout the task runs anyway
 * rather than hold up startup.
 */
export function fileLock(
	path = join(homedir(), ".hitchquill", "credential-creation.lock"),
	timeoutMs = 15_000,
): CreationLock {
	return async (task) => {
		await mkdir(dirname(path), { recursive: true });
		const deadline = Date.now() + timeoutMs;
		let held = false;
		while (!held) {
			try {
				await (await open(path, "wx")).close();
				held = true;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				const modified = await stat(path).then(
					(info) => info.mtimeMs,
					() => 0,
				);
				if (Date.now() - modified > 30_000) {
					await unlink(path).catch(() => undefined);
					continue;
				}
				if (Date.now() > deadline) break;
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
		}
		try {
			return await task();
		} finally {
			if (held) await unlink(path).catch(() => undefined);
		}
	};
}

/** A daemon client the artifact hub can hand the shared token to. */
export interface ArtifactCredentialTarget {
	readonly running: boolean;
	configureArtifacts(params: {
		serverUrl?: string;
		token?: string | null;
	}): PromiseLike<unknown>;
	setDatabricksRefreshToken?(refreshToken: string): PromiseLike<unknown>;
}

export type ArtifactCredentialUpdate = {
	serverUrl: string;
	token: string | null;
};

/**
 * The single, live source of the HitchQuill Artifacts token for every daemon in
 * this extension host. Daemons keep the token in memory only, so without
 * this a repository daemon that spawned before sign-in (its bootstrap read
 * found no token) stayed signed out until its next spawn. Now:
 * - any daemon's `artifact/credentialUpdated` (sign-in, rotation, sign-out,
 *   expiry) updates the shared broker cache at once, persists it, and is
 *   pushed to every other running daemon;
 * - a daemon that finishes connecting is handed the current token and
 *   server URL, closing the spawn-before-sign-in race.
 */
export class ArtifactCredentialHub {
	/** Set synchronously on every update, so a daemon connecting while the
	 * Keychain write is still in flight gets the newest value, never a stale
	 * cached read that could overwrite a fresh sign-in. */
	private latest?: { token: string | null };
	private readonly targets = new Set<ArtifactCredentialTarget>();
	private readonly listeners = new Set<
		(update: ArtifactCredentialUpdate) => void
	>();

	constructor(
		private readonly broker: CredentialBroker,
		private readonly serverUrl: () => string,
		private readonly log: (message: string) => void = () => undefined,
	) {}

	register(target: ArtifactCredentialTarget): () => void {
		this.targets.add(target);
		return () => this.targets.delete(target);
	}

	/** Fires after any daemon signs in to, rotates or drops the token. */
	onChanged(listener: (update: ArtifactCredentialUpdate) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** A daemon reported a new token, or null after sign-out or expiry. */
	async credentialUpdated(
		source: ArtifactCredentialTarget | undefined,
		update: ArtifactCredentialUpdate,
	): Promise<void> {
		const token = update.token || null;
		this.latest = { token };
		const persisted = this.broker
			.setNow(CredentialKey.artifactServerToken, token ?? undefined)
			.catch((error: unknown) =>
				this.log(
					`[artifacts] Could not update the stored artifact token: ${String(error)}`,
				),
			);
		for (const listener of this.listeners) listener({ ...update, token });
		await Promise.all([
			persisted,
			...[...this.targets]
				.filter((target) => target !== source && target.running)
				.map((target) => this.push(target, { token })),
		]);
	}

	/** A daemon rotated the Databricks sign-in every daemon shares. Databricks
	 * revokes the old refresh token, so a daemon still holding it failed its
	 * next refresh as "sign-in expired" and priced nothing until it restarted.
	 * Store the new one and hand it to every other running daemon. */
	private latestDatabricks?: string;

	/** Secure storage changed, possibly from another window: hand the new
	 * Databricks sign-in or artifact token to this window's daemons. Without
	 * this a rotation or sign-in in one window left the other window's
	 * daemons on a revoked token. */
	async storedValueChanged(
		key: string,
		value: string | undefined,
	): Promise<void> {
		if (key === CredentialKey.databricksOAuthRefreshToken) {
			if (!value || value === this.latestDatabricks) return;
			this.latestDatabricks = value;
			await this.pushDatabricks(undefined, value);
		} else if (key === CredentialKey.artifactServerToken) {
			const token = value ?? null;
			if (this.latest?.token === token) return;
			this.latest = { token };
			for (const listener of this.listeners)
				listener({ serverUrl: this.serverUrl(), token });
			await Promise.all(
				[...this.targets]
					.filter((target) => target.running)
					.map((target) => this.push(target, { token })),
			);
		}
	}

	async databricksRefreshTokenRotated(
		source: ArtifactCredentialTarget | undefined,
		refreshToken: string,
	): Promise<void> {
		this.latestDatabricks = refreshToken;
		const persisted = this.broker
			.userSet(CredentialKey.databricksOAuthRefreshToken, refreshToken)
			.catch((error: unknown) =>
				this.log(
					`[databricks] Could not store the renewed Databricks sign-in: ${String(error)}`,
				),
			);
		await Promise.all([persisted, this.pushDatabricks(source, refreshToken)]);
	}

	private async pushDatabricks(
		source: ArtifactCredentialTarget | undefined,
		refreshToken: string,
	): Promise<void> {
		await Promise.all(
			[...this.targets]
				.filter((target) => target !== source && target.running)
				.map(async (target) => {
					try {
						await target.setDatabricksRefreshToken?.(refreshToken);
					} catch (error) {
						this.log(
							`[databricks] Could not hand the renewed Databricks sign-in to a daemon: ${String(error)}`,
						);
					}
				}),
		);
	}

	/** Explicit sign-out from the host: drop the token everywhere. */
	signedOut(): Promise<void> {
		return this.credentialUpdated(undefined, {
			serverUrl: this.serverUrl(),
			token: null,
		});
	}

	/** A daemon finished connecting: hand it the current token and server. */
	async targetReady(target: ArtifactCredentialTarget): Promise<void> {
		let token: string | null | undefined;
		if (!this.latest)
			try {
				token =
					(await this.broker.text(CredentialKey.artifactServerToken)) ?? null;
			} catch {
				// A locked or cancelled Keychain: the bootstrap read already
				// reported it. Still send the server URL.
				token = undefined;
			}
		// An update that landed during the read wins over the stored value.
		const latest = this.latestUpdate();
		if (latest) token = latest.token;
		await this.push(target, {
			serverUrl: this.serverUrl(),
			...(token === undefined ? {} : { token }),
		});
	}

	private latestUpdate(): { token: string | null } | undefined {
		return this.latest;
	}

	private async push(
		target: ArtifactCredentialTarget,
		params: { serverUrl?: string; token?: string | null },
	): Promise<void> {
		try {
			await target.configureArtifacts(params);
		} catch (error) {
			this.log(
				`[artifacts] Could not hand the artifact sign-in to a daemon: ${String(error)}`,
			);
		}
	}
}

const sharedBrokers = new WeakMap<
	SecretStore,
	{
		broker: CredentialBroker;
		hub: ArtifactCredentialHub;
		refs: number;
		subscription?: { dispose(): unknown };
	}
>();

const brokerKeys = new Set<string>(Object.values(CredentialKey));

/**
 * One broker (and one artifact hub) per secret store, shared by every
 * daemon client in the extension host so a credential written for one
 * daemon is the cached value the next spawn of any daemon reads. Call
 * `release` when the client is disposed; the last release disposes it.
 */
export function acquireSharedCredentials(
	store: SecretStore,
	serverUrl: () => string,
	log?: (message: string) => void,
	plain?: PlainStore,
): {
	broker: CredentialBroker;
	hub: ArtifactCredentialHub;
	release: () => void;
} {
	let entry = sharedBrokers.get(store);
	if (!entry) {
		const broker = new CredentialBroker(store, plain);
		const hub = new ArtifactCredentialHub(broker, serverUrl, log);
		entry = {
			broker,
			hub,
			refs: 0,
			subscription: store.onDidChange?.(({ key }) => {
				if (!brokerKeys.has(key)) return;
				void Promise.resolve(store.get(key)).then(
					(value) => {
						broker.adoptStored(key as CredentialKey, value);
						return hub.storedValueChanged(key, value);
					},
					// A locked store: the next explicit read reports it.
					() => undefined,
				);
			}),
		};
		sharedBrokers.set(store, entry);
	}
	entry.refs += 1;
	const current = entry;
	let released = false;
	return {
		broker: current.broker,
		hub: current.hub,
		release: () => {
			if (released) return;
			released = true;
			current.refs -= 1;
			if (current.refs > 0) return;
			if (sharedBrokers.get(store) === current) sharedBrokers.delete(store);
			current.subscription?.dispose();
			current.broker.dispose();
		},
	};
}

function assertRecoveryKey(key: string): void {
	const canonical = key.trim();
	if (!/^[A-Za-z0-9+/]{43}=$/.test(canonical)) {
		throw new Error(
			"Invalid HitchQuill recovery key. Select an exported 32-byte HitchQuill recovery key.",
		);
	}
	const decoded = Buffer.from(canonical, "base64");
	if (decoded.byteLength !== 32 || decoded.toString("base64") !== canonical) {
		decoded.fill(0);
		throw new Error(
			"Invalid HitchQuill recovery key. Select an exported 32-byte HitchQuill recovery key.",
		);
	}
	decoded.fill(0);
}

function credentialError(error: unknown): CredentialAccessError {
	if (error instanceof CredentialAccessError) return error;
	const message = error instanceof Error ? error.message : String(error);
	const reason = /cancel|canceled|cancelled|user denied/i.test(message)
		? "cancelled"
		: /locked|interaction is not allowed|auth|password|passphrase/i.test(
					message,
				)
			? "locked"
			: "unavailable";
	return new CredentialAccessError(reason, {
		cause: error,
	});
}
