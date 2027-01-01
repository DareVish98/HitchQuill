/**
 * Request classification for the authorization hook.
 *
 * The router percent-decodes a path before it picks a handler, so
 * `/v1/%61dmin/feedback` runs the `/v1/admin/feedback` handler. Anything that
 * decides "which endpoint is this?" from the raw URL string can therefore be
 * walked around. Deny rules here look at the route pattern the router chose
 * AND the decoded path (and the raw one), and allow rules look at the route
 * pattern only, so an odd spelling of a path can never make it less
 * restricted than the handler that will really run.
 */

/** Route prefixes that need the admin role. */
const ADMIN_PREFIXES = ["/scim/", "/v1/policies", "/v1/admin/"] as const;

export function pathOf(url: string): string {
	const question = url.indexOf("?");
	return question === -1 ? url : url.slice(0, question);
}

/** The path with percent-escapes decoded and slash runs collapsed; the raw
 * path when it is not valid UTF-8 escapes (the router would answer 400). */
export function decodedPathOf(url: string): string {
	const raw = pathOf(url);
	try {
		return decodeURIComponent(raw).replace(/\/{2,}/g, "/");
	} catch {
		return raw;
	}
}

/** True when the request would reach an admin-only handler, however the path
 * is spelled. `routePattern` is Fastify's `request.routeOptions.url`. */
export function isAdminOnly(
	routePattern: string | undefined,
	url: string,
): boolean {
	const spellings = [routePattern ?? "", decodedPathOf(url), pathOf(url)];
	return spellings.some((path) =>
		ADMIN_PREFIXES.some(
			(prefix) =>
				path.startsWith(prefix) ||
				// "/scim/" also guards the bare "/scim" and "/v1/policies" itself
				path === prefix.replace(/\/$/, ""),
		),
	);
}

/** Routes any signed-in user may mutate (everything else needs the operator
 * role). Matched on the route pattern, never on the raw URL. */
const USER_MUTATION_ROUTES = new Set([
	// HitchQuill in the person's own Slack (slack-hub.ts).
	"/v1/slack/link",
	"/v1/slack/link/confirm",
	"/v1/slack/prefs",
	"/v1/slack/notify",
	"/v1/slack/inbox",
	"/v1/slack/inbox/:id",
	// HitchQuill in the browser: a person's own computers (docs/web-app.md).
	"/v1/relay/device-ticket",
	"/v1/web/ticket",
	"/v1/web/computers/:id",
	// The person's own cloud workspace, and its pod's heartbeat
	// (docs/design/cloud-workspace.md).
	"/v1/web/workspace",
	"/v1/web/workspace/start",
	"/v1/workspace/heartbeat",
	// The server copy of a person's computer chats, and the Library items
	// their places keep in step (the handlers answer "mine" only).
	"/v1/chat-copies/:computerId",
	"/v1/chat-copies/:computerId/:sessionId",
	"/v1/chat-copies/:computerId/:sessionId/moved",
	"/v1/library-items",
	// The person's one store (docs/design/one-store.md; "mine" only).
	"/v1/sync",
	"/v1/sync/blob",
	"/v1/usage/preflight",
	"/v1/usage/reservations/settle",
	"/v1/usage/events",
	"/v1/usage/reconcile",
	"/v1/usage/reconcile/keys",
	"/v1/usage/events/batch",
	"/v1/client-events",
	"/v1/feedback",
	"/v1/feedback/:id/replies",
	"/v1/usage/harness-reconcile",
	"/v1/budget-bumps",
	"/v1/budget-bumps/:id/actions",
	"/v1/budget/requests",
	"/v1/budget/requests/:id/cancel",
	"/v1/budget/alerts/:level/dismiss",
	"/v1/remote-tasks",
	"/v1/remote-tasks/:id/cancel",
	"/v1/remote-tasks/:id/terminal",
	"/v1/remote-tasks/:id/model",
	"/v1/remote-tasks/:id/approval",
	// The files a task with no repository brings (the handlers answer "mine").
	"/v1/remote-tasks/bundles",
	"/v1/remote-tasks/bundles/:id",
	// Sign-ins for cloud tasks, and a scheduled task's sign-ins and secrets.
	"/v1/cloud-connections",
	"/v1/cloud-connections/:id",
	"/v1/cloud-connections/:id/sign-in",
	"/v1/cloud-connections/:id/databricks-sign-in/start",
	"/v1/cloud-connections/databricks-sign-in/finish",
	"/v1/cloud-connections/oauth/start",
	"/v1/scheduled-tasks/:id/connections",
	"/v1/scheduled-tasks/:id/secrets",
	"/v1/scheduled-tasks/:id/secrets/:name",
	// A person's own scheduled tasks (the handlers answer "mine" only).
	"/v1/scheduled-tasks",
	"/v1/scheduled-tasks/:id",
	"/v1/scheduled-tasks/:id/enabled",
	"/v1/scheduled-tasks/:id/run-now",
	"/v1/scheduled-tasks/:id/runs/:runId/started",
	"/v1/scheduled-tasks/:id/runs/:runId/cancel",
	"/v1/scheduled-tasks/:id/runs/:runId/delivery",
	"/v1/scheduled-tasks/:id/webhook",
]);

/** Fleet and tenant-wide operational data: every user's runs, run events, the
 * event feed, workers, automations and the audit trail. Plain users have no
 * business with other people's activity (they cannot create runs or workers
 * either), so these need the operator role. */
const OPERATOR_ONLY_ROUTES = new Set([
	"/v1/audit",
	"/v1/agent-runs",
	"/v1/agent-runs/:id",
	"/v1/agent-runs/:id/events",
	"/v1/events",
	"/v1/events/stream",
	"/v1/workers",
	"/v1/automations",
]);

export function isOperatorOnlyRoute(routePattern: string | undefined): boolean {
	return OPERATOR_ONLY_ROUTES.has(routePattern ?? "");
}

export function isArtifactApiRoute(routePattern: string | undefined): boolean {
	return /^\/v1\/artifact(?:s(?:\/:[A-Za-z]+(?:\/(?:folder|visibility|live|versions))?)?|-folders)$/.test(
		routePattern ?? "",
	);
}

export function isUserMutationRoute(routePattern: string | undefined): boolean {
	return (
		USER_MUTATION_ROUTES.has(routePattern ?? "") ||
		isArtifactApiRoute(routePattern)
	);
}

/** A URL safe to put in a log line: view-grant segments, sign-in codes and CLI
 * approval requests are credentials, so they never reach the logs. */
export function redactUrl(url: string): string {
	return (
		url
			.replace(/(\/artifact\/[^/?#]+\/raw\/)@[^/?#]*/g, "$1@[redacted]")
			// A scheduled task's webhook URL carries its secret token.
			.replace(/(\/v1\/hooks\/scheduled\/)[^/?#]+/g, "$1[redacted]")
			.replace(
				/([?&](?:code|request|state|id_token|access_token|token|ticket|grant|session_state)=)[^&#]*/g,
				"$1[redacted]",
			)
	);
}
