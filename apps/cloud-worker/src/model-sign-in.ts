/**
 * Renews the task's own Databricks sign-in once, before the agent starts.
 *
 * Two reasons. A sign-in Databricks refuses (already used, expired, revoked)
 * then fails the task with that reason, instead of the agent's later and
 * vaguer "the model does not support chat". And the daemon is handed the new
 * refresh token, so the chain has one holder from then on: Databricks revokes
 * a refresh token when it is used, so two holders would break each other.
 */
export async function renewModelCredential(
	raw: string,
	fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<{ credential: string } | { problem: string }> {
	const parsed = JSON.parse(raw) as {
		workspaceUrl?: string;
		refreshToken?: string;
		clientId?: string;
	};
	if (!parsed.workspaceUrl || !parsed.refreshToken || !parsed.clientId)
		return { problem: "The task's Databricks sign-in is incomplete." };
	let response: Response;
	try {
		response = await fetchImpl(
			`${parsed.workspaceUrl.replace(/\/+$/, "")}/oidc/v1/token`,
			{
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "refresh_token",
					client_id: parsed.clientId,
					refresh_token: parsed.refreshToken,
				}),
				signal: AbortSignal.timeout(30_000),
			},
		);
	} catch (error) {
		return {
			problem: `Could not reach Databricks to use the task's sign-in: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	if (!response.ok)
		return {
			problem:
				response.status === 400 || response.status === 401
					? "Databricks refused the task's sign-in (it may have expired or been used already). Start the task again to sign in afresh."
					: `Databricks could not renew the task's sign-in (${response.status}). Try again shortly.`,
		};
	const json = (await response.json().catch(() => ({}))) as {
		refresh_token?: unknown;
	};
	return {
		credential: JSON.stringify({
			...parsed,
			// Databricks hands back a new refresh token and revokes the old.
			...(typeof json.refresh_token === "string" && json.refresh_token
				? { refreshToken: json.refresh_token }
				: {}),
		}),
	};
}
