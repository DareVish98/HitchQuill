// The Orchestrations screen.
import { element } from "../../dom.js";

export default {
	/** @param {HTMLElement} root @param {import("../../context.js").ScreenContext} _context */
	mount(root, _context) {
		const empty = element("div", "screen-empty");
		empty.append(element("h1", undefined, "Orchestrations"));
		root.append(empty);
		return () => {};
	},
};
