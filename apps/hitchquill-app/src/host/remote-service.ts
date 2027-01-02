/**
 * Using this computer from the browser (docs/web-app.md): the setting, the
 * computer's id and name, the line (relay-client.ts) while it is on, and
 * which browsers may use it. The app (main.ts) and the headless host
 * (headless.ts) both use it.
 *
 * - The setting is the signed-in person's own (REMOTE_USERS, by server user
 *   id): someone else signing in on this computer never inherits it, and the
 *   line stops on sign-out or a change of person (`accountChanged`).
 * - A browser is let in only once it has paired: the computer shows a code
 *   (in the app's window, or the headless host's log) and the person types it
 *   in the browser. A stolen browser session elsewhere cannot see the code.
 *   Paired browsers are remembered per person until "Disconnect" or turning
 *   it off, which forget them all.
 */
import {
	randomBytes,
	randomInt,
	randomUUID,
	timingSafeEqual,
} from "node:crypto";
import { hostname } from "node:os";
import { accountService } from "./account.js";
import { RequestError } from "./check.js";
import { type BrowserSession, RelayClient } from "./relay-client.js";
import { dispatchRemote, isRemote, type RemoteAnswer } from "./remote.js";

/** Requests that only read or keep a view fresh. A tab that makes nothing
 * else is not using the workspace (the desktop app keeps one open all
 * day), so they do not count towards `lastActiveAt`. */
export const PASSIVE_REQUESTS: ReadonlySet<string> = new Set([
	"workspace.list",
	"app.info",
	"app.folders",
	"account.status",
	"account.remote.state",
	"account.workingRuns",
	"headquarters.attention",
	"orchestrations.list",
	"review.workers",
	"chat.follow",
	"remote.pairing",
	"remote.pair",
	"peers.ping",
]);

import type { Handlers, HostContext, RemoteControlState } from "./types.js";

/** Settings key: each person's opt-in and paired browsers. */
export const REMOTE_USERS = "remoteControlUsers";
/** How long a pairing code lasts, and how many tries a browser gets. */
export const PAIRING_MS = 5 * 60_000;
export const PAIRING_TRIES = 5;
/** Browsers one person may keep paired. */
const MAX_PAIRED = 20;
/** Wrong codes, across every browser, before this computer stops taking
 * codes for a while: LOCKOUT_MS, doubling each time up to LOCKOUT_MAX_MS. */
export const LOCKOUT_AFTER = 10;
export const LOCKOUT_MS = 60_000;
export const LOCKOUT_MAX_MS = 60 * 60_000;
/** Browsers waiting for a code at once. */
export const MAX_WAITING = 3;
/** How long a refused or disconnected browser (and its address) waits
 * before it may ask for a new code. */
export const COOLDOWN_MS = 5 * 60_000;

export type PairedBrowser = {
	agent: string;
	address: string;
	pairedAt: string;
};
type UserSetting = {
	enabled: boolean;
	browsers: Record<string, PairedBrowser>;
};

/** This computer's name, as its owner sees it in the browser's picker. */
export function computerName(raw = hostname()): string {
	const name = raw
		.replace(/\.local$/i, "")
		.replace(/\p{Cc}/gu, "")
		.trim()
		.slice(0, 80);
	return name || "This computer";
}

type Pairing = {
	from: BrowserSession;
	code: string;
	tries: number;
	until: number;
};

/** An event as a browser tab may see it: the "remote" state without the
 * codes waiting on the computer. */
export function forBrowser(
	message: Record<string, unknown>,
): Record<string, unknown> {
	if (message.topic !== "remote") return message;
	const state = message.state;
	if (!state || typeof state !== "object") return message;
	const { pairing: _codes, ...rest } = state as Record<string, unknown>;
	return { ...message, state: rest };
}

/** The shape of a browser's id (web-relay.ts BROWSER_ID). Only such ids
 * are ever looked up, and only as own keys: a name like "constructor" or
 * "__proto__" never counts as a paired browser. */
const BROWSER_ID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const own = (record: object, key: string) => Object.hasOwn(record, key);

const sameCode = (a: string, b: string) =>
	a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** This computer's id for the server, and the secret that proves it is
 * this computer (the server keeps only a hash): kept in the host's settings,
 * made on first use. The relay's line and the server's chat copies
 * (chat-copies.ts) use the same one. `fixed` is a workspace's server-chosen id. */
export async function ownComputerIdentity(
	context: HostContext,
	fresh = false,
	fixed?: string,
): Promise<{ computerId: string; secret: string }> {
	let id = fixed ?? context.settings.get<string>("computerId");
	let secret = context.settings.get<string>("computerSecret");
	if (fixed && !fresh) {
		if (!secret || !/^[A-Za-z0-9_-]{43}$/.test(secret)) {
			secret = randomBytes(32).toString("base64url");
			await context.settings.set("computerSecret", secret);
		}
		return { computerId: fixed, secret };
	}
	if (fresh || !id || !/^[0-9a-f-]{36}$/.test(id)) {
		id = randomUUID();
		secret = undefined;
		await context.settings.set("computerId", id);
	}
	if (!secret || !/^[A-Za-z0-9_-]{43}$/.test(secret)) {
		secret = randomBytes(32).toString("base64url");
		await context.settings.set("computerSecret", secret);
	}
	return { computerId: id, secret };
}

export function remoteControlService(options: {
	context: HostContext;
	handlers: Handlers;
	log: (message: string) => void;
	/** The computer's name (default: its host name). */
	name?: string;
	/** A cloud workspace (docs/design/cloud-workspace.md): the server made
	 * it for its one owner and lets only their tabs reach it, so there is no
	 * pairing code, and the tab is the host's keyboard (remote.ts "cloud"). */
	cloud?: boolean;
	/** This host no longer offers its computer to browsers (the app, since
	 * chats moved to the cloud): a setting left on from before opens nothing. */
	retired?: boolean;
	/** The id the line claims, when the server chose it (a workspace's). */
	computerId?: string;
	/** Test seams. */
	makeLine?: (
		options: ConstructorParameters<typeof RelayClient>[0],
	) => RelayClient;
	now?: () => number;
	/** The person signed in now ("<tenant>/<user>"), when known. */
	user?: () => Promise<string | undefined>;
	/** The team server and the sign-in the line uses. */
	account?: () => Promise<{
		serverUrl(): string | undefined;
		relayServer(): Promise<
			{ serverUrl: string; token: string } | { problem: string }
		>;
	}>;
}): NonNullable<HostContext["remoteControl"]> & {
	/** Starts the line if the person signed in turned it on (at launch). */
	resume(): Promise<void>;
	/** Sends an event to the browser tabs, if any. */
	event(message: Record<string, unknown>): void;
	/** Answers one browser request (the line's `answer`; tests call it). */
	answer(request: unknown, from: BrowserSession): Promise<RemoteAnswer>;
	/** When a tab last asked for something that is not a passive read. */
	lastActiveAt(): number | undefined;
} {
	const { context, handlers } = options;
	const now = options.now ?? Date.now;
	let line: RelayClient | undefined;
	/** Whose line it is. */
	let lineUser: string | undefined;
	const pairings = new Map<string, Pairing>();
	/** Wrong codes since the last lockout or pairing, and the lockout. */
	let wrong = 0;
	let lockouts = 0;
	let lockedUntil = 0;
	/** Browser ids and addresses refused or sent away, until when. */
	const cooling = new Map<string, number>();
	const name = options.name ?? computerName();
	const account = options.account ?? (() => accountService(context));
	const cloud = options.cloud === true;
	let activeAt: number | undefined;

	async function currentUser(): Promise<string | undefined> {
		if (options.user) return options.user();
		const service = await accountService(context);
		if (!(await service.signedIn())) return undefined;
		return (
			service.identity().userId ?? (await service.refreshIdentity()).userId
		);
	}

	const users = () =>
		context.settings.get<Record<string, UserSetting>>(REMOTE_USERS) ?? {};
	const settingOf = (user: string | undefined): UserSetting =>
		(!options.retired && user && own(users(), user)
			? users()[user]
			: undefined) ?? {
			enabled: false,
			browsers: {},
		};
	async function saveSetting(user: string, setting: UserSetting) {
		await context.settings.set(REMOTE_USERS, { ...users(), [user]: setting });
	}

	/** This computer's id for the server, and the secret that proves it is
	 * this computer (the server keeps only a hash). */
	async function computerIdentity(
		fresh = false,
	): Promise<{ computerId: string; secret: string }> {
		return ownComputerIdentity(context, fresh, options.computerId);
	}

	async function read(): Promise<RemoteControlState> {
		const serverUrl = (await account()).serverUrl();
		const state = line?.current();
		const user = await currentUser().catch(() => undefined);
		const at = now();
		// Codes show only on the computer, never in a browser tab's answer.
		const waiting = isRemote()
			? []
			: [...pairings.values()].filter((p) => p.until > at);
		return {
			enabled: settingOf(user).enabled,
			available: Boolean(serverUrl),
			connected: state?.connected ?? false,
			// Only tabs that paired use this computer; a tab still on the code
			// screen, or one left open signed out, is not counted.
			browsers: state?.connected
				? (line?.connected() ?? []).filter((from) => paired(from)).length
				: 0,
			...(state?.problem ? { problem: state.problem } : {}),
			...(serverUrl ? { url: `${serverUrl.replace(/\/+$/, "")}/app/` } : {}),
			...(waiting.length
				? {
						pairing: waiting.map((pairing) => ({
							session: pairing.from.session,
							code: pairing.code,
							agent: pairing.from.browser.agent,
							address: pairing.from.browser.address,
						})),
					}
				: {}),
		};
	}

	function changed(): void {
		void read().then((state) => context.send("remote", { state }));
	}

	const paired = (from: BrowserSession) =>
		cloud ||
		(BROWSER_ID.test(from.browser.id) &&
			own(settingOf(lineUser).browsers, from.browser.id));

	const minutes = (ms: number) => Math.max(1, Math.ceil(ms / 60_000));
	// By browser id: behind a proxy many people can share an address, and
	// the computer-wide lockout (wrongCode) already bounds guessing.
	const keysOf = (from: BrowserSession) =>
		BROWSER_ID.test(from.browser.id) ? [`browser:${from.browser.id}`] : [];

	/** A browser refused or sent away may not ask again for a while. */
	function coolDown(from: BrowserSession | undefined): void {
		if (!from) return;
		for (const key of keysOf(from)) cooling.set(key, now() + COOLDOWN_MS);
	}

	/** Why this browser may not have a code now, if so. */
	function notNow(from: BrowserSession): string | undefined {
		if (!BROWSER_ID.test(from.browser.id))
			return "This browser can't be paired; reload the page.";
		const at = now();
		if (lockedUntil > at)
			return `Too many wrong codes were typed for ${name}. Try again in ${minutes(lockedUntil - at)} min.`;
		for (const key of keysOf(from)) {
			const until = cooling.get(key) ?? 0;
			if (until > at)
				return `This browser was refused on ${name}. Try again in ${minutes(until - at)} min.`;
			if (until) cooling.delete(key);
		}
		for (const [session, pairing] of pairings)
			if (pairing.until <= at) pairings.delete(session);
		if (!pairings.has(from.session) && pairings.size >= MAX_WAITING)
			return `Other browsers are waiting to pair with ${name}. Try again in a few minutes.`;
		return undefined;
	}

	/** A wrong code anywhere counts toward this computer's lockout. */
	function wrongCode(): void {
		wrong++;
		if (wrong < LOCKOUT_AFTER) return;
		wrong = 0;
		lockedUntil = now() + Math.min(LOCKOUT_MS * 2 ** lockouts, LOCKOUT_MAX_MS);
		lockouts++;
		// Every code waiting is void: the guessing starts over after.
		for (const pairing of pairings.values()) {
			line?.audit(pairing.from.session, "pairing refused");
			line?.disconnect(pairing.from.session);
		}
		pairings.clear();
		options.log(
			`Too many wrong pairing codes: no browser can pair with this computer for ${minutes(lockedUntil - now())} min`,
		);
		changed();
	}

	/** A browser that has not paired: a code for it, shown on the computer. */
	function askToPair(from: BrowserSession): void {
		const existing = pairings.get(from.session);
		if (existing && existing.until > now()) return;
		const problem = notNow(from);
		if (problem) throw new RequestError(problem);
		const pairing: Pairing = {
			from,
			code: String(randomInt(0, 1_000_000)).padStart(6, "0"),
			tries: 0,
			until: now() + PAIRING_MS,
		};
		pairings.set(from.session, pairing);
		options.log(
			`A browser asks to use this computer (${from.browser.agent || "unknown browser"}, ${from.browser.address || "unknown address"}). To allow it, type this code there: ${pairing.code}`,
		);
		changed();
	}

	async function pair(from: BrowserSession, code: unknown) {
		if (lockedUntil > now())
			throw new RequestError(
				`Too many wrong codes were typed for ${name}. Try again in ${minutes(lockedUntil - now())} min.`,
			);
		const pairing = pairings.get(from.session);
		if (!pairing || pairing.until <= now())
			throw new RequestError(
				"That code has expired. Reload the page for a new one.",
			);
		if (typeof code !== "string" || !/^\d{6}$/.test(code))
			throw new RequestError("Type the six digits shown on the computer.");
		if (!sameCode(code, pairing.code)) {
			pairing.tries++;
			if (pairing.tries >= PAIRING_TRIES) {
				pairings.delete(from.session);
				coolDown(from);
				line?.audit(from.session, "pairing refused");
				line?.disconnect(from.session);
				changed();
				wrongCode();
				throw new RequestError("Too many wrong codes.");
			}
			wrongCode();
			throw new RequestError("That is not the code shown on the computer.");
		}
		pairings.delete(from.session);
		wrong = 0;
		lockouts = 0;
		if (!lineUser || !BROWSER_ID.test(from.browser.id))
			throw new RequestError("This browser can't be paired; reload the page.");
		const setting = settingOf(lineUser);
		const browsers = Object.entries({
			...setting.browsers,
			[from.browser.id]: {
				agent: from.browser.agent,
				address: from.browser.address,
				pairedAt: new Date(now()).toISOString(),
			},
		})
			.sort(([, a], [, b]) => b.pairedAt.localeCompare(a.pairedAt))
			.slice(0, MAX_PAIRED);
		await saveSetting(lineUser, {
			...setting,
			browsers: Object.fromEntries(browsers),
		});
		line?.audit(from.session, "paired");
		changed();
		return { paired: true, computer: name };
	}

	async function answer(
		request: unknown,
		from: BrowserSession,
	): Promise<RemoteAnswer> {
		const kind =
			request && typeof request === "object" && !Array.isArray(request)
				? (request as { kind?: unknown }).kind
				: undefined;
		if (typeof kind === "string" && !PASSIVE_REQUESTS.has(kind))
			activeAt = now();
		try {
			// A workspace's tabs are its owner's, let in by the server.
			if (cloud && (kind === "remote.pairing" || kind === "remote.pair"))
				return { ok: true, result: { paired: true, computer: name } };
			// Pairing first: these two are all an unpaired browser may ask.
			if (kind === "remote.pairing") {
				if (paired(from)) return { ok: true, result: { paired: true } };
				askToPair(from);
				return {
					ok: true,
					result: { paired: false, computer: name, minutes: 5 },
				};
			}
			if (kind === "remote.pair")
				return {
					ok: true,
					result: await pair(from, (request as { code?: unknown }).code),
				};
			if (!paired(from))
				return {
					ok: false,
					error: `Pair this browser first: type the code shown on ${name}`,
				};
		} catch (error) {
			return {
				ok: false,
				error: error instanceof Error ? error.message : String(error),
			};
		}
		return dispatchRemote(
			handlers,
			request,
			context,
			(action) => line?.audit(from.session, action),
			undefined,
			cloud ? "cloud" : "computer",
		);
	}

	function stop(): void {
		line?.stop();
		line = undefined;
		lineUser = undefined;
		pairings.clear();
	}

	async function start(user: string): Promise<void> {
		if (line && lineUser === user) return;
		stop();
		const server = await account();
		lineUser = user;
		const made: ConstructorParameters<typeof RelayClient>[0] = {
			server: () => server.relayServer(),
			...(await computerIdentity()),
			idTaken: () => computerIdentity(true),
			name,
			answer,
			changed,
			closed: (session) => {
				if (pairings.delete(session)) changed();
			},
			log: (message: string) => options.log(message),
		};
		line = options.makeLine ? options.makeLine(made) : new RelayClient(made);
		line.start();
	}

	/** The line runs for the person signed in now, if they turned it on. */
	async function sync(): Promise<void> {
		const user = await currentUser().catch(() => undefined);
		if (user && settingOf(user).enabled) await start(user);
		else stop();
		changed();
	}

	return {
		state: read,
		answer,
		async set(on) {
			if (on && options.retired)
				throw new RequestError(
					"This computer can't be used from the browser any more; chats there run in your cloud workspace",
				);
			const user = await currentUser();
			if (!user)
				throw new RequestError(
					"Sign in to HitchQuill to use this computer from the browser",
				);
			const setting = settingOf(user);
			// The person at the computer starts afresh.
			cooling.clear();
			wrong = 0;
			lockouts = 0;
			lockedUntil = 0;
			// Turning it off forgets the browsers too: a new code next time.
			await saveSetting(user, {
				enabled: on,
				browsers: on ? setting.browsers : {},
			});
			await sync();
			return read();
		},
		async disconnectAll() {
			// A browser sent away must pair again to come back.
			if (lineUser)
				await saveSetting(lineUser, { ...settingOf(lineUser), browsers: {} });
			for (const from of line?.connected() ?? []) coolDown(from);
			for (const pairing of pairings.values()) coolDown(pairing.from);
			pairings.clear();
			line?.disconnectAll();
			changed();
		},
		denyPairing(session) {
			const pairing = pairings.get(session);
			if (!pairing || !pairings.delete(session)) return;
			coolDown(pairing.from);
			line?.audit(session, "pairing refused");
			line?.disconnect(session);
			changed();
		},
		accountChanged: sync,
		resume: sync,
		lastActiveAt: () => activeAt,
		event(message) {
			if (!line) return;
			// Only paired tabs hear what happens on this computer, and never a
			// pairing code.
			const to = line
				.connected()
				.filter(paired)
				.map((from) => from.session);
			if (!to.length) return;
			line.event(forBrowser(message), to);
		},
	};
}
