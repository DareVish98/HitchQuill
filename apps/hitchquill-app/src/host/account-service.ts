/**
 * The account side of the app's main process: who is signed in, the
 * work-account sign-in (the daemon's browser sign-in to the team server), the
 * Databricks sign-in, the model provider, feedback, support details, update
 * checks and desktop notifications. Tokens and keys stay here and in the
 * daemons; the page only ever gets yes/no answers and display names.
 *
 * Credentials go through HitchQuill Code's own broker and hub
 * (@shell/credentialBroker), backed by the app's encrypted store, so every
 * daemon the app talks to gets the same sign-in.
 */
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { HitchQuillClient } from "@hitchquill/client";
import {
	type SignedUpdateManifest,
	selectUpdateDecision,
	type TrustedUpdateKey,
	type UpdateArtifact,
	verifyUpdateManifest,
} from "@hitchquill/core/update";
import type { ProviderModel } from "@hitchquill/protocol";
import { supportDetails, tailLogFile } from "@shell/crashRecovery";
import {
	ArtifactCredentialHub,
	type ArtifactCredentialTarget,
	CredentialBroker,
	CredentialKey,
	type SecretStore,
} from "@shell/credentialBroker";
import {
	type AccountConfig,
	accountConfig,
	type BuildConfig,
	daemonAccountEnv,
	type ProviderSettings,
	providerProfile,
	updateUrl,
} from "./account-config.js";
import type { HostContext } from "./types.js";

/** Who is signed in, as the team server last said (not a secret). */
export type Identity = {
	/** "<tenant>/<user>" on the team server: whose opt-ins apply. */
	userId?: string;
	name?: string;
	email?: string;
	admin?: boolean;
	edition?: "business" | "developer";
};

export type DesktopNotice = { title: string; body: string };

export type AccountDeps = {
	store: SecretStore;
	build: BuildConfig;
	env: NodeJS.ProcessEnv;
	fetch: typeof fetch;
	/** Opens a sign-in or other page in the system browser. */
	openBrowser(url: string): Promise<boolean>;
	clipboard(text: string): Promise<void>;
	/** Shows a desktop notification; resolves true once it was clicked. */
	notify?(notice: DesktopNotice): Promise<"clicked" | "closed" | "unsupported">;
	focused(): boolean;
	focusWindow(): void;
	quit(): void;
	signInToDatabricks(options: {
		workspaceUrl: string;
		openBrowser: (url: string) => Promise<boolean> | boolean;
		signal?: AbortSignal;
	}): Promise<{ refreshToken: string }>;
	/** Keeps the daemon setup (no secrets) where the hqai CLI reads it, so a
	 * terminal chat uses the same provider and models (hitchquill-cli app-env.ts). */
	saveCliEnv?(env: Record<string, string>): void;
	/** update-trusted-keys.json shipped with the build, if any. */
	bundledUpdateKeys?: unknown[];
	platform?: string;
	arch?: string;
	signInTimeoutMs?: number;
};

const SIGN_IN_TIMEOUT_MS = 5 * 60_000;

/** Where a folder's supervised daemon logs (as @hitchquill/client's
 * supervisedTransport names it). */
export function daemonLogPath(env: NodeJS.ProcessEnv, folder: string): string {
	const key = createHash("sha256")
		.update(resolve(folder))
		.digest("hex")
		.slice(0, 20);
	return resolve(
		env.HITCHQUILL_STATE_HOME ?? homedir(),
		".hitchquill",
		"daemon",
		`${key}.log`,
	);
}

/** A sign-in link the daemon handed back: https, or http on localhost. */
export function safeSignInUrl(value: string): string {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error("The server returned an unusable sign-in link");
	}
	if (
		url.protocol !== "https:" &&
		!(url.protocol === "http:" && url.hostname === "localhost")
	)
		throw new Error("The server returned an unsafe sign-in link");
	return url.toString();
}

/** The line under the name in the profile menu (as HitchQuill Code says it). */
export function statusLine(
	identity: Identity,
	workAccount: boolean,
	signedIn: boolean,
): string {
	if (signedIn && (identity.name || identity.email))
		return workAccount ? "Signed in with Azure AD" : "Signed in";
	return workAccount ? "Not signed in" : "Working on this computer";
}

export class AccountService {
	readonly broker: CredentialBroker;
	readonly hub: ArtifactCredentialHub;
	private readonly attached = new Map<
		HitchQuillClient,
		{ folder: string; dispose: () => void }
	>();
	private signedInNow = false;
	private signingIn: { cancel: () => void } | undefined;
	private databricksBusy = false;
	private readonly ready: Promise<void>;

	constructor(
		private readonly context: HostContext,
		private readonly deps: AccountDeps,
	) {
		this.broker = new CredentialBroker(deps.store, {
			get: (key) => context.settings.get<string>(key),
			update: (key, value) => context.settings.set(key, value),
		});
		this.hub = new ArtifactCredentialHub(
			this.broker,
			() => this.config().serverUrl || "http://localhost:4310",
		);
		this.hub.onChanged((update) => {
			const signedIn = Boolean(update.token);
			const changed = signedIn !== this.signedInNow;
			this.signedInNow = signedIn;
			void (signedIn ? this.refreshIdentity() : this.forgetIdentity()).then(
				() => {
					if (changed) this.context.send("account", { change: "status" });
				},
			);
		});
		this.ready = this.broker
			.text(CredentialKey.artifactServerToken)
			.then((token) => {
				this.signedInNow = Boolean(token);
			})
			.catch(() => undefined);
	}

	config(): AccountConfig {
		return accountConfig(
			this.deps.build,
			this.context.settings.get<ProviderSettings>("provider"),
			this.deps.env,
			this.context.settings.get<boolean>("loginRequired") === true,
		);
	}

	/** The account part of a daemon's environment (for host/folders.ts). */
	daemonEnv(): Record<string, string> {
		const env = daemonAccountEnv(this.config(), this.deps.build);
		this.deps.saveCliEnv?.(env);
		return env;
	}

	/** The credentials a daemon is started with, for its credential pipe. */
	daemonCredentials() {
		const { provider } = this.config();
		return this.broker.daemonCredentials({
			providerKind: provider.kind,
			databricksAuth: provider.databricksAuth,
		});
	}

	/** Hands a daemon the current sign-in, and keeps it in step from now on. */
	async attach(folder?: string): Promise<HitchQuillClient> {
		const client = await this.context.client(folder);
		if (this.attached.has(client)) return client;
		const target: ArtifactCredentialTarget = {
			get running() {
				return true;
			},
			configureArtifacts: (params) => client.configureArtifacts(params),
			setDatabricksRefreshToken: (token) =>
				client.setDatabricksRefreshToken(token),
		};
		const disposers = [
			this.hub.register(target),
			client.onArtifactCredentialUpdated((update) => {
				void this.hub.credentialUpdated(target, update);
			}),
			client.onDatabricksOAuthRefreshTokenRotated((token) => {
				void this.hub.databricksRefreshTokenRotated(target, token);
			}),
			client.onDatabricksSignInNeeded((reason) => {
				this.context.send("account", { databricksNeeded: reason });
			}),
		];
		this.attached.set(client, {
			folder: folder ?? "",
			dispose: () => {
				for (const dispose of disposers) dispose();
			},
		});
		await this.hub.targetReady(target);
		return client;
	}

	async signedIn(): Promise<boolean> {
		await this.ready;
		return this.signedInNow;
	}

	identity(): Identity {
		return this.context.settings.get<Identity>("account") ?? {};
	}

	private async token(): Promise<string | undefined> {
		return (
			(await this.broker
				.text(CredentialKey.artifactServerToken)
				.catch(() => undefined)) ?? undefined
		);
	}

	private async serverGet<T>(path: string, token: string): Promise<T> {
		const response = await this.deps.fetch(
			`${this.config().serverUrl}${path}`,
			{
				headers: {
					authorization: `Bearer ${token}`,
					accept: "application/json",
				},
				redirect: "manual",
				signal: AbortSignal.timeout(10_000),
			},
		);
		if (!response.ok) throw new Error(`HTTP ${response.status} for ${path}`);
		return (await response.json()) as T;
	}

	/** Reads the name, email, roles and edition from the team server. */
	async refreshIdentity(): Promise<Identity> {
		const token = await this.token();
		if (!token || !this.config().serverUrl) return this.identity();
		try {
			const me = await this.serverGet<{
				edition?: unknown;
				roles?: unknown;
				name?: unknown;
				email?: unknown;
				tenantId?: unknown;
				userId?: unknown;
			}>("/auth/me", token);
			const userId =
				typeof me.tenantId === "string" && typeof me.userId === "string"
					? `${me.tenantId}/${me.userId}`
					: undefined;
			const name =
				typeof me.name === "string" && me.name.trim()
					? me.name.trim()
					: undefined;
			const email =
				typeof me.email === "string" && me.email.trim()
					? me.email.trim()
					: undefined;
			const identity: Identity = {
				...(userId ? { userId } : {}),
				...((name ?? email) ? { name: name ?? email } : {}),
				...(email ? { email } : {}),
				admin: Array.isArray(me.roles) && me.roles.includes("admin"),
				edition: me.edition === "business" ? "business" : "developer",
			};
			const before = this.identity().userId;
			await this.context.settings.set("account", identity);
			// Someone else now: the browser line is theirs only if they say so.
			if (before !== identity.userId)
				await this.context.remoteControl?.accountChanged();
			return identity;
		} catch {
			return this.identity();
		}
	}

	private async forgetIdentity(): Promise<void> {
		await this.context.settings.set("account", undefined);
		// Signed out: no browser reaches this computer any more.
		await this.context.remoteControl?.accountChanged();
	}

	async status() {
		const config = this.config();
		await this.attach().catch(() => undefined);
		const signedIn = await this.signedIn();
		const identity = signedIn ? this.identity() : {};
		const apiKey = await this.broker
			.text(CredentialKey.providerApiKey)
			.catch(() => undefined);
		const databricks = await this.broker
			.text(CredentialKey.databricksOAuthRefreshToken)
			.catch(() => undefined);
		const saved = this.context.settings.get<ProviderSettings>("provider");
		return {
			workAccount: config.loginRequired,
			server: Boolean(config.serverUrl),
			signedIn,
			signingIn: Boolean(this.signingIn),
			...(identity.name ? { name: identity.name } : {}),
			...(identity.email && identity.email !== identity.name
				? { email: identity.email }
				: {}),
			admin: identity.admin === true,
			edition: identity.edition ?? "business",
			status: statusLine(identity, config.loginRequired, signedIn),
			provider: {
				kind: config.provider.kind,
				baseUrl: config.provider.baseUrl,
				localServer: config.provider.localServer,
				databricksHost: config.provider.databricksHost,
				databricksAuth: config.provider.databricksAuth,
				databricksCliProfile: config.provider.databricksCliProfile,
				hasApiKey: Boolean(apiKey),
				databricksSignedIn: Boolean(databricks),
				setUp: Boolean(saved?.completedAt),
				fake: config.fakeProvider,
			},
			notifications: this.context.settings.get("notifications") ?? {},
			themeColours: this.context.settings.get("themeColours") ?? {},
			updates: Boolean(config.updates.endpoint),
		};
	}

	/** The work-account sign-in: the daemon makes the PKCE link, the system
	 * browser signs in, and the token comes back to the daemon, then here. */
	async signIn(): Promise<{ url: string }> {
		if (!this.config().serverUrl)
			throw new Error("This build has no team server to sign in to");
		this.signingIn?.cancel();
		const client = await this.attach();
		const { authorizeUrl } = await client.signInArtifacts();
		const url = safeSignInUrl(authorizeUrl);
		let stop = () => {};
		const arrived = new Promise<boolean>((done) => {
			const timer = setTimeout(
				() => done(false),
				this.deps.signInTimeoutMs ?? SIGN_IN_TIMEOUT_MS,
			);
			const off = this.hub.onChanged((update) => {
				if (update.token) done(true);
			});
			stop = () => {
				clearTimeout(timer);
				off();
				done(false);
			};
		});
		const attempt = { cancel: () => stop() };
		this.signingIn = attempt;
		void arrived.then(async (ok) => {
			stop();
			if (this.signingIn === attempt) this.signingIn = undefined;
			if (ok) await this.refreshIdentity();
			this.context.send("account", {
				change: "status",
				signIn: ok ? "done" : "ended",
			});
		});
		if (!(await this.deps.openBrowser(url))) {
			return { url };
		}
		this.context.send("account", { change: "status" });
		return { url };
	}

	cancelSignIn(): void {
		this.signingIn?.cancel();
		this.signingIn = undefined;
	}

	/** Runs that are working in the daemons this app talks to. */
	async workingRuns(): Promise<number> {
		let count = 0;
		for (const client of this.attached.keys())
			count += await client
				.listSessionSummaries({ limit: 1000 })
				.then((rows) => rows.filter((row) => row.isRunning).length)
				.catch(() => 0);
		return count;
	}

	/** Restarts every daemon the app talks to, so none keeps an old setting or
	 * credential in memory. */
	async restartDaemons(): Promise<{ restarted: number; failed: string[] }> {
		if (!this.attached.size) await this.attach().catch(() => undefined);
		const failed: string[] = [];
		let restarted = 0;
		await Promise.all(
			[...this.attached.entries()].map(async ([client, { folder }]) => {
				try {
					await client.rpc.transport.restart?.();
					await client.initialize();
					restarted++;
				} catch (error) {
					failed.push(
						`${folder || "Personal"}: ${String((error as Error)?.message ?? error).split("\n")[0]}`,
					);
				}
			}),
		);
		this.context.send("account", { change: "connection" });
		return { restarted, failed };
	}

	/** Sign out: the team server and Databricks on this computer. Chats and
	 * files stay. Every daemon restarts so none keeps a token in memory. */
	async signOut(): Promise<void> {
		this.cancelSignIn();
		const client = await this.attach().catch(() => undefined);
		if (client) {
			await client.signOutArtifacts().catch(() => undefined);
		}
		await this.hub.signedOut();
		await this.broker.userDelete(CredentialKey.databricksOAuthRefreshToken);
		await this.forgetIdentity();
		this.signedInNow = false;
		await this.restartDaemons();
		this.context.send("account", { change: "status" });
	}

	async signInToDatabricks(): Promise<void> {
		if (this.databricksBusy)
			throw new Error("A Databricks sign-in is already in progress");
		const host = this.config().provider.databricksHost;
		if (!host)
			throw new Error("Set the Databricks workspace URL before signing in");
		this.databricksBusy = true;
		let refreshToken: string;
		try {
			({ refreshToken } = await this.deps.signInToDatabricks({
				workspaceUrl: host,
				openBrowser: (url) => this.deps.openBrowser(url),
			}));
		} finally {
			this.databricksBusy = false;
		}
		// Store it before the provider says oauth-user, so no daemon starts
		// with the new mode and an old or missing sign-in.
		await this.attach().catch(() => undefined);
		await this.hub.databricksRefreshTokenRotated(undefined, refreshToken);
		const saved = this.context.settings.get<ProviderSettings>("provider") ?? {};
		if (saved.databricksAuth !== "oauth-user")
			await this.context.settings.set("provider", {
				...saved,
				databricksAuth: "oauth-user",
			});
		await this.restartDaemons();
		// Wherever it was started from, a notice asking for it can go now.
		this.context.send("account", { databricksSignedIn: true });
		this.context.send("account", { change: "status" });
	}

	/** Saves a provider choice: the settings, and the key in secure storage. */
	async saveProvider(
		settings: ProviderSettings,
		apiKey: string | undefined | null,
	): Promise<void> {
		if (apiKey) await this.broker.userSet(CredentialKey.providerApiKey, apiKey);
		else if (apiKey === null)
			await this.broker.userDelete(CredentialKey.providerApiKey);
		const saved = this.context.settings.get<ProviderSettings>("provider") ?? {};
		await this.context.settings.set("provider", { ...saved, ...settings });
	}

	async testProvider() {
		const config = this.config();
		const client = await this.attach();
		if (config.fakeProvider)
			return {
				ok: true,
				message: "The test model is ready.",
				latencyMs: 0,
				issues: [] as string[],
			};
		const profile = providerProfile(config, {
			apiKey:
				(await this.broker.text(CredentialKey.providerApiKey)) ?? undefined,
			databricksRefreshToken:
				(await this.broker.text(CredentialKey.databricksOAuthRefreshToken)) ??
				undefined,
		});
		const result = await client.testProvider({ profile });
		return {
			ok: result.ok,
			message: result.message,
			latencyMs: result.latencyMs,
			...(result.selectedModel ? { model: result.selectedModel } : {}),
			...(result.modelsDiscovered !== undefined
				? { models: result.modelsDiscovered }
				: {}),
			issues: [
				...result.issues.map((issue) => issue.message),
				...result.diagnostics,
			].slice(0, 8),
		};
	}

	/** The provider's chat models, as its daemon lists them (kept ten
	 * minutes); none before the provider is set up or when it can't answer. */
	async models(): Promise<ProviderModel[]> {
		const config = this.config();
		if (config.fakeProvider) return [];
		if (this.modelsCache && Date.now() - this.modelsCache.at < 10 * 60_000)
			return this.modelsCache.models;
		try {
			const client = await this.attach();
			const profile = await this.modelProfile(config);
			const { models } = await client.listProviderModels({ profile });
			const chat = models.filter((model) => model.supportsChat !== false);
			this.modelsCache = { at: Date.now(), models: chat };
			return chat;
		} catch {
			return this.modelsCache?.models ?? [];
		}
	}
	private modelsCache: { at: number; models: ProviderModel[] } | undefined;

	/** The provider profile the model list and effort levels are read with. */
	private async modelProfile(config: ReturnType<AccountService["config"]>) {
		const proxy = await this.context.modelProxyProfile?.();
		return proxy
			? ({
					kind: "databricks",
					id: "databricks",
					workspaceUrl: proxy.workspaceUrl,
					apiMode: "serving-endpoints",
					auth: { type: "databricks-pat", token: proxy.token },
				} as ReturnType<typeof providerProfile>)
			: providerProfile(config, {
					apiKey:
						(await this.broker.text(CredentialKey.providerApiKey)) ?? undefined,
					databricksRefreshToken:
						(await this.broker.text(
							CredentialKey.databricksOAuthRefreshToken,
						)) ?? undefined,
				});
	}

	/**
	 * The reasoning effort levels the provider takes for one model: [] when it
	 * takes none, undefined when the provider can't say.
	 */
	async modelEfforts(model: string): Promise<string[] | undefined> {
		const cached = this.effortsCache.get(model);
		if (cached && Date.now() - cached.at < 10 * 60_000) return cached.levels;
		const config = this.config();
		if (config.fakeProvider) return undefined;
		try {
			const client = await this.attach();
			const profile = await this.modelProfile(config);
			const result = await client.getProviderCapabilities({ profile, model });
			const found = result.models.find((item) => item.id === model);
			if (!found) return undefined;
			const levels = found.supportsReasoningEffort
				? found.reasoningEffortLevels
				: [];
			if (levels) this.effortsCache.set(model, { at: Date.now(), levels });
			return levels;
		} catch {
			return cached?.levels;
		}
	}
	private effortsCache = new Map<string, { at: number; levels: string[] }>();

	async markProviderDone(): Promise<void> {
		const saved = this.context.settings.get<ProviderSettings>("provider") ?? {};
		await this.context.settings.set("provider", {
			...saved,
			completedAt: new Date().toISOString(),
		});
	}

	/** The connection to the home folder's daemon, for the footer. */
	async connection(): Promise<"connected" | "disconnected"> {
		try {
			const client = await this.attach();
			await client.daemonHealth();
			return "connected";
		} catch {
			return "disconnected";
		}
	}

	/** The same report HitchQuill Code copies: version, system, the daemon's
	 * state and its recent log with credentials removed. */
	async supportDetails(): Promise<string> {
		const home = homedir();
		const folders = await this.context.folders();
		const homeFolder = folders.find((folder) => folder.home)?.path ?? home;
		const log = await tailLogFile(
			daemonLogPath(this.deps.env, homeFolder),
			60,
			home,
		);
		const state = await this.connection();
		return supportDetails({
			appVersion: this.context.appVersion,
			edition: `app (${this.identity().edition ?? "business"} user)`,
			platform: `${this.deps.platform ?? process.platform} ${this.deps.arch ?? process.arch}`,
			readiness: { state: state === "connected" ? "ready" : "stopped" },
			log,
		});
	}

	async copySupportDetails(): Promise<void> {
		await this.deps.clipboard(await this.supportDetails());
	}

	/** The team server and this person's sign-in, for the computer's line
	 * to it (relay-client.ts); or why there is none. */
	async relayServer(): Promise<
		{ serverUrl: string; token: string } | { problem: string }
	> {
		const { serverUrl } = this.config();
		if (!serverUrl) return { problem: "This build has no team server" };
		const token = await this.token();
		if (!token) return { problem: "Sign in to HitchQuill first" };
		return { serverUrl, token };
	}

	/** The team server's address, when the build has one. */
	serverUrl(): string | undefined {
		return this.config().serverUrl || undefined;
	}

	private async withToken(): Promise<string> {
		if (!this.config().serverUrl)
			throw new Error("This build has no team server");
		const token = await this.token();
		if (!token) throw new Error("Sign in to HitchQuill first");
		return token;
	}

	async sendFeedback(
		text: string,
		files: Array<{ name: string; contentType: string; base64: string }>,
	): Promise<void> {
		const token = await this.withToken();
		const response = await this.deps.fetch(
			`${this.config().serverUrl}/v1/feedback`,
			{
				method: "POST",
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({
					text,
					appVersion: this.context.appVersion,
					...(files.length ? { attachments: files } : {}),
				}),
				redirect: "manual",
				signal: AbortSignal.timeout(60_000),
			},
		);
		if (response.status === 413)
			throw new Error(
				"The files are too large (5 files, 5 MB each, 8 MB total)",
			);
		if (!response.ok)
			throw new Error(`Could not send it (HTTP ${response.status})`);
	}

	async myFeedback(): Promise<{
		signedIn: boolean;
		items: unknown[];
		error?: string;
	}> {
		const token = this.config().serverUrl ? await this.token() : undefined;
		if (!token) return { signedIn: false, items: [] };
		try {
			const { feedback } = await this.serverGet<{ feedback: unknown[] }>(
				"/v1/feedback/mine",
				token,
			);
			return { signedIn: true, items: Array.isArray(feedback) ? feedback : [] };
		} catch {
			return {
				signedIn: true,
				items: [],
				error: "Couldn't load your feedback. Try again in a moment.",
			};
		}
	}

	async replyToFeedback(id: string, text: string): Promise<void> {
		const token = await this.withToken();
		const response = await this.deps.fetch(
			`${this.config().serverUrl}/v1/feedback/${encodeURIComponent(id)}/replies`,
			{
				method: "POST",
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({ text }),
				redirect: "manual",
				signal: AbortSignal.timeout(15_000),
			},
		);
		if (response.status === 429) throw new Error("Too many messages at once");
		if (response.status === 404)
			throw new Error("That feedback is no longer there");
		if (response.status === 409)
			throw new Error("This conversation is full; send new feedback instead");
		if (!response.ok)
			throw new Error(`Could not send it (HTTP ${response.status})`);
	}

	/** The newest version for this build's channel, checked against its
	 * signing keys. Installing is the app's updater's job; this says what is
	 * there and where its notes are. */
	async checkForUpdates(): Promise<
		| { status: "no-source" | "no-keys" | "up-to-date" }
		| {
				status: "available";
				version: string;
				notes: boolean;
				download: boolean;
				/** This build can be downloaded and installed in place. */
				install: boolean;
		  }
		| { status: "failed"; message: string }
	> {
		const { updates } = this.config();
		if (!updates.endpoint) return { status: "no-source" };
		const keys = [
			...updates.trustedKeys,
			...(this.deps.bundledUpdateKeys ?? []),
		] as TrustedUpdateKey[];
		if (!keys.length) return { status: "no-keys" };
		try {
			const response = await this.deps.fetch(
				updateUrl(updates.endpoint, updates.channel),
				{
					headers: { accept: "application/json" },
					signal: AbortSignal.timeout(20_000),
				},
			);
			if (!response.ok)
				throw new Error(`The update source answered HTTP ${response.status}`);
			const manifest = (await response.json()) as SignedUpdateManifest;
			const sequence = this.context.settings.get<number>("updateSequence") ?? 0;
			verifyUpdateManifest(manifest, {
				trustedKeys: keys,
				channel: updates.channel,
				currentSequence: sequence,
			});
			const installationId =
				this.context.settings.get<string>(CredentialKey.installationId) ??
				"app";
			const decision = selectUpdateDecision(manifest, {
				currentVersion: this.context.appVersion,
				currentSequence: sequence,
				installationId,
			});
			if (decision.kind === "none") return { status: "up-to-date" };
			const arch = this.deps.arch ?? process.arch;
			const artifact = manifest.artifacts.find(
				(item) =>
					item.component === "hitchquill-app" &&
					(item.platform === (this.deps.platform ?? process.platform) ||
						item.platform === "any") &&
					(item.architecture === arch || item.architecture === "any"),
			);
			this.latestUpdate = {
				notes: manifest.releaseNotesUrl,
				...(artifact ? { download: artifact.url } : {}),
			};
			const download = Boolean(artifact && /^https:\/\//.test(artifact.url));
			this.candidate =
				artifact && download
					? { version: decision.version, sequence: manifest.sequence, artifact }
					: undefined;
			return {
				status: "available",
				version: decision.version,
				notes: /^https:\/\//.test(manifest.releaseNotesUrl),
				download,
				install:
					Boolean(this.candidate) && artifact?.name.endsWith(".zip") === true,
			};
		} catch (error) {
			return {
				status: "failed",
				message: String((error as Error)?.message ?? error),
			};
		}
	}

	private latestUpdate: { notes: string; download?: string } | undefined;
	private candidate:
		| { version: string; sequence: number; artifact: UpdateArtifact }
		| undefined;

	/** What the last check found to install, if anything. */
	updateCandidate() {
		return this.candidate;
	}

	async openUpdate(which: "notes" | "download"): Promise<void> {
		const url =
			which === "notes"
				? this.latestUpdate?.notes
				: this.latestUpdate?.download;
		if (!url || !/^https:\/\//.test(url))
			throw new Error("Check for updates first");
		await this.deps.openBrowser(url);
	}

	async openDashboard(): Promise<void> {
		const { serverUrl } = this.config();
		if (!serverUrl) throw new Error("This build has no team server");
		await this.deps.openBrowser(serverUrl);
	}

	/** Checks this person's usage against what the team server recorded. */
	async reconcileUsage() {
		const client = await this.attach();
		return client.reconcileUsage();
	}

	/** A desktop notification while the window is in the background; a click
	 * brings the window forward and tells the page what to open. */
	async notify(
		notice: DesktopNotice & { open?: Record<string, string> },
		force = false,
	): Promise<{ shown: boolean; reason?: string }> {
		if (!force && this.deps.focused())
			return { shown: false, reason: "focused" };
		if (!this.deps.notify) return { shown: false, reason: "unsupported" };
		const shown = this.deps.notify({ title: notice.title, body: notice.body });
		void shown.then((result) => {
			if (result !== "clicked") return;
			this.deps.focusWindow();
			if (notice.open) this.context.send("account", { open: notice.open });
		});
		const early = await Promise.race([
			shown,
			new Promise<undefined>((done) => setTimeout(() => done(undefined), 300)),
		]);
		return early === "unsupported"
			? { shown: false, reason: "unsupported" }
			: { shown: true };
	}

	quit(): void {
		this.deps.quit();
	}
}
