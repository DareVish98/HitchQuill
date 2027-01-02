// The account side of the page: who is signed in (the profile menu and the
// account button's initials), the sign-in gate and sign-in flow, sign out,
// the footer's connection line, and what the bell shows. Everything secret
// stays in the app (src/host/account.ts); the page sees names and yes/no.
import { inBrowserTab } from "../here.js";
import "./account.css";
import { accountItems, footerConnection, initials } from "@shell/shellLogic";
import { openHitchQuillProfile } from "../context.js";
import { element } from "../dom.js";
import {
	DATABRICKS_RENEWED,
	pasteDatabricksSignIn,
} from "./databricks-paste.js";
import { applyThemeColours } from "./dialogs.js";
import {
	addNotice,
	followRuns,
	onNotices,
	removeNotice,
	toggleNotifications,
	unreadCount,
} from "./notifications.js";

/** @typedef {import("../context.js").ScreenContext} ScreenContext */

/**
 * @typedef {{
 *   workAccount: boolean, server: boolean, signedIn: boolean, signingIn: boolean,
 *   name?: string, email?: string, admin: boolean, edition: string, status: string,
 *   provider: Record<string, any>, notifications: unknown,
 *   themeColours: { accent?: string, grey?: string }, updates: boolean,
 * }} AccountStatus
 */

/** @type {AccountStatus | undefined} */
let status;
/** @type {ScreenContext | undefined} */
let ctx;
let connection = /** @type {"connected" | "disconnected" | "reconnecting"} */ (
	"connected"
);
/** @type {Set<() => void>} */
const watchers = new Set();
let statusLine = "";
let statusTimer = 0;

function changed() {
	for (const watcher of watchers) watcher();
}

/** @returns {ScreenContext} */
function context() {
	if (!ctx) throw new Error("The account is not ready yet");
	return ctx;
}

/** The account as last read; undefined until `startAccount` has. */
export function account() {
	return status;
}

/** Calls `listener` when the account, connection or notifications change. */
export function onAccountChange(listener) {
	watchers.add(listener);
	return () => watchers.delete(listener);
}

export async function refreshAccount(fresh = false) {
	status = await context().request("account.status", fresh ? { fresh } : {});
	changed();
	return status;
}

/** A short line in the footer, like the editor's status bar message. */
function showStatusLine(text) {
	statusLine = text;
	clearTimeout(statusTimer);
	statusTimer = window.setTimeout(() => {
		statusLine = "";
		changed();
	}, 12_000);
	changed();
}

/** A message for the person: kept under the bell, and shown as a note. */
export function tell(message, options = {}) {
	addNotice(message, options);
	if (!options.popup) context().toast(message);
}

async function pollConnection() {
	try {
		const reply = await context().request("account.connection");
		const next = reply?.status === "connected" ? "connected" : "disconnected";
		if (next !== connection) {
			connection = next;
			changed();
		}
	} catch {
		// The app itself is gone; nothing to say.
	}
}

/**
 * Reads the account, follows its events and the chats' run events, and asks
 * for the work-account sign-in when the build needs one.
 * @param {ScreenContext} screenContext
 */
export async function startAccount(screenContext) {
	ctx = screenContext;
	onNotices(changed);
	await refreshAccount().catch(() => undefined);
	applyThemeColours(status?.themeColours);
	// A scheduled run's note (failed, paused itself, something new) goes in
	// the bell wherever the person is, not only on the Scheduled page.
	ctx.on("scheduled.note", (message) => {
		if (!message || typeof message.message !== "string") return;
		const sessionId =
			typeof message.sessionId === "string" ? message.sessionId : undefined;
		const folder =
			typeof message.folder === "string" ? message.folder : undefined;
		addNotice(message.message, {
			tone: message.warn ? "warning" : "info",
			source: "Scheduled",
			...(message.warn ? { popup: true, sticky: true } : {}),
			...(typeof message.taskId === "string"
				? { key: `scheduled:${message.taskId}:${message.message}` }
				: {}),
			actions: [
				sessionId
					? {
							label: "Open the run",
							run: () =>
								ctx.navigate("workspace", {
									sessionId,
									...(folder ? { folder } : {}),
								}),
						}
					: {
							label: "Open Scheduled",
							run: () => ctx.navigate("scheduled"),
						},
			],
		});
	});
	ctx.on("account", (message) => {
		if (message.change === "status") void refreshAccount();
		if (message.change === "connection") void pollConnection();
		if (message.signIn === "done") {
			removeNotice(signingNotice);
			signingNotice = undefined;
			tell("Signed in to HitchQuill.");
		} else if (message.signIn === "ended") {
			removeNotice(signingNotice);
			signingNotice = undefined;
		}
		if (message.open?.sessionId)
			context().navigate("workspace", {
				sessionId: message.open.sessionId,
				...(message.open.folder ? { folder: message.open.folder } : {}),
			});
		if (message.databricksSignedIn) databricksSignedIn();
		if (message.serverModelsNeeded)
			serverModelsNeeded(message.serverModelsNeeded.host);
		else if (message.databricksNeeded)
			databricksNeeded(message.databricksNeeded);
	});
	followRuns(ctx, {
		settings: () => status?.notifications,
		status: showStatusLine,
	});
	void pollConnection();
	setInterval(pollConnection, 15_000);
	if (inBrowserTab()) void browserDatabricksSignIn();
	// As HitchQuill Code's login gate: anyone with a sign-in has signed in
	// before, so a later sign-out asks them back rather than welcoming them.
	if (status?.signedIn) localStorage.setItem("hq.signedInBefore", "1");
	if (status?.workAccount && !status.signedIn) {
		// From a browser the sign-in finishes on the computer, not here.
		if (ctx.info.remote)
			tell(
				"HitchQuill on this computer is signed out. Sign in there to use your models.",
				{
					tone: "warning",
					sticky: true,
				},
			);
		else void signInGate();
	}
	void watchRemoteControl(ctx);
}

/** "Use this computer from the browser" (docs/web-app.md): its state, kept
 * current for the profile menu and the footer. In a browser tab it is not
 * offered: only the person at the computer turns it on or off. */
let remote =
	/** @type {{ enabled: boolean, available: boolean, connected: boolean, browsers: number, problem?: string, url?: string, pairing?: Array<{ session: string, code: string, agent: string, address: string }> } | undefined} */ (
		undefined
	);

/** @param {ScreenContext} screenContext */
async function watchRemoteControl(screenContext) {
	if (screenContext.info.remote) return;
	screenContext.on("remote", (message) => {
		remote = message.state;
		changed();
		showPairing(screenContext);
	});
	remote = await screenContext
		.request("account.remote.state")
		.catch(() => undefined);
	changed();
	showPairing(screenContext);
}

/** Browsers asking to use this computer, each with the code to type there,
 * in a card that stays until it has paired or been refused. Nobody but the
 * person at this computer sees the code. @param {ScreenContext} screenContext */
function showPairing(screenContext) {
	const waiting = remote?.pairing ?? [];
	let box = document.getElementById("hq-pairing");
	if (!waiting.length) {
		box?.remove();
		return;
	}
	if (!box) {
		box = element("aside", "hq-pairing");
		box.id = "hq-pairing";
		box.setAttribute("role", "alertdialog");
		box.setAttribute("aria-label", "A browser asks to use this computer");
		document.body.append(box);
	}
	box.replaceChildren(
		...waiting.map((pairing) => {
			const row = element("div", "hq-pairing-row");
			row.append(
				element("strong", undefined, "A browser asks to use this computer"),
				element(
					"p",
					undefined,
					`To allow it, type this code there. If you did not just open HitchQuill in a browser, refuse it.`,
				),
				element(
					"div",
					"hq-pairing-code",
					`${pairing.code.slice(0, 3)} ${pairing.code.slice(3)}`,
				),
				element(
					"small",
					undefined,
					[pairing.agent, pairing.address && `from ${pairing.address}`]
						.filter(Boolean)
						.join(" · "),
				),
			);
			const refuse = element("button", "t-btn", "Refuse");
			refuse.type = "button";
			refuse.addEventListener("click", async () => {
				remote = await screenContext
					.request("account.remote.denyPairing", { session: pairing.session })
					.catch(() => remote);
				changed();
				showPairing(screenContext);
			});
			row.append(refuse);
			return row;
		}),
	);
}

let askedDatabricks = false;
/** The "sign in to Databricks" notice on screen, taken away once signed in. */
/** @type {number | undefined} */
let databricksNotice;
/** A Databricks sign-in under way: a model call that fails meanwhile (still
 * with the old sign-in) asks for nothing new. */
let signingInToDatabricks = false;
/** When it last signed in: a call that was already under way can still fail
 * with the old sign-in for a moment, and that is not asked about again. */
let databricksSignedInAt = 0;
const SIGNED_IN_GRACE_MS = 60_000;

/** Signed in to Databricks (from here, the Library, anywhere): the notice
 * asking for it goes, and a later expiry asks again. */
function databricksSignedIn() {
	removeNotice(databricksNotice);
	databricksNotice = undefined;
	askedDatabricks = false;
	databricksSignedInAt = Date.now();
}
let askedServerModels = false;
/** The browser's own "sign in to Databricks" notice. @type {number | undefined} */
let browserDatabricksNotice;
/** The app's "use your models in the browser too" notice. @type {number | undefined} */
let serverModelsNotice;
const RECHECK_MS = 15_000;

/** While `isUp()`, asks `signedIn()` every few seconds and when the tab
 * comes back into view; once it says yes, `done()` runs. A sign-in can
 * finish somewhere else (the app, another tab), so a notice never waits
 * on this tab alone. */
function recheckSignIn(isUp, signedIn, done) {
	let busy = false;
	const look = async () => {
		if (!isUp()) return stop();
		if (busy || document.visibilityState === "hidden") return;
		busy = true;
		const yes = await signedIn().catch(() => false);
		busy = false;
		if (yes && isUp()) {
			stop();
			done();
		}
	};
	const timer = setInterval(() => void look(), RECHECK_MS);
	const onShow = () => void look();
	document.addEventListener("visibilitychange", onShow);
	globalThis.window?.addEventListener("focus", onShow);
	function stop() {
		clearInterval(timer);
		document.removeEventListener("visibilitychange", onShow);
		globalThis.window?.removeEventListener("focus", onShow);
	}
}

/** The server's Databricks sign-in for this person, as the browser sees it:
 * undefined when the server didn't say. */
async function browserDatabricksInfo() {
	const response = await fetch("/api/v1/web/oauth/databricks", {
		credentials: "same-origin",
		headers: {
			accept: "application/json",
			"x-requested-with": "XMLHttpRequest",
		},
	});
	if (response.status === 401) return { gatewayGone: true };
	if (!response.ok) return undefined;
	return /** @type {{ available?: boolean, signedIn?: boolean, pasteId?: string, pasteHost?: string }} */ (
		await response.json()
	);
}

/** The browser notice goes once the server has a sign-in again, wherever
 * it came from. */
function watchBrowserDatabricks(id) {
	recheckSignIn(
		() => browserDatabricksNotice === id,
		async () => Boolean((await browserDatabricksInfo())?.signedIn),
		() => {
			removeNotice(browserDatabricksNotice);
			browserDatabricksNotice = undefined;
			askedServerModels = false;
			databricksSignedIn();
			addNotice("Signed in to Databricks. Models work here again.", {
				tone: "ok",
				source: "Databricks",
			});
		},
	);
}
// Renewed from this tab (databricks-paste.js): the notice goes, and the next
// lost sign-in asks again.
globalThis.window?.addEventListener(DATABRICKS_RENEWED, () => {
	removeNotice(browserDatabricksNotice);
	browserDatabricksNotice = undefined;
	askedServerModels = false;
	databricksSignedIn();
	addNotice("Signed in to Databricks again.", {
		tone: "ok",
		source: "Databricks",
	});
});
/** The team server has no Databricks sign-in of this person's: the browser
 * (and cloud tasks) cannot use models. The app signs one in for it; a
 * browser tab says where that happens. */
function serverModelsNeeded(host) {
	if (askedServerModels) return;
	askedServerModels = true;
	if (inBrowserTab()) {
		void browserDatabricksSignIn(true);
		return;
	}
	removeNotice(serverModelsNotice);
	const id = addNotice(
		"Use your Databricks models in the browser too: sign in to Databricks once for the team server.",
		{
			tone: "warning",
			source: "Databricks",
			popup: true,
			sticky: true,
			actions: [
				{
					label: "Sign in",
					run: async () => {
						tell("Finish signing in to Databricks in your browser.", {
							source: "Databricks",
						});
						const answer = await context()
							.request("account.serverModelsSignIn", { host: host ?? "" })
							.catch((error) => ({ error: error.message }));
						if (answer?.error) {
							askedServerModels = false;
							tell(`Databricks sign-in did not finish. ${answer.error}`, {
								tone: "warning",
								source: "Databricks",
							});
						} else {
							removeNotice(serverModelsNotice);
							serverModelsNotice = undefined;
							tell("The browser can use your models now.", {
								source: "Databricks",
							});
						}
					},
				},
			],
		},
	);
	serverModelsNotice = id;
	// Signed in from the browser (or anywhere else): this one goes too.
	recheckSignIn(
		() => serverModelsNotice === id,
		async () => {
			const answer = await context().request("account.serverModels", {});
			return answer?.state === "ok";
		},
		() => {
			removeNotice(serverModelsNotice);
			serverModelsNotice = undefined;
			askedServerModels = false;
		},
	);
}

/** This tab's sign-in at the team server's gateway ran out (its requests
 * answer 401): said once, with the way back, instead of each request's own
 * failure. */
export function gatewaySignedOut() {
	addNotice(
		"Your HitchQuill sign-in in this tab expired. Reload the page to sign in again.",
		{
			tone: "warning",
			source: "HitchQuill",
			popup: true,
			sticky: true,
			key: "gateway-signed-out",
			actions: [{ label: "Reload", run: () => location.reload() }],
		},
	);
}

/** In the browser the server signs in to Databricks itself: this tab goes
 * to Databricks and comes back. It never needs the app on a computer.
 * Asked on load (only when the server has no sign-in) and when a model
 * call says one is needed (`needed`). */
async function browserDatabricksSignIn(needed = false) {
	/** @type {Awaited<ReturnType<typeof browserDatabricksInfo>>} */
	let info;
	try {
		info = await browserDatabricksInfo();
	} catch {
		// The server didn't answer: nothing is known about Databricks yet.
		return;
	}
	if (!info) return;
	// The gateway's sign-in in this tab ran out: it says nothing about
	// Databricks, and loading the page again signs in.
	if ("gatewayGone" in info) {
		gatewaySignedOut();
		return;
	}
	if (info.signedIn && !needed) return;
	askedServerModels = true;
	if (!info.available) {
		removeNotice(browserDatabricksNotice);
		// A sign-in the person has is renewed right here: Databricks opens in
		// a new tab, and the address it ends at is pasted back.
		if (typeof info.pasteId === "string") {
			const signin = { id: info.pasteId, host: info.pasteHost };
			browserDatabricksNotice = addNotice(
				"Your Databricks sign-in stopped working, so models can't run here. Sign in again: Databricks opens in a new tab.",
				{
					tone: "warning",
					source: "Databricks",
					popup: true,
					sticky: true,
					actions: [
						{
							label: "Sign in again",
							run: () =>
								void pasteDatabricksSignIn(context(), signin).catch((error) =>
									addNotice(String(error?.message ?? error), {
										tone: "error",
										source: "Databricks",
										popup: true,
									}),
								),
						},
					],
				},
			);
			if (!info.signedIn) watchBrowserDatabricks(browserDatabricksNotice);
			return;
		}
		browserDatabricksNotice = addNotice(
			"Models need a Databricks sign-in on the server. Add one from the HitchQuill app: Library → Sign-ins. (Signing in from the browser itself needs a Databricks sign-in app set up on this server by whoever runs it.)",
			{ tone: "warning", source: "Databricks", popup: true, sticky: true },
		);
		if (!info.signedIn) watchBrowserDatabricks(browserDatabricksNotice);
		return;
	}
	const back = `${location.pathname}${location.search}${location.hash}`;
	removeNotice(browserDatabricksNotice);
	browserDatabricksNotice = addNotice(
		needed && info.signedIn
			? "Your Databricks sign-in stopped working. Sign in again to use models here."
			: "Sign in to Databricks to use models here.",
		{
			tone: "warning",
			source: "Databricks",
			popup: true,
			sticky: true,
			actions: [
				{
					label: "Sign in to Databricks",
					run: () => {
						location.assign(
							`/api/v1/web/oauth/databricks/start?returnTo=${encodeURIComponent(back)}`,
						);
					},
				},
			],
		},
	);
	if (!info.signedIn) watchBrowserDatabricks(browserDatabricksNotice);
}

function databricksNeeded(reason) {
	if (
		askedDatabricks ||
		signingInToDatabricks ||
		Date.now() - databricksSignedInAt < SIGNED_IN_GRACE_MS
	)
		return;
	askedDatabricks = true;
	const text =
		reason === "expired"
			? "Your Databricks sign-in has expired. Sign in again to keep using your models."
			: reason === "cli"
				? "The Databricks command-line profile did not work. Sign in with Databricks instead."
				: "Sign in to Databricks to use your models.";
	// A browser tab signs in on the server itself, never through a computer.
	if (inBrowserTab()) {
		if (askedServerModels) return;
		askedServerModels = true;
		void browserDatabricksSignIn(true);
		return;
	}
	removeNotice(databricksNotice);
	databricksNotice = addNotice(text, {
		tone: "warning",
		source: "Databricks",
		popup: true,
		sticky: true,
		actions: [
			{ label: "Sign in with Databricks", run: () => signInToDatabricks() },
			{ label: "Model provider", run: () => runAccountCommand("provider") },
		],
	});
}

export async function signInToDatabricks() {
	if (signingInToDatabricks) return;
	signingInToDatabricks = true;
	removeNotice(databricksNotice);
	databricksNotice = undefined;
	tell("Finish signing in to Databricks in your browser.", {
		source: "Databricks",
	});
	try {
		await context().request("account.databricksSignIn");
		databricksSignedIn();
		tell("Signed in to Databricks.", { source: "Databricks" });
	} catch (error) {
		askedDatabricks = false;
		tell(`Databricks sign-in did not finish. ${error.message}`, {
			tone: "warning",
			source: "Databricks",
			actions: [{ label: "Try again", run: () => signInToDatabricks() }],
		});
	} finally {
		signingInToDatabricks = false;
	}
}

/** @type {number | undefined} */
let signingNotice;

/** Opens the browser sign-in. Resolves true once it has arrived. */
export async function signIn() {
	const ctxNow = context();
	if (!status?.server) {
		tell("This build has no team server to sign in to.");
		return false;
	}
	const arrived = new Promise((resolve) => {
		const stop = ctxNow.on("account", (message) => {
			if (message.signIn) {
				stop();
				resolve(message.signIn === "done");
			}
		});
	});
	let url;
	try {
		({ url } = await ctxNow.request("account.signIn"));
	} catch (error) {
		tell(`Couldn't start the sign-in. ${error.message}`, { tone: "error" });
		return false;
	}
	removeNotice(signingNotice);
	signingNotice = addNotice(
		"Finish signing in to HitchQuill in your browser. HitchQuill picks it up by itself.",
		{
			source: "Sign-in",
			sticky: true,
			popup: true,
			actions: [
				{
					label: "Copy the link",
					run: async () => {
						await navigator.clipboard.writeText(url).catch(() => undefined);
						ctxNow.toast("Copied the sign-in link.");
					},
				},
				{
					label: "Cancel",
					run: () => ctxNow.request("account.cancelSignIn"),
				},
			],
		},
	);
	const done = await arrived;
	removeNotice(signingNotice);
	signingNotice = undefined;
	return done;
}

/** HitchQuill is not for use without the work sign-in when the build needs
 * it: asked at launch and after a sign-out, as HitchQuill Code's login gate. */
export async function signInGate() {
	const ctxNow = context();
	const returning = Boolean(localStorage.getItem("hq.signedInBefore"));
	const first = returning
		? "You are signed out. Sign in to keep using HitchQuill."
		: "Sign in to start using HitchQuill.";
	let message = first;
	for (;;) {
		const choice = await ctxNow.prompt({
			kind: "choice",
			title: returning ? "Sign in to HitchQuill" : "Welcome to HitchQuill",
			prompt: `${message}\n\nYou sign in with your work account. HitchQuill uses it to know who you are and to show your team's usage.`,
			buttons: ["Sign in with Azure AD"],
			tone: "info",
		});
		if (choice && "index" in choice) {
			if (await signIn()) {
				localStorage.setItem("hq.signedInBefore", "1");
				return;
			}
			message = "Sign-in did not finish. No sign-in arrived in the browser.";
			continue;
		}
		const sure = await ctxNow.prompt({
			kind: "choice",
			title: "Login is required to use HitchQuill",
			prompt: "HitchQuill will close if you cancel.",
			buttons: ["Sign in with Azure AD"],
			tone: "warning",
		});
		if (sure && "index" in sure) {
			message = first;
			if (await signIn()) {
				localStorage.setItem("hq.signedInBefore", "1");
				return;
			}
			message = "Sign-in did not finish. No sign-in arrived in the browser.";
			continue;
		}
		await ctxNow.request("account.quit");
		return;
	}
}

export async function signOut() {
	const ctxNow = context();
	const { count } = await ctxNow
		.request("account.workingRuns")
		.catch(() => ({ count: 0 }));
	const choice = await ctxNow.prompt({
		kind: "choice",
		title: "Sign out of HitchQuill?",
		prompt: `Your chats and files stay on this computer. This signs you out of HitchQuill and of Databricks on this computer, so the next person to open HitchQuill here has no access to your models. You will need to sign in again to use HitchQuill's models, usage and connectors.${count > 0 ? ` ${count} chat ${count === 1 ? "run is" : "runs are"} working and will stop; each chat offers Resume afterwards.` : ""}`,
		buttons: ["Sign out"],
		tone: "warning",
	});
	if (!choice || !("index" in choice)) return;
	await ctxNow.request("account.signOut");
	await refreshAccount();
	tell("Signed out of HitchQuill and Databricks.");
	if (status?.workAccount) void signInGate();
}

export async function restartDaemons() {
	const ctxNow = context();
	const { count } = await ctxNow
		.request("account.workingRuns")
		.catch(() => ({ count: 0 }));
	if (count > 0) {
		const choice = await ctxNow.prompt({
			kind: "choice",
			title: "Restart the agent?",
			prompt: `${count} chat ${count === 1 ? "run is" : "runs are"} working. Restarting the agent daemons stops ${count === 1 ? "it" : "them"}; each chat offers Resume afterwards.`,
			buttons: ["Restart anyway"],
			tone: "warning",
		});
		if (!choice || !("index" in choice)) return;
	}
	connection = "reconnecting";
	changed();
	ctxNow.toast("Restarting HitchQuill agent daemons…");
	const result = await ctxNow.request("account.restartDaemons");
	await pollConnection();
	if (connection !== "connected") changed();
	tell(
		result.failed?.length
			? `Restarted ${result.restarted} of ${result.restarted + result.failed.length} agent daemons. ${result.failed.join("; ")}`
			: `Restarted ${result.restarted} agent daemon${result.restarted === 1 ? "" : "s"}.`,
		{ tone: result.failed?.length ? "warning" : "info" },
	);
}

/** The profile menu's rows: HitchQuill Code's list (src/shellLogic.ts), less
 * what this app does not have. */
export function profileItems(runnable) {
	const inBrowser = Boolean(ctx?.info.remote);
	const items = accountItems({
		canSwitchView: false,
		workAccount: Boolean(status?.workAccount),
		signedIn: Boolean(status?.signedIn),
		...(status?.name ? { name: status.name } : {}),
	}).filter(
		// From a browser what only works at the computer is not offered:
		// `runnable` (commands.js) leaves it out.
		(item) =>
			runnable(item) && (item.id !== "dashboard" || Boolean(status?.server)),
	);
	return items;
}

/** Profile rows a browser tab does not get (src/host/remote.ts refuses
 * their requests). */

let closeProfile;
/** The dropdown under the account button.
 * @param {HTMLElement} anchor @param {{ version: string, runnable: (item: any) => boolean, run: (item: any) => void }} options */
export function toggleProfile(anchor, options) {
	if (closeProfile) {
		closeProfile();
		return;
	}
	void refreshAccount(true).catch(() => undefined);
	const items = profileItems(options.runnable);
	anchor.classList.add("open");
	closeProfile = openHitchQuillProfile(
		anchor,
		{
			...(status?.name ? { name: status.name } : {}),
			...(status?.email ? { email: status.email } : {}),
			initials: initials(status?.name),
			status: status?.status ?? "Working on this computer",
			// One view for everyone: the developer view.
			view: "developer",
			version: options.version,
			items: items.map(({ id, label, description, section, danger }) => ({
				id,
				label,
				section,
				...(description ? { description } : {}),
				...(danger ? { danger } : {}),
			})),
		},
		(id) => {
			const item = items.find((entry) => entry.id === id);
			if (item) options.run(item);
		},
		() => {
			closeProfile = undefined;
			anchor.classList.remove("open");
		},
	);
}

/** The bell: the list of notifications. @param {HTMLElement} anchor */
export function toggleBell(anchor) {
	toggleNotifications(anchor, changed);
}

export function unread() {
	return unreadCount();
}

/** Runs a profile row by its id, through the app's commands (for buttons in
 * notices). Set by main.js. */
let runById = (_id) => {};
export function setProfileRunner(run) {
	runById = run;
}
function runAccountCommand(id) {
	runById(id);
}

/** The footer's part: a short status line, and the connection or sign-in
 * when something is wrong (HitchQuill Code's footerConnection). */
export function footerParts(runCommand) {
	const parts = [];
	if (statusLine) parts.push(element("span", "hq-footer-status", statusLine));
	// Browser use is shown and turned off in the profile menu ("Stop using
	// this computer from the browser", with how many tabs are connected),
	// not in the footer.
	const line = footerConnection({
		status: connection,
		workAccount: Boolean(status?.workAccount),
		signedIn: Boolean(status?.signedIn),
	});
	if (line) {
		const node = element(
			line.command ? "button" : "span",
			`hq-footer-connection${line.warning ? " warning" : ""}`,
		);
		if (node instanceof HTMLButtonElement) {
			node.type = "button";
			node.addEventListener("click", () => runCommand(line.command));
		}
		node.title = line.tooltip;
		const match = /^\$\(([\w~-]+)\)\s*(.*)$/.exec(line.text);
		if (match) {
			const [name, spin] = match[1].split("~");
			const icon = element(
				"span",
				`codicon codicon-${name}${spin ? " codicon-modifier-spin" : ""}`,
			);
			icon.setAttribute("aria-hidden", "true");
			node.append(icon, element("span", undefined, match[2]));
		} else node.textContent = line.text;
		parts.push(node);
	}
	return parts;
}
