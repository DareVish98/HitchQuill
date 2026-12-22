/**
 * "Use this computer from the browser" (docs/web-app.md): its state for the
 * profile menu and the footer, turning it on and off, and sending every
 * browser tab away. Turning it on or off is refused from a browser tab
 * (remote.ts REFUSED_REMOTELY): only the person at the computer decides.
 */
import { flag } from "./check.js";
import { type Handlers, handler, type RemoteControlState } from "./types.js";

const OFF: RemoteControlState = {
	enabled: false,
	available: false,
	connected: false,
	browsers: 0,
};

export const remoteControlHandlers: Handlers = {
	"account.remote.state": handler(
		() => ({}),
		async (_params, context) => (await context.remoteControl?.state()) ?? OFF,
	),
	"account.remote.set": handler(
		(input) => ({ enabled: flag(input.enabled, "enabled") }),
		async ({ enabled }, context) => {
			if (!context.remoteControl)
				throw new Error("This copy of HitchQuill can't be used from a browser");
			return context.remoteControl.set(enabled);
		},
	),
	"account.remote.disconnect": handler(
		() => ({}),
		async (_params, context) => {
			context.remoteControl?.disconnectAll();
			return (await context.remoteControl?.state()) ?? OFF;
		},
	),
};
