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
};

export type SignInsSnapshot = {
	available: boolean;
	reason?: string;
	connections: CloudConnection[];
	consent: string;
	defaultHost: string;
	/** The admin set Slack up, so a Slack sign-in can be made here. */
	slackAvailable: boolean;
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

	async again(id: string): Promise<void> {
		await this.run(async (agent) => {
			const existing = (await agent.listCloudConnections()).connections.find(
				(item) => item.id === id,
			);
			if (!existing) throw new Error("That sign-in is gone.");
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
