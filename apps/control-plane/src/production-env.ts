/**
 * A production server needs a database, a cookie key, its sign-in addresses
 * and one way to sign people in: Microsoft Entra (HITCHQUILL_ENTRA_*) or any
 * OpenID Connect provider (HITCHQUILL_OIDC_ISSUER and a client). Updates served
 * from a GitLab project also need that project's token.
 */
export function checkProductionEnvironment(
	env: NodeJS.ProcessEnv = process.env,
): void {
	const need = (name: string) => {
		if (!env[name]) throw new Error(`${name} is required`);
	};
	for (const name of [
		"DATABASE_URL",
		"HITCHQUILL_COOKIE_ENCRYPTION_KEY",
		"HITCHQUILL_OIDC_REDIRECT_URI",
		"HITCHQUILL_OIDC_LOGOUT_REDIRECT_URI",
	])
		need(name);
	if (env.HITCHQUILL_ENTRA_TENANT_ID) {
		need("HITCHQUILL_ENTRA_CLIENT_ID");
		need("HITCHQUILL_ENTRA_CLIENT_SECRET");
	} else if (env.HITCHQUILL_OIDC_ISSUER || env.OIDC_ISSUER) {
		need("HITCHQUILL_OIDC_CLIENT_ID");
		need("HITCHQUILL_OIDC_CLIENT_SECRET");
	} else {
		throw new Error(
			"set HITCHQUILL_OIDC_ISSUER (any OpenID Connect provider) or HITCHQUILL_ENTRA_TENANT_ID (Microsoft Entra)",
		);
	}
	if (env.HITCHQUILL_UPDATE_GITLAB_PROJECT_ID)
		need("HITCHQUILL_UPDATE_GITLAB_TOKEN");
}
