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

/** How long the stand-in takes to answer: ?latency=150 is closer to a busy
 * daemon than the default. */
const latency =
	Number(new URLSearchParams(location.search).get("latency")) || 40;

window.hq = {
	onEvent: listen,
	async request(request) {
		await wait(latency);
		const { kind, ...fields } = request ?? {};
		const handler = Object.hasOwn(handlers, kind) ? handlers[kind] : undefined;
		if (!handler) throw new Error(`That request is not allowed (${kind})`);
		return structuredClone(await handler(fields));
	},
};
