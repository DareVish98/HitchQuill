// Which screen is showing, and back and forward between screens and chats
// (the shell's own ShellHistory, so both apps behave the same).
import { ShellHistory } from "@shell/shellLogic";

export const ROUTES = /** @type {const} */ ([
	"headquarters",
	"workspace",
	"orchestrations",
	"scheduled",
	"library",
	"admin",
]);

/**
 * @typedef {{ route: string, arg?: any }} Place
 */
export class Router {
	/** @param {(place: Place) => void} show */
	constructor(show) {
		this.show = show;
		this.history = new ShellHistory();
		/** @type {Place} */
		this.place = { route: "headquarters" };
	}

	/** @param {string} route @param {any} [arg] */
	go(route, arg) {
		if (!ROUTES.includes(/** @type {any} */ (route))) route = "headquarters";
		this.place = { route, arg };
		this.history.visit({ route: /** @type {any} */ (route), label: key(arg) });
		this.places.set(this.history.current, this.place);
		this.show(this.place);
	}

	back() {
		const entry = this.history.back();
		if (entry) this.restore(entry);
	}

	forward() {
		const entry = this.history.forward();
		if (entry) this.restore(entry);
	}

	/** @param {any} entry */
	restore(entry) {
		this.place = this.places.get(entry) ?? { route: entry.route };
		this.show(this.place);
	}

	places = new WeakMap();
}

/** What makes two places on one screen different (a chat, a Library tab). */
function key(arg) {
	if (arg === undefined || arg === null) return undefined;
	if (typeof arg !== "object") return String(arg);
	return JSON.stringify(arg);
}
