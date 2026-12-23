// HitchQuill in the browser (docs/web-app.md): the start of the page served
// at /app on the team server. It finds the person's computers and connects
// to one. The app's own page (../main.js, loaded right after this by
// index.js) waits for that line: its first request is answered once it is up.
import "./web.css";
import { Hosts } from "../hosts.js";
import { api, deferredBridge, Line, listComputers } from "./transport.js";

const hq = deferredBridge();
/** @type {any} */ (window).hq = hq;

const CHOSEN = "hq.web.computer";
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

const HOW_TO = [
	"In HitchQuill on your computer, open the profile menu (your initials, top right) and turn on “Use this computer from the browser”.",
	"Your computer needs to be on, with HitchQuill open. Your chats run there, on your own files, as they do in the app.",
];

let polling = 0;

/** Cloud workspaces on (docs/design/cloud-workspace.md): the workspace first,
 * the person's computers beside it. Off: the computer picker, as before. */
async function start() {
	if (new URLSearchParams(location.search).has("pick")) {
		await startComputer();
		return;
	}
	let found;
	try {
		found = await api("/v1/web/workspace");
	} catch (error) {
		const status = /** @type {any} */ (error)?.status;
		if (status === 401) {
			location.reload();
			return;
		}
		found = undefined;
	}
	if (found?.enabled) await startCloud();
	else await startComputer();
}

async function startComputer() {
	clearTimeout(polling);
	card("HitchQuill", ["Looking for your computers…"]);
	let found;
	try {
		found = await listComputers();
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
	// The cloud workspace is not a computer to pick: it has its own start.
	const computers = (found.computers ?? []).filter(
		(computer) => computer.kind !== "cloud",
	);
	const online = computers.filter((computer) => computer.online);
	const remembered = localStorage.getItem(CHOSEN);
	const pick = new URLSearchParams(location.search).has("pick");
	const chosen =
		!pick &&
		(online.find((computer) => computer.computerId === remembered) ??
			(online.length === 1 ? online[0] : undefined));
	if (chosen) {
		connect(chosen);
		return;
	}
	if (!online.length) {
		card(
			computers.length
				? "Your computer is offline"
				: "Use HitchQuill on your computer from here",
			computers.length
				? [
						`${computers.map((computer) => computer.name).join(", ")} ${computers.length === 1 ? "is" : "are"} not connected right now. Open HitchQuill on it, with “Use this computer from the browser” turned on, and this page connects by itself.`,
					]
				: HOW_TO,
			[action("Try again", () => void start(), "t-btn t-primary")],
		);
		// Connects by itself once a computer comes online.
		polling = window.setTimeout(() => void start(), 5_000);
		return;
	}
	const list = el("div", "hq-web-computers");
	list.setAttribute("role", "list");
	for (const computer of computers) {
		const row = action(
			"",
			() => {
				if (!computer.online) return;
				history.replaceState(null, "", location.pathname);
				connect(computer);
			},
			`hq-web-computer${computer.online ? "" : " offline"}`,
		);
		row.setAttribute("role", "listitem");
		row.disabled = !computer.online;
		row.append(
			el("span", "codicon codicon-device-desktop"),
			el("strong", undefined, computer.name),
			el("span", "hq-web-state", computer.online ? "Online" : "Offline"),
		);
		list.append(row);
	}
	card(
		"Choose a computer",
		["Your chats run on the computer you choose."],
		[action("Refresh", () => void start())],
		list,
	);
}

/** @param {import("./transport.js").Computer} computer */
function connect(computer) {
	card(`Connecting to ${computer.name}…`, ["Your chats run on this computer."]);
	const line = new Line(computer);
	/** @type {any} */ (window).hqWeb = {
		computer,
		/** Back to the list of computers. */
		switchComputer() {
			line.stop();
			localStorage.removeItem(CHOSEN);
			location.search = "?pick";
		},
	};
	let loaded = false;
	const banner = el("div", "hq-web-banner");
	banner.hidden = true;
	banner.setAttribute("role", "status");
	document.body.append(banner);
	line.watch((state, detail) => {
		if (state === "online") {
			localStorage.setItem(CHOSEN, computer.computerId);
			banner.hidden = true;
			if (detail === "reconnected" && loaded) {
				// What happened while the line was down never arrived: start the
				// page again on the same screen.
				location.reload();
				return;
			}
			if (!loaded) {
				loaded = true;
				document.title = `HitchQuill · ${computer.name}`;
				// The page's own requests wait until this browser has paired.
				void pairThenStart(line, computer);
			}
			return;
		}
		if (state === "connecting") return;
		const text =
			state === "disconnected"
				? `${computer.name} disconnected this browser. Connect again when you are ready.`
				: state === "too-many"
					? `${computer.name} has too many browser tabs connected. Close one, then try again.`
					: `${computer.name} is offline. Reconnecting…`;
		if (!loaded) {
			card(
				state === "offline" ? `${computer.name} is offline` : "Not connected",
				[text, ...(state === "offline" ? [HOW_TO[1]] : [])],
				[
					action("Try again", () => line.again(), "t-btn t-primary"),
					action("Choose another computer", () =>
						/** @type {any} */ (window).hqWeb.switchComputer(),
					),
				],
			);
			return;
		}
		banner.replaceChildren(el("span", undefined, text));
		if (state !== "offline")
			banner.append(action("Connect again", () => line.again()));
		banner.hidden = false;
	});
	void line.open();
}

/**
 * A browser the computer does not know yet types the code the computer shows
 * (in HitchQuill's window, or the headless host's log). Only then does the
 * page start: until it has paired, the computer answers nothing else.
 * @param {Line} line @param {import("./transport.js").Computer} computer
 */
async function pairThenStart(line, computer) {
	let state;
	try {
		state = await line.request({ kind: "remote.pairing" });
	} catch (error) {
		card(
			"Can't use this computer",
			[String(error?.message ?? error)],
			[
				action("Choose another computer", () =>
					/** @type {any} */ (window).hqWeb.switchComputer(),
				),
			],
		);
		return;
	}
	if (state?.paired) {
		hq.attach(line);
		return;
	}
	const form = /** @type {HTMLFormElement} */ (el("form", "hq-web-pair"));
	const input = /** @type {HTMLInputElement} */ (el("input"));
	input.inputMode = "numeric";
	input.autocomplete = "one-time-code";
	input.maxLength = 6;
	input.pattern = "[0-9]{6}";
	input.required = true;
	input.setAttribute("aria-label", "Code shown on the computer");
	const problem = el("p", "hq-web-problem");
	problem.setAttribute("role", "alert");
	const submit = /** @type {HTMLButtonElement} */ (
		el("button", "t-btn t-primary", "Connect")
	);
	submit.type = "submit";
	form.append(input, submit);
	form.addEventListener("submit", async (event) => {
		event.preventDefault();
		submit.disabled = true;
		problem.textContent = "";
		try {
			await line.request({ kind: "remote.pair", code: input.value.trim() });
			hq.attach(line);
			card(`Connecting to ${computer.name}…`, [
				"Your chats run on this computer.",
			]);
		} catch (error) {
			problem.textContent = String(error?.message ?? error);
			submit.disabled = false;
			input.select();
		}
	});
	const box = el("div");
	box.append(form, problem);
	card(
		`Allow this browser to use ${computer.name}`,
		[
			`${computer.name} is showing a six-digit code in HitchQuill. Type it here. It works for ${state?.minutes ?? 5} minutes.`,
			"This is asked once per browser, and again after you disconnect browsers on the computer.",
		],
		[
			action("Choose another computer", () =>
				/** @type {any} */ (window).hqWeb.switchComputer(),
			),
		],
		box,
	);
	input.focus();
}

// ---- Cloud workspace --------------------------------------------------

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
		computers: (found.computers ?? []).filter(
			(computer) => computer.kind !== "cloud",
		),
	};
}

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Starts the workspace if it is stopped and waits for its line. */
async function startCloud() {
	card("Starting your workspace…", [
		"Your chats run on the team server, so they keep going when your computer is off.",
	]);
	const began = Date.now();
	try {
		let { cloud } = await cloudComputer();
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
			[
				String(/** @type {any} */ (error)?.message ?? error),
				"You can still use HitchQuill on one of your computers from here.",
			],
			[
				action("Try again", () => void startCloud(), "t-btn t-primary"),
				action("Use one of my computers", () => {
					location.search = "?pick";
				}),
			],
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
		/** Computers that are online but have not let this browser in yet. */
		unpaired: /** @type {import("./transport.js").Computer[]} */ ([]),
		pair: (/** @type {import("./transport.js").Computer} */ computer) =>
			void pairComputer(computer),
		switchComputer() {
			location.search = "?pick";
		},
	};
	line.watch((state, detail) => {
		if (state === "online") {
			banner.hidden = true;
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
			void finishSignIn();
			void watchComputers();
			return;
		}
		if (state === "connecting") return;
		if (!loaded) {
			// The pod stopped between listing and dialling: start it again.
			void startCloud();
			return;
		}
		banner.replaceChildren(
			el("span", undefined, "Your workspace is reconnecting…"),
		);
		banner.append(action("Connect again", () => line.again()));
		banner.hidden = false;
	});
	void line.open();
}

/** Lines to the person's computers, by computer id. */
const computerLines = new Map();

/** Adds each online computer that has let this browser in; keeps looking. */
async function watchComputers() {
	for (;;) {
		try {
			const { computers } = await cloudComputer();
			const web = /** @type {any} */ (window).hqWeb;
			web.unpaired = [];
			for (const computer of computers) {
				if (!computer.online) {
					computerLines.get(computer.computerId)?.stop();
					computerLines.delete(computer.computerId);
					hosts.remove(computer.computerId);
					continue;
				}
				if (computerLines.has(computer.computerId)) continue;
				await joinComputer(computer);
			}
		} catch {
			// The next look tries again.
		}
		await sleep(30_000);
	}
}

/** @param {import("./transport.js").Computer} computer */
async function joinComputer(computer) {
	const line = new Line(computer);
	line.watch((state) => {
		if (state === "offline" || state === "disconnected") {
			hosts.remove(computer.computerId);
			computerLines.delete(computer.computerId);
			line.stop();
		}
	});
	void line.open();
	let pairing;
	try {
		pairing = await line.request({ kind: "remote.pairing" });
	} catch {
		line.stop();
		return;
	}
	computerLines.set(computer.computerId, line);
	if (pairing?.paired) {
		hosts.add({
			id: computer.computerId,
			name: computer.name,
			environment: "computer",
			bridge: lineBridge(line),
		});
		return;
	}
	/** @type {any} */ (window).hqWeb.unpaired.push(computer);
	hosts.announce();
}

/** The six-digit code from the computer, in a dialog over the app.
 * @param {import("./transport.js").Computer} computer */
async function pairComputer(computer) {
	const line = computerLines.get(computer.computerId);
	if (!line) return;
	const dialog = /** @type {HTMLDialogElement} */ (
		el("dialog", "hq-web-dialog")
	);
	const form = /** @type {HTMLFormElement} */ (el("form", "hq-web-pair"));
	const input = /** @type {HTMLInputElement} */ (el("input"));
	input.inputMode = "numeric";
	input.autocomplete = "one-time-code";
	input.maxLength = 6;
	input.pattern = "[0-9]{6}";
	input.required = true;
	input.setAttribute("aria-label", "Code shown on the computer");
	const problem = el("p", "hq-web-problem");
	problem.setAttribute("role", "alert");
	const submit = /** @type {HTMLButtonElement} */ (
		el("button", "t-btn t-primary", "Connect")
	);
	submit.type = "submit";
	form.append(input, submit);
	dialog.append(
		el("h1", undefined, `Show ${computer.name}'s chats here`),
		el(
			"p",
			undefined,
			`${computer.name} is showing a six-digit code in HitchQuill. Type it here.`,
		),
		form,
		problem,
		action("Not now", () => dialog.close()),
	);
	dialog.addEventListener("close", () => dialog.remove());
	form.addEventListener("submit", async (event) => {
		event.preventDefault();
		submit.disabled = true;
		problem.textContent = "";
		try {
			await line.request({ kind: "remote.pair", code: input.value.trim() });
			const web = /** @type {any} */ (window).hqWeb;
			web.unpaired = web.unpaired.filter(
				(item) => item.computerId !== computer.computerId,
			);
			hosts.add({
				id: computer.computerId,
				name: computer.name,
				environment: "computer",
				bridge: lineBridge(line),
			});
			dialog.close();
		} catch (error) {
			problem.textContent = String(error?.message ?? error);
			submit.disabled = false;
			input.select();
		}
	});
	document.body.append(dialog);
	dialog.showModal();
	// Reading the pairing state again makes the computer show a fresh code
	// (the first one may have run out while the browser was being used).
	await line.request({ kind: "remote.pairing" }).catch(() => undefined);
	input.focus();
}

/** A connector sign-in that came back to /app/oauth-callback.html: the
 * workspace finishes it with the verifier it kept. */
async function finishSignIn() {
	let saved;
	try {
		saved = JSON.parse(sessionStorage.getItem("hq.web.oauth") ?? "null");
		sessionStorage.removeItem("hq.web.oauth");
	} catch {
		saved = null;
	}
	if (!saved?.state) return;
	const note = el("div", "hq-web-banner");
	note.setAttribute("role", "status");
	document.body.append(note);
	try {
		if (saved.problem) throw new Error(saved.problem);
		await hosts.request({
			kind: "connectors.oauthComplete",
			host: "cloud",
			state: saved.state,
			code: saved.code,
		});
		note.textContent = "Signed in. The connector is ready in your workspace.";
	} catch (error) {
		note.textContent = `The sign-in didn't finish: ${error?.message ?? error}`;
	}
	setTimeout(() => note.remove(), 8_000);
}

void start();
