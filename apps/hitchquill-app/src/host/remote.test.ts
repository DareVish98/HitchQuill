import { describe, expect, it } from "vitest";
import { appHandlers } from "./app.js";
import { dispatch } from "./dispatch.js";
import {
	dispatchRemote,
	isRemote,
	ON_COMPUTER,
	REFUSED_REMOTELY,
	refuseOnComputer,
	remoteOpen,
} from "./remote.js";
import { remoteControlHandlers } from "./remote-control.js";
import { type Handlers, type HostContext, handler } from "./types.js";

function contextFor(opened: string[] = []): HostContext {
	const values = new Map<string, unknown>();
	return {
		client: async () => {
			throw new Error("no daemon in this test");
		},
		folders: async () => [{ path: "/home/me", name: "Personal", home: true }],
		send: () => undefined,
		settings: {
			get: <T>(key: string) => values.get(key) as T | undefined,
			set: async (key, value) => {
				values.set(key, value);
			},
		},
		async openExternal(target) {
			if (remoteOpen(target)) return;
			opened.push(target);
		},
		appVersion: "9.9.9",
	};
}

const probe: Handlers = {
	"probe.where": handler(
		() => ({}),
		() => ({ remote: isRemote() }),
	),
	"probe.finder": handler(
		() => ({}),
		() => {
			refuseOnComputer("Showing files in Finder");
			return { ok: true };
		},
	),
	"probe.file": handler(
		() => ({}),
		async (_params, context) => {
			await context.openExternal("/home/me/notes.txt");
			return { ok: true };
		},
	),
	"probe.nothing": handler(
		() => ({}),
		() => undefined,
	),
};
const handlers: Handlers = {
	...appHandlers,
	...remoteControlHandlers,
	...probe,
};

describe("requests from a browser tab", () => {
	it("are answered by the same handlers, and know they came from a browser", async () => {
		const context = contextFor();
		expect(await dispatch(handlers, { kind: "probe.where" }, context)).toEqual({
			remote: false,
		});
		expect(
			await dispatchRemote(handlers, { kind: "probe.where" }, context),
		).toEqual({ ok: true, result: { remote: true } });
		const info = await dispatchRemote(handlers, { kind: "app.info" }, context);
		expect(info).toMatchObject({
			ok: true,
			result: { version: "9.9.9", remote: true },
		});
		expect(
			((await dispatch(handlers, { kind: "app.info" }, context)) as any).remote,
		).toBe(false);
	});

	it("hand links back to the tab to open, instead of opening them on the computer", async () => {
		const opened: string[] = [];
		const context = contextFor(opened);
		const answer = await dispatchRemote(
			handlers,
			{ kind: "app.openLink", url: "https://example.test/docs" },
			context,
		);
		expect(answer).toEqual({
			ok: true,
			result: { ok: true },
			open: ["https://example.test/docs"],
		});
		expect(opened).toEqual([]);
		// From the app's own window it opens on the computer, as before.
		await dispatch(
			handlers,
			{ kind: "app.openLink", url: "https://example.test/docs" },
			context,
		);
		expect(opened).toEqual(["https://example.test/docs"]);
	});

	it("refuse what acts on the computer's desktop", async () => {
		const context = contextFor();
		expect(
			await dispatchRemote(handlers, { kind: "probe.finder" }, context),
		).toEqual({ ok: false, error: `Showing files in Finder ${ON_COMPUTER}` });
		expect(
			await dispatchRemote(handlers, { kind: "probe.file" }, context),
		).toEqual({ ok: false, error: `Opening files ${ON_COMPUTER}` });
		expect(await dispatch(handlers, { kind: "probe.finder" }, context)).toEqual(
			{
				ok: true,
			},
		);
	});

	it("refuse sign-ins, secrets, security settings, updates and quitting by name", async () => {
		const context = contextFor();
		for (const kind of [
			"account.signIn",
			"account.signOut",
			"account.provider.save",
			"account.quit",
			"app.update.install",
			"app.update.restart",
			"library.setMcpToken",
			"library.addMcp",
			"library.trustSkill",
			"account.remote.set",
		]) {
			expect(REFUSED_REMOTELY.has(kind)).toBe(true);
			expect(await dispatchRemote(handlers, { kind }, context)).toEqual({
				ok: false,
				error: `That ${ON_COMPUTER}`,
			});
		}
	});

	it("never throw: a bad request is an answer too", async () => {
		const context = contextFor();
		expect(await dispatchRemote(handlers, "nope", context)).toEqual({
			ok: false,
			error: "Not a request",
		});
		expect(
			await dispatchRemote(handlers, { kind: "fs.readFile" }, context),
		).toEqual({ ok: false, error: "That request is not allowed" });
		expect(
			await dispatchRemote(
				handlers,
				{ kind: "app.setPreference", key: "theme", value: "pink" },
				context,
			),
		).toMatchObject({ ok: false });
		// An answer of nothing still says it worked.
		expect(
			await dispatchRemote(handlers, { kind: "probe.nothing" }, context),
		).toEqual({ ok: true, result: null });
	});

	it("leave the computer as it was afterwards", async () => {
		await dispatchRemote(handlers, { kind: "probe.where" }, contextFor());
		expect(isRemote()).toBe(false);
		expect(remoteOpen("https://example.test")).toBe(false);
	});

	it("keep turning it on or off to the computer itself", async () => {
		const context = contextFor();
		let enabled = false;
		context.remoteControl = {
			state: async () => ({
				enabled,
				available: true,
				connected: false,
				browsers: 0,
			}),
			set: async (on) => {
				enabled = on;
				return { enabled, available: true, connected: false, browsers: 0 };
			},
			disconnectAll: () => undefined,
		};
		expect(
			await dispatchRemote(
				handlers,
				{ kind: "account.remote.set", enabled: false },
				context,
			),
		).toMatchObject({ ok: false });
		await dispatch(
			handlers,
			{ kind: "account.remote.set", enabled: true },
			context,
		);
		expect(enabled).toBe(true);
		expect(
			await dispatchRemote(handlers, { kind: "account.remote.state" }, context),
		).toMatchObject({ ok: true, result: { enabled: true } });
	});
});
