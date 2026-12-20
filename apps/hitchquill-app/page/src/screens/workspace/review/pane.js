// The review pane beside a chat: its changes, plan and files. Hidden until
// it has something to show.

/** @typedef {import("../../../context.js").ScreenContext} ScreenContext */

export class ReviewPane {
	/** @param {HTMLElement} root @param {ScreenContext} context */
	constructor(root, context) {
		this.root = root;
		this.context = context;
		root.hidden = true;
	}

	/** @param {{ folder?: string, sessionId?: string }} _chat */
	show(_chat) {}

	dispose() {}
}
