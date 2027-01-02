import { describe, expect, it } from "vitest";
import { appHandlers } from "./app.js";
import { chatHandlers } from "./chat.js";
import { dispatch } from "./dispatch.js";
import { allHandlers } from "./index.js";
import type { RelayClient } from "./relay-client.js";
import {
	ALLOWED_REMOTELY,
	auditAction,
	detached,
	dispatchRemote as dispatchRemoteWith,
	isRemote,
	ON_COMPUTER,
	REFUSED_REMOTELY,
	refuseOnComputer,
	remoteOpen,
} from "./remote.js";
import { remoteControlHandlers } from "./remote-control.js";
import {
	COOLDOWN_MS,
	forBrowser,
	LOCKOUT_MS,
	MAX_WAITING,
	PAIRING_TRIES,
	REMOTE_USERS,
	remoteControlService,
} from "./remote-service.js";
import { scheduledHandlers } from "./scheduled.js";
import { dialogFilesUi } from "./scheduled-cloud.js";
import { type Handlers, type HostContext, handler } from "./types.js";
import { workspaceHandlers } from "./workspace.js";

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
	// Work a request leaves running, with and without `detached`.
	"probe.later": handler(
		(input) => ({ detach: input.detach === true }),
		({ detach }) => {
			const start = () =>
				new Promise<boolean>((resolve) =>
					setTimeout(() => resolve(isRemote()), 20),
				);
			later = detach ? detached(start) : start();
			return { ok: true };
		},
	),
	"probe.addFolder": handler(
		() => ({}),
		async (_params, context) =>
			(
				workspaceHandlers["workspace.addFolder"] as unknown as {
					run(params: unknown, context: HostContext): Promise<unknown>;
				}
			).run({}, context),
	),
	"probe.filesDialog": handler(
		() => ({}),
		async () => dialogFilesUi().ask({ hasRepository: true }),
	),
};
let later: Promise<boolean> | undefined;
const handlers: Handlers = {
	...appHandlers,
	...chatHandlers,
	...scheduledHandlers,
	...workspaceHandlers,
	...remoteControlHandlers,
	...probe,
};
/** The allow-list, and this file's probes. */
const ALLOWED_HERE = new Set([...ALLOWED_REMOTELY, ...Object.keys(probe)]);
const dispatchRemote = (
	all: Handlers,
	input: unknown,
	context: HostContext,
	report?: (action: string) => void,
) => dispatchRemoteWith(all, input, context, report, ALLOWED_HERE);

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
		).toEqual({ ok: false, error: `That ${ON_COMPUTER}` });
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
			disconnectAll: async () => undefined,
			denyPairing: () => undefined,
			accountChanged: async () => undefined,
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

describe("what a browser tab may ask for", () => {
	it("is an allow-list of real requests, kept apart from the refused ones", () => {
		const real = new Set(Object.keys(allHandlers()));
		for (const kind of ALLOWED_REMOTELY) {
			expect(real.has(kind), kind).toBe(true);
			expect(REFUSED_REMOTELY.has(kind), kind).toBe(false);
		}
		// Anything new is refused until someone decides it is safe.
		const context = contextFor();
		return dispatchRemoteWith(
			{
				...handlers,
				"chat.brandNew": handler(
					() => ({}),
					() => "ran",
				),
			},
			{ kind: "chat.brandNew" },
			context,
		).then((answer) =>
			expect(answer).toEqual({ ok: false, error: `That ${ON_COMPUTER}` }),
		);
	});

	it("changes Slack settings, kept by the team server, as the app does", () => {
		for (const kind of [
			"library.slack.state",
			"library.slack.setPrefs",
			"library.slack.link",
			"library.slack.confirm",
			"library.slack.unlink",
		])
			expect(ALLOWED_REMOTELY.has(kind), kind).toBe(true);
	});

	it("never makes a chat unrestricted, approves for longer than once, or sets up a trusted task", async () => {
		const context = contextFor();
		const refused = async (input: Record<string, unknown>) => {
			const answer = await dispatchRemote(handlers, input, context);
			expect(answer.ok, JSON.stringify(input)).toBe(false);
			expect(!answer.ok && answer.error, JSON.stringify(input)).toContain(
				ON_COMPUTER,
			);
		};
		const chat = { folder: "/home/me", sessionId: "s1" };
		await refused({
			kind: "chat.permission",
			...chat,
			permissionMode: "unrestricted",
		});
		await refused({
			kind: "chat.send",
			...chat,
			prompt: "go",
			permissionMode: "unrestricted",
		});
		await refused({
			kind: "chat.resume",
			...chat,
			intent: "retry",
			permissionMode: "unrestricted",
		});
		await refused({
			kind: "orchestrations.start",
			folder: "/home/me",
			objective: "x",
			permissionMode: "unrestricted",
		});
		const decision = {
			kind: "chat.decide",
			...chat,
			runId: "r1",
			requestId: "q1",
			decision: "approve",
		};
		await refused({ ...decision, choice: "always" });
		await refused({ ...decision, grantMinutes: 30 });
		await refused({
			...decision,
			grant: { commandPattern: "rm *", effects: ["execute"] },
		});
		await refused({
			kind: "scheduled.save",
			form: { name: "x", permissions: "trusted" },
		});
		await refused({
			kind: "scheduled.save",
			form: { name: "x", postMessages: true },
		});
		// Cloud tasks hold secrets, post through connections and take
		// webhooks: none of it from a browser.
		await refused({ kind: "scheduled.save", form: { place: "cloud" } });
		await refused({ kind: "scheduled.save", form: { webhook: true } });
		await refused({
			kind: "scheduled.save",
			form: { access: { secrets: { TOKEN: "x" } } },
		});
		await refused({
			kind: "scheduled.save",
			form: { access: { connections: [{ id: "c1", post: true }] } },
		});
		await refused({
			kind: "scheduled.save",
			form: { access: { connectionsConsent: true } },
		});
		await refused({ kind: "scheduled.save", form: {}, allowChanges: true });
		await refused({ kind: "scheduled.save", form: {}, allowPosting: true });
		await refused({ kind: "scheduled.cloudAct", id: "t1", action: "always" });
		await refused({ kind: "scheduled.newWebhook", id: "t1" });
		await refused({ kind: "scheduled.setEnabled", id: "t1", enabled: true });
		// A one-time decision and a reviewed permission are the browser's to
		// make (they fail here only for want of a daemon).
		for (const input of [
			decision,
			{ kind: "chat.permission", ...chat, permissionMode: "review" },
		]) {
			const answer = await dispatchRemote(handlers, input, context);
			expect(!answer.ok && answer.error).not.toContain(ON_COMPUTER);
		}
	});

	it("reports approvals, permission changes and scheduled tasks for the audit log", async () => {
		expect(auditAction("chat.decide", { decision: "approve" })).toBe(
			"approved a tool call",
		);
		expect(auditAction("chat.decide", { decision: "deny" })).toBe(
			"denied a tool call",
		);
		expect(auditAction("orchestrations.decide", { approved: false })).toBe(
			"denied a tool call",
		);
		expect(auditAction("chat.permission", {})).toBe(
			"changed a chat's permissions",
		);
		expect(auditAction("scheduled.save", {})).toBe("saved a scheduled task");
		expect(auditAction("scheduled.runNow", {})).toBe("ran a scheduled task");
		expect(auditAction("scheduled.cloudAct", { action: "approve" })).toBe(
			"approved a tool call",
		);
		expect(auditAction("scheduled.cloudAct", { action: "deny" })).toBe(
			"denied a tool call",
		);
		expect(auditAction("chat.list", {})).toBeUndefined();
		const reported: string[] = [];
		await dispatchRemote(
			handlers,
			{ kind: "account.signOut" },
			contextFor(),
			(action) => reported.push(action),
		);
		expect(reported).toEqual(["refused a request"]);
	});

	it("never opens a dialog on the computer", async () => {
		const context = contextFor();
		expect(
			await dispatchRemoteWith(
				handlers,
				{ kind: "workspace.addFolder" },
				context,
			),
		).toEqual({ ok: false, error: `That ${ON_COMPUTER}` });
		// Even if it were allowed, it refuses before any dialog.
		expect(
			await dispatchRemote(handlers, { kind: "probe.addFolder" }, context),
		).toEqual({
			ok: false,
			error: `Adding a project folder ${ON_COMPUTER}`,
		});
		// The cloud task's files questions, asked during a browser's request.
		expect(
			await dispatchRemote(handlers, { kind: "probe.filesDialog" }, context),
		).toEqual({
			ok: false,
			error: `Choosing files for a cloud task ${ON_COMPUTER}`,
		});
	});

	it("never drives the app's own browser window", async () => {
		const context = contextFor();
		for (const kind of [
			"browser.state",
			"browser.open",
			"browser.go",
			"browser.back",
			"browser.forward",
			"browser.reload",
			"browser.stop",
			"browser.select",
			"browser.close",
			"browser.external",
			"browser.place",
		]) {
			expect(REFUSED_REMOTELY.has(kind), kind).toBe(true);
			expect(
				await dispatchRemote(
					handlers,
					{ kind, url: "https://example.test" },
					context,
				),
			).toEqual({ ok: false, error: `That ${ON_COMPUTER}` });
		}
	});

	it("does not take work a request left running for the browser's", async () => {
		const context = contextFor();
		await dispatchRemote(handlers, { kind: "probe.later" }, context);
		expect(await later).toBe(false);
		await dispatchRemote(
			handlers,
			{ kind: "probe.later", detach: true },
			context,
		);
		expect(await later).toBe(false);
	});
});

/** A line that records what the service does with it. */
function fakeLine() {
	const made: Array<ConstructorParameters<typeof RelayClient>[0]> = [];
	const log = {
		started: 0,
		stopped: 0,
		disconnected: [] as string[],
		audited: [] as Array<[string, string]>,
		all: 0,
		tabs: [] as Array<ReturnType<typeof browserFrom>>,
		events: [] as Array<{
			message: Record<string, unknown>;
			sessions: string[];
		}>,
	};
	const makeLine = (options: ConstructorParameters<typeof RelayClient>[0]) => {
		made.push(options);
		return {
			start: () => {
				log.started++;
			},
			stop: () => {
				log.stopped++;
			},
			current: () => ({ connected: true, browsers: 1 }),
			connected: () => log.tabs,
			event: (message: Record<string, unknown>, sessions: string[]) =>
				log.events.push({ message, sessions }),
			disconnectAll: () => {
				log.all++;
			},
			disconnect: (session: string) => log.disconnected.push(session),
			audit: (session: string, action: string) =>
				log.audited.push([session, action]),
		} as unknown as RelayClient;
	};
	return { made, log, makeLine };
}

function service(
	user: { now: string | undefined },
	clock = { at: 1_000_000 },
	retired = false,
) {
	const context = contextFor();
	const line = fakeLine();
	const shown: string[] = [];
	const remote = remoteControlService({
		context,
		handlers,
		log: (message) => shown.push(message),
		name: "Studio Mac",
		retired,
		makeLine: line.makeLine,
		now: () => clock.at,
		user: async () => user.now,
		account: async () => ({
			serverUrl: () => "https://hq.example.test",
			relayServer: async () => ({
				serverUrl: "https://hq.example.test",
				token: "t",
			}),
		}),
	});
	context.remoteControl = remote;
	const codeShown = () => /(\d{6})$/.exec(shown.at(-1) ?? "")?.[1] ?? "";
	return { context, remote, line, shown, codeShown, clock };
}

/** A browser's id as the page makes one: a UUID. */
const idOf = (n: number) =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function browserFrom(session: string, id = idOf(1), address = "203.0.113.9") {
	return {
		session,
		browser: { id, agent: "TestBrowser/1.0", address },
	};
}

describe("using this computer from the browser", () => {
	it("is each person's own: someone else signing in, or signing out, stops it", async () => {
		const user = { now: "tenant/alice" as string | undefined };
		const { remote, line, context } = service(user);
		expect((await remote.set(true)).enabled).toBe(true);
		expect(line.log.started).toBe(1);
		// Bob signs in on this computer: Alice's line ends, and Bob has not
		// turned it on.
		user.now = "tenant/bob";
		await remote.accountChanged();
		expect(line.log.stopped).toBe(1);
		expect((await remote.state()).enabled).toBe(false);
		expect(line.log.started).toBe(1);
		// Signed out: nothing runs.
		user.now = undefined;
		await remote.accountChanged();
		expect(line.log.started).toBe(1);
		// Alice again: her own setting.
		user.now = "tenant/alice";
		await remote.accountChanged();
		expect(line.log.started).toBe(2);
		expect(
			Object.keys(context.settings.get<object>(REMOTE_USERS) ?? {}),
		).toEqual(["tenant/alice"]);
	});

	it("opens nothing once retired, even for someone who had turned it on", async () => {
		const user = { now: "tenant/alice" as string | undefined };
		const { remote, line, context } = service(user, undefined, true);
		await context.settings.set(REMOTE_USERS, {
			"tenant/alice": { enabled: true, browsers: {} },
		});
		await remote.accountChanged();
		expect((await remote.state()).enabled).toBe(false);
		await expect(remote.set(true)).rejects.toThrow(/cloud workspace/);
		expect(line.log.started).toBe(0);
	});

	it("lets a browser in only after it types the code shown on the computer", async () => {
		const { remote, line, codeShown } = service({ now: "tenant/alice" });
		await remote.set(true);
		const tab = browserFrom("s1");
		expect(await remote.answer({ kind: "app.info" }, tab)).toEqual({
			ok: false,
			error: "Pair this browser first: type the code shown on Studio Mac",
		});
		expect(await remote.answer({ kind: "remote.pairing" }, tab)).toMatchObject({
			ok: true,
			result: { paired: false, computer: "Studio Mac" },
		});
		const code = codeShown();
		expect(code).toMatch(/^\d{6}$/);
		// The computer's own window shows it too.
		expect((await remote.state()).pairing).toEqual([
			expect.objectContaining({ session: "s1", code }),
		]);
		const wrong = code === "000000" ? "111111" : "000000";
		expect(
			await remote.answer({ kind: "remote.pair", code: wrong }, tab),
		).toMatchObject({ ok: false });
		expect(
			await remote.answer({ kind: "remote.pair", code }, tab),
		).toMatchObject({ ok: true, result: { paired: true } });
		expect(line.log.audited).toContainEqual(["s1", "paired"]);
		expect(await remote.answer({ kind: "app.info" }, tab)).toMatchObject({
			ok: true,
			result: { remote: true },
		});
		// The same browser in a new tab is known.
		expect(
			await remote.answer({ kind: "app.info" }, browserFrom("s2")),
		).toMatchObject({ ok: true });
		// Another browser is not.
		expect(
			await remote.answer({ kind: "app.info" }, browserFrom("s3", idOf(2))),
		).toMatchObject({ ok: false });
	});

	it("sends a browser away after too many wrong codes, or when refused on the computer", async () => {
		const { remote, line, codeShown } = service({ now: "tenant/alice" });
		await remote.set(true);
		const tab = browserFrom("s1");
		await remote.answer({ kind: "remote.pairing" }, tab);
		const wrong = codeShown() === "000000" ? "111111" : "000000";
		for (let i = 0; i < 5; i++)
			await remote.answer({ kind: "remote.pair", code: wrong }, tab);
		expect(line.log.disconnected).toEqual(["s1"]);
		expect(line.log.audited).toContainEqual(["s1", "pairing refused"]);
		// The same browser, in a new tab, waits before it may try again.
		expect(
			await remote.answer({ kind: "remote.pairing" }, browserFrom("s1b")),
		).toMatchObject({ ok: false, error: expect.stringMatching(/refused/) });
		const other = browserFrom("s2", idOf(2), "198.51.100.7");
		await remote.answer({ kind: "remote.pairing" }, other);
		remote.denyPairing("s2");
		expect(line.log.disconnected).toEqual(["s1", "s2"]);
		expect((await remote.state()).pairing).toBeUndefined();
	});

	it("makes a disconnected browser pair again, and forgets browsers when turned off", async () => {
		const { remote, line, codeShown, clock } = service({
			now: "tenant/alice",
		});
		await remote.set(true);
		const pairUp = async (session: string) => {
			await remote.answer({ kind: "remote.pairing" }, browserFrom(session));
			await remote.answer(
				{ kind: "remote.pair", code: codeShown() },
				browserFrom(session),
			);
		};
		await pairUp("s1");
		expect(
			await remote.answer({ kind: "app.info" }, browserFrom("s1")),
		).toMatchObject({ ok: true });
		line.log.tabs = [browserFrom("s1")];
		await remote.disconnectAll();
		expect(line.log.all).toBe(1);
		expect(
			await remote.answer({ kind: "app.info" }, browserFrom("s2")),
		).toMatchObject({ ok: false });
		// Sent away, it may not even ask for a code for a while.
		expect(
			await remote.answer({ kind: "remote.pairing" }, browserFrom("s2")),
		).toMatchObject({ ok: false, error: expect.stringMatching(/refused/) });
		clock.at += COOLDOWN_MS + 1;
		await pairUp("s2");
		expect(
			await remote.answer({ kind: "app.info" }, browserFrom("s2")),
		).toMatchObject({ ok: true });
		await remote.set(false);
		await remote.set(true);
		expect(
			await remote.answer({ kind: "app.info" }, browserFrom("s3")),
		).toMatchObject({ ok: false });
	});

	it("locks pairing on the computer after too many wrong codes from any browser, for longer each time", async () => {
		const { remote, codeShown, clock, shown } = service({
			now: "tenant/alice",
		});
		await remote.set(true);
		let n = 0;
		/** A browser nobody has seen: its own id and address. */
		const stranger = () => {
			n++;
			return browserFrom(`x${n}`, idOf(100 + n), `192.0.2.${n}`);
		};
		const guess = async (tab: ReturnType<typeof browserFrom>) => {
			const wrong = codeShown() === "000000" ? "111111" : "000000";
			return remote.answer({ kind: "remote.pair", code: wrong }, tab);
		};
		const lockOut = async () => {
			// Ten wrong codes spread over browsers of five tries each.
			for (let b = 0; b < 2; b++) {
				const tab = stranger();
				await remote.answer({ kind: "remote.pairing" }, tab);
				for (let i = 0; i < PAIRING_TRIES; i++) await guess(tab);
			}
		};
		await lockOut();
		expect(shown.at(-1)).toMatch(/Too many wrong pairing codes/);
		const late = stranger();
		expect(await remote.answer({ kind: "remote.pairing" }, late)).toMatchObject(
			{ ok: false, error: expect.stringMatching(/Too many wrong codes/) },
		);
		clock.at += LOCKOUT_MS + 1;
		expect(await remote.answer({ kind: "remote.pairing" }, late)).toMatchObject(
			{ ok: true },
		);
		remote.denyPairing(late.session);
		// The next lockout lasts twice as long.
		await lockOut();
		clock.at += LOCKOUT_MS + 1;
		expect(
			await remote.answer({ kind: "remote.pairing" }, stranger()),
		).toMatchObject({ ok: false });
		clock.at += LOCKOUT_MS;
		const tab = stranger();
		expect(await remote.answer({ kind: "remote.pairing" }, tab)).toMatchObject({
			ok: true,
		});
		// A right code clears the count.
		expect(
			await remote.answer({ kind: "remote.pair", code: codeShown() }, tab),
		).toMatchObject({ ok: true });
	});

	it("keeps only a few browsers waiting for a code at once", async () => {
		const { remote } = service({ now: "tenant/alice" });
		await remote.set(true);
		for (let i = 0; i < MAX_WAITING; i++)
			expect(
				await remote.answer(
					{ kind: "remote.pairing" },
					browserFrom(`w${i}`, idOf(200 + i), `192.0.2.${i}`),
				),
			).toMatchObject({ ok: true });
		expect(
			await remote.answer(
				{ kind: "remote.pairing" },
				browserFrom("w9", idOf(209), "192.0.2.99"),
			),
		).toMatchObject({ ok: false, error: expect.stringMatching(/waiting/) });
	});

	it("sends events only to paired tabs, and never a pairing code", async () => {
		const { remote, line, codeShown } = service({ now: "tenant/alice" });
		await remote.set(true);
		const paired = browserFrom("p1");
		await remote.answer({ kind: "remote.pairing" }, paired);
		await remote.answer({ kind: "remote.pair", code: codeShown() }, paired);
		const stranger = browserFrom("u1", idOf(301), "192.0.2.1");
		await remote.answer({ kind: "remote.pairing" }, stranger);
		const code = codeShown();
		line.log.tabs = [paired, stranger];
		remote.event({ topic: "run", id: "r1" });
		remote.event({ topic: "remote", state: await remote.state() });
		expect(line.log.events.map((event) => event.sessions)).toEqual([
			["p1"],
			["p1"],
		]);
		expect(JSON.stringify(line.log.events)).not.toContain(code);
		// Its window shows the code; a paired tab's answer does not.
		expect((await remote.state()).pairing).toHaveLength(1);
		const answer = await remote.answer(
			{ kind: "account.remote.state" },
			paired,
		);
		expect(answer).toMatchObject({ ok: true });
		expect(JSON.stringify(answer)).not.toContain(code);
		expect(forBrowser({ topic: "other", pairing: 1 })).toEqual({
			topic: "other",
			pairing: 1,
		});
		// Nobody paired: nothing is sent.
		line.log.events = [];
		line.log.tabs = [stranger];
		remote.event({ topic: "run" });
		expect(line.log.events).toEqual([]);
	});

	it("never counts an id named like a property as paired", async () => {
		const { remote, line, codeShown } = service({ now: "tenant/alice" });
		await remote.set(true);
		// Someone has paired, so the person's list of browsers is not empty.
		const real = browserFrom("p1");
		await remote.answer({ kind: "remote.pairing" }, real);
		await remote.answer({ kind: "remote.pair", code: codeShown() }, real);
		const names = [
			"constructor",
			"__proto__",
			"hasOwnProperty",
			"toString",
			"valueOf",
			"isPrototypeOf",
		];
		line.log.tabs = names.map((name, i) => browserFrom(`n${i}`, name));
		for (const tab of line.log.tabs) {
			expect(await remote.answer({ kind: "app.info" }, tab)).toMatchObject({
				ok: false,
				error: expect.stringMatching(/Pair this browser first/),
			});
			// Nor may it pair: its id can't be remembered.
			await remote.answer({ kind: "remote.pairing" }, tab);
			expect(
				await remote.answer({ kind: "remote.pair", code: codeShown() }, tab),
			).toMatchObject({ ok: false });
		}
		line.log.events = [];
		remote.event({ topic: "run", id: "r1" });
		expect(line.log.events).toEqual([]);
	});

	it("cools down a refused browser by its id, not everyone at its address", async () => {
		const { remote } = service({ now: "tenant/alice" });
		await remote.set(true);
		const refused = browserFrom("a1", idOf(401), "10.0.0.1");
		await remote.answer({ kind: "remote.pairing" }, refused);
		remote.denyPairing("a1");
		expect(
			await remote.answer(
				{ kind: "remote.pairing" },
				browserFrom("a2", idOf(401), "10.0.0.1"),
			),
		).toMatchObject({ ok: false });
		// The owner's own browser behind the same proxy is not held up.
		expect(
			await remote.answer(
				{ kind: "remote.pairing" },
				browserFrom("b1", idOf(402), "10.0.0.1"),
			),
		).toMatchObject({ ok: true });
	});

	it("reports what a paired browser does for the audit log", async () => {
		const { remote, line, codeShown } = service({ now: "tenant/alice" });
		await remote.set(true);
		await remote.answer({ kind: "remote.pairing" }, browserFrom("s1"));
		await remote.answer(
			{ kind: "remote.pair", code: codeShown() },
			browserFrom("s1"),
		);
		await remote.answer(
			{ kind: "chat.permission", permissionMode: "unrestricted" },
			browserFrom("s1"),
		);
		expect(line.log.audited).toContainEqual(["s1", "refused a request"]);
	});
});
