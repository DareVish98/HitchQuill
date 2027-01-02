// HitchQuill in the browser (docs/web-app.md): the start of the page served
// at /app on the team server. It starts the person's cloud workspace and
// connects to it: chats run on the server, never on the person's computer. The app's own page (../main.js, loaded right after this by
// index.js) waits for that line: its first request is answered once it is up.
import "./web.css";
import { Hosts } from "../hosts.js";
import {
	api,
	deferredBridge,
	Line,
	listComputers,
	startedSignIns,
} from "./transport.js";

const hq = deferredBridge();
/** @type {any} */ (window).hq = hq;

const screen = /** @type {HTMLElement} */ (document.getElementById("screen"));
const appRoot = /** @type {HTMLElement} */ (document.getElementById("app"));
appRoot.classList.add("hq-web");

/** @param {string} tag @param {string} [className] @param {string} [text] */
function el(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

/** @param {string} label @param {() => void} run @param {string} [className] */
function action(label, run, className = "t-btn") {
	const node = /** @type {HTMLButtonElement} */ (
		el("button", className, label)
	);
	node.type = "button";
	node.addEventListener("click", run);
	return node;
}

/** The start card: what is happening, and what the person can do. */
function card(title, lines, actions = [], extra) {
	const box = el("section", "hq-web-card");
	box.setAttribute("aria-live", "polite");
	box.append(el("h1", undefined, title));
	for (const line of lines) box.append(el("p", undefined, line));
	if (extra) box.append(extra);
	if (actions.length) {
		const row = el("div", "hq-web-actions");
		row.append(...actions);
		box.append(row);
	}
	const wrap = el("div", "hq-web-start");
	wrap.append(box);
	screen.replaceChildren(wrap);
}

/** The cloud workspace, once it is on for this person. The browser never
 * drives a computer: the app on a computer reaches the same workspace. */
async function start() {
	// The icon font loads when an icon first shows, which may be after this
	// tab's gateway sign-in ran out: it is fetched now, while it can be.
	void document.fonts?.load?.("16px codicon").catch(() => undefined);
	let found;
	try {
		found = await api("/v1/web/workspace");
	} catch (error) {
		const status = /** @type {any} */ (error)?.status;
		if (status === 401) {
			location.reload();
			return;
		}
		card(
			"Can't reach the team server",
			[String(/** @type {any} */ (error)?.message ?? error)],
			[action("Try again", () => void start(), "t-btn t-primary")],
		);
		return;
	}
	if (found?.enabled) await startCloud();
	else
		card("Cloud workspaces aren't on for you yet", [
			"HitchQuill in the browser runs your chats in a workspace on the team server. Ask your HitchQuill admin to turn it on for you.",
		]);
}

/** How long a cold start may take before the page says something is wrong. */
const START_MS = 4 * 60_000;
const hosts = new Hosts();

/** @param {Line} line @returns {import("../hosts.js").Bridge} */
function lineBridge(line) {
	return {
		request: (message) => line.request(message),
		onEvent: (listener) => {
			line.events.add(listener);
			return () => line.events.delete(listener);
		},
	};
}

/** The person's cloud workspace from /v1/web/computers, once it is listed. */
async function cloudComputer() {
	const found = await listComputers();
	return {
		cloud: (found.computers ?? []).find(
			(computer) => computer.kind === "cloud",
		),
	};
}

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** How long to wait before connecting again when the line drops before the
 * page has loaded, longer each time. */
const REDIAL_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];
/** Lines dropped in a row before the page loaded. */
let drops = 0;
/** A start under way: a second one would dial a second line. */
let starting = false;

/** Starts the workspace if it is stopped and waits for its line. */
async function startCloud() {
	if (starting) return;
	starting = true;
	try {
		await startAndConnect();
	} finally {
		starting = false;
	}
}

/** The line dropped before the page loaded: the pod may have stopped between
 * listing and dialling, so its state is read again, after a wait that grows.
 * @param {string} state @param {string} [detail] */
function droppedEarly(state, detail) {
	const again = () => {
		drops = 0;
		void startCloud();
	};
	const tryAgain = [action("Try again", again, "t-btn t-primary")];
	if (state === "too-many") {
		card(
			"Too many tabs are open",
			["Close another HitchQuill tab, then try again."],
			tryAgain,
		);
		return;
	}
	if (state === "disconnected" || drops >= REDIAL_MS.length) {
		drops = 0;
		card(
			"Can't connect to your workspace",
			[
				detail && detail !== "offline"
					? detail
					: "It may be restarting. Try again in a minute.",
			],
			tryAgain,
		);
		return;
	}
	const wait = REDIAL_MS[drops++];
	setTimeout(() => void startCloud(), wait);
}

async function startAndConnect() {
	// Running already (most reloads): only connecting, so it says no more.
	card("Connecting…", []);
	const began = Date.now();
	try {
		let { cloud } = await cloudComputer();
		if (!cloud?.online)
			card("Starting your workspace…", [
				"Your chats run on the team server, so they keep going when your computer is off.",
			]);
		if (!cloud?.online && cloud?.workspace?.state !== "starting")
			await api("/v1/web/workspace/start", { method: "POST" });
		while (!cloud?.online) {
			if (Date.now() - began > START_MS)
				throw new Error(
					"Your workspace is taking too long to start. Try again in a minute.",
				);
			if (cloud?.workspace?.state === "failed")
				throw new Error(
					cloud.workspace.problem ?? "Your workspace could not start.",
				);
			await sleep(2_000);
			({ cloud } = await cloudComputer());
		}
		connectCloud(cloud);
	} catch (error) {
		const status = /** @type {any} */ (error)?.status;
		if (status === 401) {
			location.reload();
			return;
		}
		card(
			status === 429
				? "The server is full right now"
				: "Can't start your workspace",
			[String(/** @type {any} */ (error)?.message ?? error)],
			[action("Try again", () => void startCloud(), "t-btn t-primary")],
		);
	}
}

/** @param {import("./transport.js").Computer} cloud */
function connectCloud(cloud) {
	const line = new Line(cloud);
	let loaded = false;
	const banner = el("div", "hq-web-banner");
	banner.hidden = true;
	banner.setAttribute("role", "status");
	document.body.append(banner);
	/** @type {any} */ (window).hqWeb = {
		computer: { ...cloud, name: "Cloud" },
		hosts,
	};
	/** @param {string} text @param {HTMLElement} [button] */
	const say = (text, button) => {
		banner.replaceChildren(el("span", undefined, text));
		if (button) banner.append(button);
		banner.hidden = false;
	};
	/** Starts a stopped workspace, then dials it. */
	const startAgain = async () => {
		say("Starting your workspace…");
		try {
			await api("/v1/web/workspace/start", { method: "POST" });
			line.again();
		} catch (error) {
			if (line.state === "online") return;
			say(
				`Your workspace could not start: ${/** @type {any} */ (error)?.message ?? error}`,
				action("Try again", () => void startAgain()),
			);
		}
	};
	/** What the line is waiting for. A workspace that stopped (idle, or
	 * stopped by the person) starts again only when asked: redialling alone
	 * would never bring it back. */
	const explainDrop = async () => {
		const { cloud: now } = await cloudComputer().catch(() => ({
			cloud: undefined,
		}));
		if (line.state === "online" || !now || now.online) return;
		const at = now.workspace?.state;
		if (at === "starting") say("Your workspace is starting…");
		else if (at === "stopped" || at === "failed")
			say(
				at === "failed"
					? (now.workspace?.problem ?? "Your workspace stopped unexpectedly.")
					: "Your workspace has stopped.",
				action("Start it", () => void startAgain()),
			);
	};
	line.watch((state, detail) => {
		if (state === "online") {
			banner.hidden = true;
			drops = 0;
			if (detail === "reconnected" && loaded) {
				location.reload();
				return;
			}
			if (loaded) return;
			loaded = true;
			document.title = "HitchQuill";
			hosts.add({
				id: "cloud",
				name: "Cloud",
				environment: "cloud",
				bridge: lineBridge(line),
			});
			hq.attach(
				/** @type {any} */ ({
					request: (message) => hosts.request(message),
					events: { add: (listener) => hosts.onEvent(listener) },
				}),
			);
			void finishSignIn(savedSignIn());
			listenForSignIns();
			return;
		}
		if (state === "connecting") return;
		if (!loaded) {
			line.stop();
			banner.remove();
			droppedEarly(state, detail);
			return;
		}
		const again = () => action("Connect again", () => line.again());
		if (state === "too-many") {
			say("Too many HitchQuill tabs are open. Close one.", again());
			return;
		}
		if (state === "disconnected") {
			say("This tab was disconnected.", again());
			return;
		}
		// Each redial that fails comes here: what it said already stays.
		if (banner.hidden) say("Your workspace is reconnecting…", again());
		void explainDrop();
	});
	void line.open();
}

/** A connector sign-in that came back to /app/oauth-callback.html in a tab
 * no other tab took it from (oauth-callback.js): this tab finishes it. */
function savedSignIn() {
	try {
		const saved = JSON.parse(sessionStorage.getItem("hq.web.oauth") ?? "null");
		sessionStorage.removeItem("hq.web.oauth");
		return saved;
	} catch {
		return null;
	}
}

let listening = false;
/** A sign-in this tab started came back in the tab the provider sent the
 * browser to: this tab tells that one it has it, and finishes it. */
function listenForSignIns() {
	if (listening || typeof BroadcastChannel !== "function") return;
	listening = true;
	const channel = new BroadcastChannel("hq.web.oauth");
	channel.onmessage = (event) => {
		const result = event.data?.result;
		if (typeof result?.state !== "string" || !startedSignIns.has(result.state))
			return;
		startedSignIns.delete(result.state);
		channel.postMessage({ taken: result.state });
		void finishSignIn(result);
	};
}

/** The workspace finishes a sign-in with the verifier it kept.
 * @param {{ state?: string, code?: string, problem?: string, error?: string } | null} saved */
async function finishSignIn(saved) {
	if (!saved?.state) return;
	const note = el("div", "hq-web-banner");
	note.setAttribute("role", "status");
	document.body.append(note);
	try {
		await hosts.request({
			kind: "connectors.oauthComplete",
			host: "cloud",
			state: saved.state,
			...(saved.code ? { code: saved.code } : {}),
			...(saved.error && /^[a-z_]{1,40}$/.test(saved.error)
				? { error: saved.error }
				: {}),
		});
		if (saved.problem) throw new Error(saved.problem);
		note.textContent =
			"Signed in. The connector is connecting in your workspace.";
	} catch (error) {
		note.textContent = `The sign-in didn't finish: ${error?.message ?? error}`;
	}
	setTimeout(() => note.remove(), 8_000);
}

void start();
