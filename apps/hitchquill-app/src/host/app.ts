/** Requests about the app itself: its folders, version and preferences. */
import { oneOf, text } from "./check.js";
import { isRemote } from "./remote.js";
import { computerName } from "./remote-service.js";
import { type Handlers, handler } from "./types.js";

/** Preferences the page may read and write, and the values each allows. */
const PREFERENCES = {
	theme: ["dark", "light"],
	route: [
		"headquarters",
		"workspace",
		"orchestrations",
		"scheduled",
		"library",
		"admin",
	],
} as const;

type Preference = keyof typeof PREFERENCES;

export const appHandlers: Handlers = {
	"app.info": handler(
		() => ({}),
		async (_params, context) => ({
			version: context.appVersion,
			platform: process.platform,
			// Asked from a browser tab (docs/web-app.md): the page leaves out
			// what only works at the computer.
			remote: isRemote(),
			// Where this host runs (docs/design/cloud-workspace.md).
			environment: context.environment?.kind ?? "computer",
			environmentName: context.environment?.name ?? computerName(),
			folders: await context.folders(),
			preferences: Object.fromEntries(
				Object.keys(PREFERENCES).map((key) => [key, context.settings.get(key)]),
			),
		}),
	),
	"app.folders": handler(
		() => ({}),
		(_params, context) => context.folders(),
	),
	"app.setPreference": handler(
		(input) => {
			const key = oneOf(
				input.key,
				"key",
				Object.keys(PREFERENCES) as Preference[],
			);
			return { key, value: oneOf(input.value, "value", PREFERENCES[key]) };
		},
		async ({ key, value }, context) => {
			await context.settings.set(key, value);
			return { ok: true };
		},
	),
	"app.update.state": handler(
		() => ({}),
		(_params, context) => context.updates?.state() ?? { status: "idle" },
	),
	"app.update.install": handler(
		() => ({}),
		async (_params, context) => {
			if (!context.updates) throw new Error("This copy can't update itself");
			await context.updates.install();
			return context.updates.state();
		},
	),
	"app.update.restart": handler(
		() => ({}),
		async (_params, context) => {
			if (!context.updates) throw new Error("This copy can't update itself");
			await context.updates.restart();
			return { ok: true };
		},
	),
	"app.openLink": handler(
		(input) => {
			const url = text(input.url, "url", { max: 4096 });
			if (!/^https:\/\//.test(url)) throw new Error("Only https links open");
			return { url };
		},
		async ({ url }, context) => {
			await context.openExternal(url);
			return { ok: true };
		},
	),
};
