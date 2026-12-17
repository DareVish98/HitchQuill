/**
 * The GitLab token the worker clones and pushes with.
 *
 * A token from `glab` is an OAuth access token that lasts about two hours,
 * while a task can run for a day. When the user sent a refresh token with it,
 * the worker renews the access token itself, before it expires and again if a
 * push is refused. GitLab replaces the refresh token on every use and
 * invalidates the old one, so the newest pair lives only here, in memory; the
 * copy on the user's computer stops working once the first renewal happens.
 */
export type OAuthState = {
	refreshToken: string;
	clientId: string;
	/** ISO time the access token expires, when known. */
	expiresAt?: string;
	redirectUri?: string;
};

export type GitTokenSourceOptions = {
	token: string;
	oauth?: OAuthState;
	fetch?: typeof globalThis.fetch;
	now?: () => number;
	/** Renew when this close to expiry. */
	renewBeforeMs?: number;
	log?: (message: string) => void;
};

export class GitTokenSource {
	private token: string;
	private oauth?: OAuthState;
	private expiresAt?: number;
	private inflight?: Promise<boolean>;
	private origin?: string;
	private readonly fetcher: typeof globalThis.fetch;
	private readonly now: () => number;

	constructor(private readonly options: GitTokenSourceOptions) {
		this.token = options.token;
		this.oauth = options.oauth;
		this.expiresAt = options.oauth?.expiresAt
			? Date.parse(options.oauth.expiresAt)
			: undefined;
		this.fetcher = options.fetch ?? globalThis.fetch;
		this.now = options.now ?? Date.now;
	}

	/** The token to use right now. */
	current(): string {
		return this.token;
	}

	/** The GitLab origin to renew against: the host of the repository, so the
	 * refresh token only ever goes where the access token already goes. */
	setOrigin(origin: string): void {
		this.origin = origin;
	}

	get renewable(): boolean {
		return this.oauth !== undefined;
	}

	/** Renews if the token is close to expiring. Cheap when it is not. */
	async renewIfDue(): Promise<void> {
		if (!this.oauth || this.expiresAt === undefined) return;
		if (
			this.expiresAt - this.now() >
			(this.options.renewBeforeMs ?? 10 * 60_000)
		)
			return;
		await this.renew();
	}

	/** Renews now. Returns false when it cannot (a plain token, or GitLab said
	 * no); callers then carry on with the token they have. Concurrent calls
	 * share one request, because a second use of the same refresh token would
	 * fail. */
	renew(): Promise<boolean> {
		if (!this.oauth) return Promise.resolve(false);
		this.inflight ??= this.doRenew().finally(() => {
			this.inflight = undefined;
		});
		return this.inflight;
	}

	private async doRenew(): Promise<boolean> {
		const oauth = this.oauth;
		if (!oauth || !this.origin) return false;
		const log = this.options.log ?? (() => undefined);
		try {
			const form = new URLSearchParams({
				grant_type: "refresh_token",
				client_id: oauth.clientId,
				refresh_token: oauth.refreshToken,
				...(oauth.redirectUri ? { redirect_uri: oauth.redirectUri } : {}),
			});
			const response = await this.fetcher(
				`${this.origin.replace(/\/+$/, "")}/oauth/token`,
				{
					method: "POST",
					headers: { "content-type": "application/x-www-form-urlencoded" },
					body: form,
					signal: AbortSignal.timeout(20_000),
				},
			);
			if (!response.ok) {
				log(`GitLab token renewal was refused (${response.status})`);
				return false;
			}
			const body = (await response.json()) as {
				access_token?: string;
				refresh_token?: string;
				expires_in?: number;
			};
			if (!body.access_token) {
				log("GitLab token renewal returned no access token");
				return false;
			}
			this.token = body.access_token;
			// The old refresh token is dead now; keep the new one if there is one.
			this.oauth = {
				...oauth,
				refreshToken: body.refresh_token ?? oauth.refreshToken,
			};
			this.expiresAt =
				typeof body.expires_in === "number"
					? this.now() + body.expires_in * 1000
					: undefined;
			log("renewed the GitLab token");
			return true;
		} catch (error) {
			log(
				`GitLab token renewal failed: ${error instanceof Error ? error.message : String(error)}`,
			);
			return false;
		}
	}
}
