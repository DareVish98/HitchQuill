// Sign-ins and secrets for cloud tasks: the pure parts of the screens. No DOM
// here, so it is tested with node:test; library.js draws them.
//
// The rules mirror the server's (apps/control-plane/src/task-secrets.ts). The
// server checks them again: these only give the answer before anything is sent.

export const MAX_SECRETS = 30;
export const MAX_SECRET_BYTES = 8 * 1024;
export const MAX_SIGNINS_PER_TASK = 3;

const NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const RESERVED =
	/^(PATH|HOME|USER|LOGNAME|SHELL|PWD|OLDPWD|TMPDIR|TMP|TEMP|LANG|LANGUAGE|LC_.*|LD_.*|DYLD_.*|NODE_.*|HITCHQUILL.*|DATABRICKS_.*|KUBERNETES_.*|BASH_ENV|ENV|IFS|PS[0-9]|PROMPT_COMMAND|PYTHONPATH|PYTHONHOME|PYTHONSTARTUP|GIT_ASKPASS|GIT_SSH.*|GIT_CONFIG.*|SSH_.*|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|http_proxy|https_proxy)$/;

export const SECRETS_HINT =
	"Values are given to the task's commands as environment variables, never shown to the model, and kept encrypted. You can replace or remove one later; nobody can read it back.";

export const SIGNIN_CONSENT_FALLBACK =
	"This task will act as you on the workspace, with everything you can read and change there, for as long as the task exists.";

/** Why a name cannot be a secret's name, or undefined. */
export function secretNameProblem(name) {
	if (!NAME.test(name))
		return "Use capital letters, digits and _ (like SLACK_TOKEN), starting with a letter.";
	if (RESERVED.test(name))
		return `${name} is a name HitchQuill or the system uses; choose another.`;
	return undefined;
}

/** Why a value cannot be kept, or undefined. */
export function secretValueProblem(value) {
	if (!value) return "Give it a value.";
	if (value.includes("\u0000")) return "A value cannot contain a NUL byte.";
	if (new TextEncoder().encode(value).length > MAX_SECRET_BYTES)
		return `A value can be up to ${MAX_SECRET_BYTES / 1024} KB.`;
	return undefined;
}

/** A blank set of access fields for a task's form. */
export function emptyAccess() {
	return {
		// Names already kept on the server (values are never sent back).
		kept: [],
		// Rows being typed: { name, value }.
		rows: [],
		// Kept names the person marked for removal.
		removed: [],
		// Sign-in ids the task uses, and whether the person agreed.
		signins: [],
		// Of those, the ones this task may post messages through (Slack).
		postSignins: [],
		defaultSignin: "",
		consented: false,
	};
}

/** The access fields for a task that already exists. */
export function accessFromTask(task) {
	const access = emptyAccess();
	const existing = task?.access;
	if (!existing) return access;
	access.kept = [...(existing.secrets ?? [])];
	access.signins = (existing.connections ?? []).map((item) => item.id);
	access.postSignins = (existing.connections ?? [])
		.filter((item) => item.post)
		.map((item) => item.id);
	access.savedPostSignins = [...access.postSignins];
	access.defaultSignin =
		(existing.connections ?? []).find((item) => item.default)?.id ?? "";
	// Agreed when it was saved; a change asks again.
	access.consented = access.signins.length > 0;
	access.savedSignins = [...access.signins];
	return access;
}

/** Problems with the rows, by row index, plus one for the set as a whole. */
export function accessProblems(access) {
	const problems = { rows: {}, set: "", signins: "" };
	const seen = new Set();
	let live = access.kept.filter(
		(name) => !access.removed.includes(name),
	).length;
	access.rows.forEach((row, index) => {
		const name = row.name.trim();
		if (!name && !row.value) return;
		const reason =
			secretNameProblem(name) ||
			(seen.has(name) ? `${name} is listed twice.` : "") ||
			secretValueProblem(row.value);
		if (reason) problems.rows[index] = reason;
		seen.add(name);
		if (!access.kept.includes(name)) live += 1;
	});
	if (live > MAX_SECRETS)
		problems.set = `A task can have up to ${MAX_SECRETS} secrets.`;
	if (access.signins.length > MAX_SIGNINS_PER_TASK)
		problems.signins = `A task can use up to ${MAX_SIGNINS_PER_TASK} sign-ins.`;
	else if (
		access.signins.length > 0 &&
		!access.consented &&
		changedSignins(access)
	)
		problems.signins = "Agree to the sign-in access above, or untick it.";
	return problems;
}

/** The sign-ins the task may post through, only among those it uses. */
function postsOf(access) {
	return (access.postSignins ?? []).filter((id) => access.signins.includes(id));
}

function changedSignins(access) {
	const before = [...(access.savedSignins ?? [])].sort().join(",");
	const now = [...access.signins].sort().join(",");
	const postBefore = [...(access.savedPostSignins ?? [])].sort().join(",");
	const postNow = postsOf(access).sort().join(",");
	return before !== now || postBefore !== postNow;
}

/** What to send for the secrets and sign-ins, or undefined when nothing changed. */
export function accessPayload(access) {
	const values = {};
	for (const row of access.rows) {
		const name = row.name.trim();
		if (name && row.value) values[name] = row.value;
	}
	const remove = access.removed.filter((name) => !(name in values));
	const signinsChanged = changedSignins(access);
	if (!Object.keys(values).length && !remove.length && !signinsChanged)
		return undefined;
	const payload = {};
	if (Object.keys(values).length) payload.secrets = values;
	if (remove.length) payload.removeSecrets = remove;
	if (signinsChanged) {
		payload.connections = access.signins.map((id) => ({
			id,
			...(id === access.defaultSignin ? { default: true } : {}),
			...(postsOf(access).includes(id) ? { post: true } : {}),
		}));
		payload.connectionsConsent = access.consented === true;
	}
	return payload;
}

/** The names a `.env` file holds, for the person to confirm. Values stay in
 * this page's memory: nothing is sent until the form is saved. */
export function parseDotenv(text) {
	const entries = [];
	const skipped = [];
	const lines = String(text ?? "").split(/\r?\n/);
	lines.forEach((raw, index) => {
		const line = raw.trim();
		if (!line || line.startsWith("#")) return;
		const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(
			line,
		);
		if (!match) {
			skipped.push({ line: index + 1, reason: "not NAME=value" });
			return;
		}
		const name = match[1];
		let value = match[2];
		if (/^".*"$/.test(value) || /^'.*'$/.test(value))
			value = value.slice(1, -1);
		else value = value.replace(/\s+#.*$/, "");
		const reason = secretNameProblem(name) || secretValueProblem(value);
		if (reason) skipped.push({ line: index + 1, name, reason });
		else entries.push({ name, value });
	});
	return { entries, skipped };
}

/** Adds confirmed `.env` entries as rows, replacing a row with the same name. */
export function addImported(access, entries) {
	const rows = access.rows.filter(
		(row) => !entries.some((entry) => entry.name === row.name.trim()),
	);
	for (const entry of entries)
		rows.push({ name: entry.name, value: entry.value });
	return { ...access, rows };
}

/** A sign-in in words for its card. */
export function signinWords(connection, now = new Date()) {
	if (connection.status === "needs_sign_in")
		return {
			tone: "bad",
			label: "Needs you to sign in again",
			detail:
				connection.problem ||
				`${connection.kind === "slack" ? "Slack" : connection.kind === "gitlab" ? "GitLab" : connection.kind === "custom" ? connection.name : "Databricks"} no longer accepts this sign-in, so what uses it stops with a message until you sign in again.`,
		};
	const expires = connection.accessExpiresAt
		? Date.parse(connection.accessExpiresAt)
		: Number.NaN;
	if (
		(connection.kind === "custom" && connection.custom?.auth !== "oauth") ||
		(connection.kind === "gitlab" && !connection.lastRefreshedAt)
	)
		return {
			tone: "ok",
			label: "Saved",
			detail:
				"HitchQuill keeps the token encrypted and hands it out as you set.",
		};
	return {
		tone: "ok",
		label: "Signed in",
		detail: connection.lastRefreshedAt
			? `Kept fresh by HitchQuill; last renewed ${ago(connection.lastRefreshedAt, now)}.`
			: Number.isFinite(expires)
				? "Kept fresh by HitchQuill."
				: "Kept fresh by HitchQuill while a task uses it.",
	};
}

function ago(iso, now) {
	const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60000));
	if (!Number.isFinite(minutes)) return "recently";
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes} min ago`;
	if (minutes < 60 * 24) return `${Math.round(minutes / 60)} h ago`;
	return `${Math.round(minutes / 1440)} d ago`;
}

/** The name a person is offered for a new sign-in, from the workspace's address. */
export function suggestSigninName(host, taken = []) {
	let base = "prod";
	try {
		const label = new URL(host).hostname.split(".")[0] ?? "";
		if (/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(label)) base = label;
	} catch {}
	if (!taken.some((name) => name.toLowerCase() === base.toLowerCase()))
		return base;
	for (let i = 2; i < 100; i += 1)
		if (!taken.some((name) => name.toLowerCase() === `${base}${i}`))
			return `${base}${i}`;
	return base;
}
