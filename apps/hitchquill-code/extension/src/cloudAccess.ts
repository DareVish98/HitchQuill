import type { CloudConnection, HitchQuillAgent } from "@hitchquill/sdk";

/**
 * The person's sign-ins for cloud tasks (Library > Sign-ins). A sign-in is made
 * once, here, in the browser; the server then holds it encrypted and keeps it
 * fresh, so a task that runs while nobody is at the computer still works. This
 * app keeps nothing: the refresh token goes to the server and is dropped, since
 * Databricks ends a refresh token the moment the server renews it.
 */

export type DatabricksSignIn = {
	workspaceUrl: string;
	refreshToken: string;
	clientId: string;
};

/** A Slack sign-in made for a cloud task: the app's own client id and the
 * refresh token to hand to the server. */
export type SlackSignIn = { refreshToken: string; clientId: string };

export type CloudAccessDeps = {
	/** A client for the person's server, or undefined when not signed in. */
	agent(): Promise<HitchQuillAgent | undefined>;
	isBusiness(): boolean;
	/** Opens the browser for the Databricks sign-in of this workspace. */
	signIn(workspaceUrl: string): Promise<DatabricksSignIn>;
	/** Opens the browser for a Slack sign-in, when the admin set Slack up. */
	signInSlack?(): Promise<SlackSignIn>;
	/** Whether the admin's catalog has a Slack app to sign in with. */
	slackAvailable?(): boolean;
	/** The workspace configured for the model, offered as the default. */
	defaultHost(): string;
	/** Tells the person something once. */
	notify?(message: string): void;
	/** Opens an address in the person's browser (an OAuth sign-in). */
	openUrl?(url: string): Promise<void>;
};

/** A sign-in the person defines in Library, Sign-ins. */
export type CustomSigninInput = {
	name: string;
	host: string;
	auth: "bearer" | "basic" | "header" | "oauth";
	env: string;
	header?: string;
	username?: string;
	/** bearer, basic or header: the token (basic: the password). */
	token?: string;
	authorizeUrl?: string;
	tokenUrl?: string;
	clientId?: string;
	clientSecret?: string;
	scopes?: string;
};

/** What may change on a sign-in the person has (cloud-connection-routes.ts). */
export type SigninChange = {
	name?: string;
	host?: string;
	token?: string;
	env?: string;
	header?: string;
	username?: string;
	scopes?: string;
};

export type SignInsSnapshot = {
	available: boolean;
	reason?: string;
	connections: CloudConnection[];
	consent: string;
	defaultHost: string;
	/** The admin set Slack up, so a Slack sign-in can be made here. */
	slackAvailable: boolean;
	/** Where an OAuth sign-in the person defines comes back to. */
	oauthRedirectUri?: string;
	/** The server's own GitLab sign-in in the browser, when it has one. */
	gitlabSignInUrl?: string;
	gitHosts?: string[];
	error?: string;
};

export class CloudAccessService {
	private lastError: string | undefined;
	private readonly listeners = new Set<(event: unknown) => unknown>();
	private readonly told = new Set<string>();

	constructor(private readonly deps: CloudAccessDeps) {}

	/** Calls `listener` whenever the list may have changed. */
	readonly onDidChange = (listener: (event: unknown) => unknown) => {
		this.listeners.add(listener);
		return { dispose: () => void this.listeners.delete(listener) };
	};

	private changed() {
		for (const listener of this.listeners) listener(undefined);
	}

	async snapshot(): Promise<SignInsSnapshot> {
		const base = {
			connections: [] as CloudConnection[],
			consent: "",
			defaultHost: this.deps.defaultHost(),
			slackAvailable: Boolean(
				this.deps.signInSlack && this.deps.slackAvailable?.(),
			),
		};
		if (this.deps.isBusiness())
			return {
				...base,
				available: false,
				reason: "Cloud tasks are for developers.",
			};
		const agent = await this.deps.agent();
		if (!agent)
			return {
				...base,
				available: false,
				reason: "Sign in to HitchQuill to use cloud tasks.",
			};
		try {
			const listed = await agent.listCloudConnections();
			return {
				...base,
				available: true,
				connections: listed.connections,
				consent: listed.consent,
				...(listed.oauthRedirectUri
					? { oauthRedirectUri: listed.oauthRedirectUri }
					: {}),
				...(listed.gitlabSignInUrl
					? { gitlabSignInUrl: listed.gitlabSignInUrl }
					: {}),
				...(listed.gitHosts?.length ? { gitHosts: listed.gitHosts } : {}),
				...(this.lastError ? { error: this.lastError } : {}),
			};
		} catch (error) {
			const status = (error as { status?: number }).status;
			if (status === 503 || status === 404)
				return {
					...base,
					available: false,
					reason:
						"This HitchQuill server is not set up to keep sign-ins for cloud tasks.",
				};
			if (status === 403)
				return {
					...base,
					available: false,
					reason: "Cloud tasks are for developers.",
				};
			return {
				...base,
				available: false,
				reason: "HitchQuill could not reach the server.",
			};
		}
	}

	private async run(work: (agent: HitchQuillAgent) => Promise<void>) {
		this.lastError = undefined;
		try {
			const agent = await this.deps.agent();
			if (!agent) throw new Error("Sign in to HitchQuill to use cloud tasks.");
			await work(agent);
		} catch (error) {
			this.lastError = error instanceof Error ? error.message : String(error);
		}
		this.changed();
	}

	/** Signs in to a workspace and hands the sign-in to the server. */
	async add(name: string, host: string): Promise<void> {
		await this.run(async (agent) => {
			const workspaceUrl = host.trim();
			if (!workspaceUrl) throw new Error("Give the workspace address.");
			const signedIn = await this.deps.signIn(workspaceUrl);
			await agent.addCloudConnection({
				name: name.trim(),
				host: signedIn.workspaceUrl,
				refreshToken: signedIn.refreshToken,
				clientId: signedIn.clientId,
			});
		});
	}

	/** Signs in to Slack once for cloud tasks and hands the sign-in to the
	 * server. It is separate from the one this computer uses for chats. */
	async addSlack(): Promise<void> {
		await this.run(async (agent) => {
			if (!this.deps.signInSlack || !this.deps.slackAvailable?.())
				throw new Error("Your admin has not set Slack up for HitchQuill.");
			const signedIn = await this.deps.signInSlack();
			await agent.addCloudConnection({
				kind: "slack",
				name: "slack",
				refreshToken: signedIn.refreshToken,
				clientId: signedIn.clientId,
			});
		});
	}

	/** A sign-in the person defines for any service: a pasted token goes to
	 * the server; an OAuth one opens the service's sign-in in the browser and
	 * comes back to the server. */
	async addCustom(input: CustomSigninInput): Promise<void> {
		await this.run(async (agent) => {
			const name = input.name.trim();
			const env = input.env.trim().toUpperCase();
			if (input.auth === "oauth") {
				if (!this.deps.openUrl)
					throw new Error("This window can't open a browser to sign in.");
				const started = await agent.startCustomOauth({
					name,
					host: input.host.trim(),
					env,
					authorizeUrl: (input.authorizeUrl ?? "").trim(),
					tokenUrl: (input.tokenUrl ?? "").trim(),
					clientId: (input.clientId ?? "").trim(),
					...(input.clientSecret?.trim()
						? { clientSecret: input.clientSecret.trim() }
						: {}),
					...(input.scopes?.trim() ? { scopes: input.scopes.trim() } : {}),
				});
				await this.deps.openUrl(started.url);
				this.deps.notify?.(
					`Finish signing in to ${name} in the browser; it shows here once it's done.`,
				);
				return;
			}
			if (!input.token?.trim()) throw new Error("Paste the token.");
			await agent.addCustomSignin({
				name,
				host: input.host.trim(),
				auth: input.auth,
				env,
				...(input.header?.trim() ? { header: input.header.trim() } : {}),
				...(input.username?.trim() ? { username: input.username.trim() } : {}),
				token: input.token.trim(),
			});
		});
	}

	/** GitLab: the server's own sign-in in the browser, or a pasted token. */
	async addGitlab(host: string, token?: string): Promise<void> {
		await this.run(async (agent) => {
			if (token?.trim()) {
				await agent.addGitlabToken(host.trim(), token.trim());
				return;
			}
			const listed = await agent.listCloudConnections();
			if (!listed.gitlabSignInUrl || !this.deps.openUrl)
				throw new Error(
					"Paste a GitLab personal access token: this server has no GitLab sign-in.",
				);
			await this.deps.openUrl(listed.gitlabSignInUrl);
			this.deps.notify?.(
				"Finish signing in to GitLab in the browser; it shows here once it's done.",
			);
		});
	}

	/** A pasted token, to replace the one a custom sign-in has. */
	async replaceToken(id: string, token: string): Promise<void> {
		await this.run(async (agent) => {
			if (!token.trim()) throw new Error("Paste the token.");
			await agent.signInCloudConnectionAgain(id, token.trim());
			this.told.delete(id);
		});
	}

	async again(id: string): Promise<void> {
		await this.run(async (agent) => {
			const existing = (await agent.listCloudConnections()).connections.find(
				(item) => item.id === id,
			);
			if (!existing) throw new Error("That sign-in is gone.");
			if (existing.kind === "custom" || existing.kind === "gitlab") {
				if (existing.custom?.auth !== "oauth")
					throw new Error(
						existing.kind === "gitlab"
							? "Add GitLab again to sign in again."
							: "Paste a new token for it.",
					);
				if (!this.deps.openUrl)
					throw new Error("This window can't open a browser to sign in.");
				const started = await agent.startCustomOauth({ id });
				await this.deps.openUrl(started.url);
				this.told.delete(id);
				return;
			}
			if (existing.kind === "slack") {
				if (!this.deps.signInSlack)
					throw new Error("Your admin has not set Slack up for HitchQuill.");
				const again = await this.deps.signInSlack();
				await agent.signInCloudConnectionAgain(id, again.refreshToken);
				this.told.delete(id);
				return;
			}
			const signedIn = await this.deps.signIn(existing.host);
			await agent.signInCloudConnectionAgain(id, signedIn.refreshToken);
			this.told.delete(id);
		});
	}

	/** Changes a sign-in the person has: only the fields given, trimmed;
	 * empty ones are left as they are. */
	async update(id: string, change: SigninChange): Promise<void> {
		await this.run(async (agent) => {
			const clean: SigninChange = {};
			for (const [key, value] of Object.entries(change))
				if (typeof value === "string" && value.trim())
					clean[key as keyof SigninChange] = value.trim();
			if (!Object.keys(clean).length) throw new Error("Nothing to change.");
			await agent.updateCloudConnection(id, clean);
			if (clean.token || clean.host) this.told.delete(id);
		});
	}

	/** The caller has already asked the person. */
	async remove(id: string): Promise<void> {
		await this.run((agent) => agent.removeCloudConnection(id));
	}

	/** Once per sign-in, says so when one needs doing again. */
	async tellAboutBroken(): Promise<void> {
		try {
			const snapshot = await this.snapshot();
			for (const connection of snapshot.connections) {
				if (connection.status !== "needs_sign_in") continue;
				if (this.told.has(connection.id)) continue;
				this.told.add(connection.id);
				this.deps.notify?.(
					`Your "${connection.name}" sign-in for cloud tasks needs you to sign in again (Library > Sign-ins). Tasks that use it stop until then.`,
				);
			}
		} catch {
			// Nothing to say when the server cannot be reached.
		}
	}
}
