/** The environment the agent and its shell commands inherit. Credentials the
 * worker itself needs are removed so a command the agent runs cannot read them. */
export function daemonEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const hidden =
		/^HITCHQUILL_(WORKER_TOKEN|GIT_TOKEN|GIT_OAUTH|RUN_OBJECTIVE|FORWARDED_ENV|MODEL_CREDENTIAL|MCP|MEMORY)(_FILE)?$/;
	return {
		...Object.fromEntries(
			Object.entries(env).filter(([key]) => !hidden.test(key)),
		),
		// A pod has no app window for the agent to look at, and no app to ask: the
		// tools that ask the app (its views and data, a cloud task's log) are off,
		// and so is starting another cloud task from inside one.
		HITCHQUILL_APP_VIEW_TOOL: "off",
		HITCHQUILL_APP_TOOLS: "off",
		HITCHQUILL_CLOUD_TASK_TOOL: "off",
	};
}

/** Variables the user sent for the task's commands (package feed logins and
 * the like), read from the Secret's `env` file. A name that could change how
 * the worker itself runs, or that belongs to a credential the daemon must not
 * be handed, is ignored even if the control plane let it through. */
export function forwardedEnv(raw: string | undefined): NodeJS.ProcessEnv {
	if (!raw) return {};
	const parsed = JSON.parse(raw) as Record<string, unknown>;
	const out: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(parsed)) {
		if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(name)) continue;
		if (typeof value !== "string") continue;
		if (
			/^(HITCHQUILL_|DATABRICKS_|NODE_|LD_|DYLD_|PATH$|HOME$|TMPDIR$)/.test(
				name,
			)
		)
			continue;
		out[name] = value;
	}
	return out;
}

/** The task's own Databricks sign-in, from the Secret's `model-credential`
 * file: the daemon calls Databricks directly as the person and renews the
 * sign-in itself (it is this task's alone, so renewing it signs nothing else
 * out). It reports usage to the relay, which passes it to the control plane,
 * where the task's budget and the person's limit are enforced. */
export function userModelEnv(
	raw: string,
	usageUrl: string,
	workerToken: string,
): NodeJS.ProcessEnv {
	const parsed = JSON.parse(raw) as Record<string, unknown>;
	const text = (name: string) => {
		const value = parsed[name];
		if (typeof value !== "string" || !value)
			throw new Error(`the task's model credential has no ${name}`);
		return value;
	};
	const workspaceUrl = text("workspaceUrl");
	if (!workspaceUrl.startsWith("https://"))
		throw new Error("the task's Databricks workspace must be https");
	return {
		HITCHQUILL_PROVIDER: "databricks",
		DATABRICKS_HOST: workspaceUrl,
		DATABRICKS_REFRESH_TOKEN: text("refreshToken"),
		DATABRICKS_OAUTH_USER_CLIENT_ID: text("clientId"),
		HITCHQUILL_ARTIFACT_SERVER_URL: usageUrl,
		HITCHQUILL_ARTIFACT_SERVER_TOKEN: workerToken,
		HITCHQUILL_USAGE_REPORTING: "on",
		// Each model call as it happens, not only when the run ends, so the
		// server can stop the task at its budget while it works.
		HITCHQUILL_USAGE_REPORT_LIVE: "true",
	};
}

/** The person's stored Databricks sign-in, for the model: the daemon reads a
 * short-lived access token from `tokenFile`, which the pod renews from the
 * control plane, so the daemon never holds a refresh token. Usage goes back
 * through the relay as with the task's own sign-in (budgets, limits). */
export function storedModelEnv(
	host: string,
	tokenFile: string,
	usageUrl: string,
	workerToken: string,
): NodeJS.ProcessEnv {
	if (!host.startsWith("https://"))
		throw new Error("the task's Databricks workspace must be https");
	return {
		HITCHQUILL_PROVIDER: "databricks",
		DATABRICKS_HOST: host,
		HITCHQUILL_DATABRICKS_TOKEN_FILE: tokenFile,
		HITCHQUILL_ARTIFACT_SERVER_URL: usageUrl,
		HITCHQUILL_ARTIFACT_SERVER_TOKEN: workerToken,
		HITCHQUILL_USAGE_REPORTING: "on",
		HITCHQUILL_USAGE_REPORT_LIVE: "true",
	};
}

/** Where the daemon publishes artifacts: the relay on loopback, which passes
 * only artifact creates and updates on, with the run's token. The control
 * plane keeps what a pod publishes private to the task's owner. */
export function artifactEnv(
	relayUrl: string,
	workerToken: string,
): NodeJS.ProcessEnv {
	return {
		HITCHQUILL_ARTIFACT_SERVER_URL: relayUrl,
		HITCHQUILL_ARTIFACT_SERVER_TOKEN: workerToken,
	};
}

/** Points the daemon at the control plane's model proxy. The daemon holds no
 * model credential: the only token it has is the run-scoped worker token, which
 * the proxy accepts for this run's budget and nothing else. Usage is recorded
 * by the proxy, so the daemon's own reporting is turned off. */
export function modelProxyEnv(
	env: NodeJS.ProcessEnv,
	workerToken: string,
): NodeJS.ProcessEnv {
	const url = env.HITCHQUILL_MODEL_PROXY_URL;
	if (!url) return {};
	return {
		HITCHQUILL_PROVIDER: "databricks",
		DATABRICKS_HOST: url,
		DATABRICKS_TOKEN: workerToken,
		HITCHQUILL_USAGE_REPORTING: "off",
	};
}
