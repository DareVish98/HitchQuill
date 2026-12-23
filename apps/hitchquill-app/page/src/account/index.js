// The account side of the page: who is signed in (the profile menu and the
// account button's initials), the sign-in gate and sign-in flow, sign out,
// the footer's connection line, and what the bell shows. Everything secret
// stays in the app (src/host/account.ts); the page sees names and yes/no.
import { inBrowserTab } from "../here.js";
import "./account.css";
import { accountItems, footerConnection, initials } from "@shell/shellLogic";
import { openHitchQuillProfile } from "../context.js";
import { element } from "../dom.js";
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
		if (message.databricksNeeded) databricksNeeded(message.databricksNeeded);
	});
	followRuns(ctx, {
		settings: () => status?.notifications,
		status: showStatusLine,
	});
	void pollConnection();
	setInterval(pollConnection, 15_000);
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
	void refreshChatCopies(ctx);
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

/** Turns using this computer from the browser on or off, saying what it
 * means first. */
export async function toggleRemoteControl() {
	const ctxNow = context();
	if (remote?.enabled) {
		const choice = await ctxNow.prompt({
			kind: "choice",
			title: "Stop using this computer from the browser?",
			prompt:
				remote.browsers > 0
					? `${remote.browsers === 1 ? "A browser tab is" : `${remote.browsers} browser tabs are`} using this computer now. They are disconnected.`
					: "Browser tabs can no longer reach this computer until you turn it on again.",
			buttons: ["Turn off"],
			tone: "warning",
		});
		if (!choice || !("index" in choice)) return;
		remote = await ctxNow.request("account.remote.set", { enabled: false });
		changed();
		tell("This computer is no longer reachable from the browser.");
		return;
	}
	if (!remote?.available) {
		tell(
			"Using this computer from the browser needs your team's HitchQuill server.",
		);
		return;
	}
	const choice = await ctxNow.prompt({
		kind: "choice",
		title: "Use this computer from the browser?",
		prompt: `You can then open HitchQuill at ${remote.url ?? "your team server's /app page"} in a browser, signed in as you, and work with the chats on this computer: they run here, on your files, as they do in this window.\n\nOnly you can connect, only while HitchQuill is open here, and each browser first types a code shown here. Approvals still ask before anything runs; unrestricted chats, standing approvals and trusted scheduled tasks are set only here. Sign-ins, secrets and security settings stay here. You can turn it off or disconnect browsers at any time.`,
		buttons: ["Turn on"],
		tone: "info",
	});
	if (!choice || !("index" in choice)) return;
	try {
		remote = await ctxNow.request("account.remote.set", { enabled: true });
		changed();
		tell(
			remote?.url
				? `This computer can be used from the browser at ${remote.url}`
				: "This computer can be used from the browser.",
		);
	} catch (error) {
		tell(`Couldn't turn it on. ${error.message}`, { tone: "error" });
	}
}

/** "Keep a copy of this computer's chats on the server": so its chats show,
 * read-only, in the browser and the cloud while it is off. Only at the
 * computer, and only with a server that has cloud workspaces. */
let copies =
	/** @type {{ available: boolean, enabled: boolean } | undefined} */ (
		undefined
	);

/** @param {ScreenContext} screenContext */
async function refreshChatCopies(screenContext) {
	if (screenContext.info.remote) return;
	copies = await screenContext
		.request("chatCopies.status")
		.catch(() => undefined);
	changed();
}

/** Turns the server's copy of this computer's chats on or off. */
export async function toggleChatCopies() {
	const ctxNow = context();
	if (!copies?.available) return;
	if (copies.enabled) {
		const choice = await ctxNow.prompt({
			kind: "choice",
			title: "Stop keeping a copy of this computer's chats on the server?",
			prompt:
				"The copies already on the server are deleted. While this computer is off, its chats no longer show in the browser or the cloud, and can't be continued there.",
			buttons: ["Turn off"],
			tone: "warning",
		});
		if (!choice || !("index" in choice)) return;
	}
	try {
		copies = await ctxNow.request("chatCopies.set", {
			enabled: !copies.enabled,
		});
		changed();
		tell(
			copies?.enabled
				? "This computer's chats are copied to the server, readable only by you."
				: "This computer's chats are no longer copied, and its copies are deleted.",
		);
	} catch (error) {
		tell(`Couldn't change it. ${error.message}`, { tone: "error" });
	}
}

/** Sends every browser tab using this computer away. Each must type a new
 * code from this computer to come back. */
export async function disconnectBrowsers() {
	remote = await context().request("account.remote.disconnect");
	changed();
	tell(
		"Disconnected. A browser needs a new code from this computer to connect again.",
	);
}

let askedDatabricks = false;
function databricksNeeded(reason) {
	if (askedDatabricks) return;
	askedDatabricks = true;
	const text =
		reason === "expired"
			? "Your Databricks sign-in has expired. Sign in again to keep using your models."
			: reason === "cli"
				? "The Databricks command-line profile did not work. Sign in with Databricks instead."
				: "Sign in to Databricks to use your models.";
	// A browser tab cannot sign the computer in: say where it happens.
	const tab = inBrowserTab();
	addNotice(tab ? `${text} Sign in in HitchQuill on the computer.` : text, {
		tone: "warning",
		source: "Databricks",
		popup: true,
		sticky: true,
		actions: tab
			? []
			: [
					{ label: "Sign in with Databricks", run: () => signInToDatabricks() },
					{ label: "Model provider", run: () => runAccountCommand("provider") },
				],
	});
}

export async function signInToDatabricks() {
	askedDatabricks = false;
	tell("Finish signing in to Databricks in your browser.", {
		source: "Databricks",
	});
	try {
		await context().request("account.databricksSignIn");
		tell("Signed in to Databricks.", { source: "Databricks" });
	} catch (error) {
		tell(`Databricks sign-in did not finish. ${error.message}`, {
			tone: "warning",
			source: "Databricks",
			actions: [{ label: "Try again", run: () => signInToDatabricks() }],
		});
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
	if (!inBrowser && remote?.available) {
		const at = items.findIndex((item) => item.section !== "settings");
		items.splice(at < 0 ? items.length : at, 0, {
			id: "remoteControl",
			label: remote.enabled
				? "Stop using this computer from the browser"
				: "Use this computer from the browser",
			...(remote.enabled
				? {
						description: remote.browsers
							? `${remote.browsers} browser ${remote.browsers === 1 ? "tab" : "tabs"} connected`
							: remote.connected
								? "On · no browser connected"
								: (remote.problem ?? "On · connecting"),
					}
				: { description: "Open your chats here from any browser" }),
			command: "hitchquill.remoteControl",
			section: "settings",
		});
	}
	if (!inBrowser && copies?.available) {
		const at = items.findIndex((item) => item.section !== "settings");
		items.splice(at < 0 ? items.length : at, 0, {
			id: "chatCopies",
			label: copies.enabled
				? "Stop copying this computer's chats to the server"
				: "Keep a copy of this computer's chats on the server",
			description: copies.enabled
				? "On · its chats show in the browser while it is off"
				: "Off · its chats show elsewhere only while it is on",
			command: "hitchquill.chatCopies",
			section: "settings",
		});
	}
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
	void refreshChatCopies(context());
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
	// This computer is being used from a browser right now: say so, with a
	// way to end it.
	if (remote?.enabled && remote.browsers > 0) {
		const used = element("span", "hq-footer-remote");
		used.append(
			element(
				"span",
				undefined,
				remote.browsers === 1
					? "Used from a browser"
					: `Used from ${remote.browsers} browser tabs`,
			),
		);
		const off = element("button", "hq-footer-remote-off", "Disconnect");
		off.type = "button";
		off.title = "Send the browser away; it needs a new code to come back";
		off.addEventListener("click", () => void disconnectBrowsers());
		const stop = element("button", "hq-footer-remote-off", "Turn off");
		stop.type = "button";
		stop.title = "Stop using this computer from the browser";
		stop.addEventListener("click", () => void toggleRemoteControl());
		used.append(off, stop);
		parts.push(used);
	}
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
