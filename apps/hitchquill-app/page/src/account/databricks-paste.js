// Databricks sign-in again from a browser tab, with no app on a computer.
// Databricks' public client sends the browser back only to
// http://localhost:8020, where nothing answers in a browser: the new tab
// shows that it can't reach the page, and its address (the sign-in's code
// and state) is pasted back here. The server finishes the sign-in
// (control-plane cloud-connection-routes.ts).

/** Sent on the window once a sign-in is renewed. */
export const DATABRICKS_RENEWED = "hq-databricks-renewed";

/** @param {string} path @param {Record<string, unknown>} [body] */
async function post(path, body) {
	/** @type {Record<string, string>} */
	const headers = {
		accept: "application/json",
		"x-requested-with": "XMLHttpRequest",
	};
	if (body) headers["content-type"] = "application/json";
	const response = await fetch(`/api${path}`, {
		method: "POST",
		credentials: "same-origin",
		headers,
		...(body ? { body: JSON.stringify(body) } : {}),
	});
	const json = await response.json().catch(() => ({}));
	if (response.status === 401)
		throw new Error(
			"Your sign-in to HitchQuill in this tab ran out. Reload the page and try again.",
		);
	if (!response.ok)
		throw new Error(
			typeof json?.error === "string"
				? `${json.error.charAt(0).toUpperCase()}${json.error.slice(1)}.`
				: `The server didn't sign in to Databricks (${response.status}).`,
		);
	return json;
}

/**
 * Opens Databricks' sign-in in a new tab and asks for the address it ends
 * at. True once the server has the new sign-in; false when the person
 * closed the box. A tab is opened before the server is asked, so the
 * browser still counts it as the click's.
 * @param {{ prompt: (options: any) => Promise<any> }} context
 * @param {{ id: string, host?: string }} signin
 */
export async function pasteDatabricksSignIn(context, signin) {
	const tab = window.open("about:blank", "_blank");
	let started;
	try {
		started = await post(
			`/v1/cloud-connections/${encodeURIComponent(signin.id)}/databricks-sign-in/start`,
		);
	} catch (error) {
		tab?.close();
		throw error;
	}
	if (tab) {
		tab.opener = null;
		tab.location.href = started.url;
	} else window.open(started.url, "_blank", "noopener");
	const where = signin.host ? signin.host.replace(/^https:\/\//, "") : "";
	const answer = await context.prompt({
		kind: "input",
		title: "Finish signing in to Databricks",
		prompt: `Sign in to Databricks${where ? ` (${where})` : ""} in the new tab. It then shows a page that can't be reached: that's expected. Copy its whole address from the address bar and paste it here.`,
		placeholder: "http://localhost:8020/?code=…",
	});
	const address =
		answer && "value" in answer ? String(answer.value).trim() : "";
	if (!address) return false;
	await post("/v1/cloud-connections/databricks-sign-in/finish", { address });
	// The "sign in again" notice and the models' wait end (account/index.js).
	window.dispatchEvent(new Event(DATABRICKS_RENEWED));
	return true;
}

/** The person's Databricks sign-in a tab can renew this way, if any. */
export async function databricksToRenew() {
	try {
		const response = await fetch("/api/v1/web/oauth/databricks", {
			credentials: "same-origin",
			headers: {
				accept: "application/json",
				"x-requested-with": "XMLHttpRequest",
			},
		});
		if (!response.ok) return undefined;
		const info = await response.json();
		return typeof info?.pasteId === "string"
			? { id: info.pasteId, host: info.pasteHost }
			: undefined;
	} catch {
		return undefined;
	}
}
