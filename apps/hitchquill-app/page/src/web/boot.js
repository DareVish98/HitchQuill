// HitchQuill in the browser (docs/web-app.md): the start of the page served
// at /app on the team server. It finds the person's computers and connects
// to one. The app's own page (../main.js, loaded right after this by
// index.js) waits for that line: its first request is answered once it is up.
import "./web.css";
import { deferredBridge, Line, listComputers } from "./transport.js";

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

async function start() {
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
	const computers = found.computers ?? [];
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

void start();
