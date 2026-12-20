// A stand-in for the Electron bridge (src/preload.ts) with made-up data, so
// the page runs in a browser. Each screen's requests are answered by its own
// file here, the way src/host/<screen>.ts answers them in the app.
import { accountHandlers } from "./account.js";
import { appHandlers } from "./app.js";
import { listen, wait } from "./bus.js";
import { chatHandlers } from "./chat.js";
import { headquartersHandlers } from "./headquarters.js";
import { libraryHandlers } from "./library.js";
import { orchestrationHandlers } from "./orchestrations.js";
import { reviewHandlers } from "./review.js";
import { scheduledHandlers } from "./scheduled.js";
import { workspaceHandlers } from "./workspace.js";

const handlers = {
	...appHandlers,
	...accountHandlers,
	...reviewHandlers,
	...chatHandlers,
	...workspaceHandlers,
	...headquartersHandlers,
	...orchestrationHandlers,
	...scheduledHandlers,
	...libraryHandlers,
};

window.hq = {
	onEvent: listen,
	async request(request) {
		await wait(40);
		const { kind, ...fields } = request ?? {};
		const handler = Object.hasOwn(handlers, kind) ? handlers[kind] : undefined;
		if (!handler) throw new Error(`That request is not allowed (${kind})`);
		return structuredClone(await handler(fields));
	},
};
