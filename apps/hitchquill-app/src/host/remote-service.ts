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
import { randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { hostname } from "node:os";
import { accountService } from "./account.js";
import { RequestError } from "./check.js";
import { type BrowserSession, RelayClient } from "./relay-client.js";
import { dispatchRemote, type RemoteAnswer } from "./remote.js";
import type { Handlers, HostContext, RemoteControlState } from "./types.js";

/** Settings key: each person's opt-in and paired browsers. */
export const REMOTE_USERS = "remoteControlUsers";
/** How long a pairing code lasts, and how many tries a browser gets. */
export const PAIRING_MS = 5 * 60_000;
export const PAIRING_TRIES = 5;
/** Browsers one person may keep paired. */
const MAX_PAIRED = 20;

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

const sameCode = (a: string, b: string) =>
	a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function remoteControlService(options: {
	context: HostContext;
	handlers: Handlers;
	log: (message: string) => void;
	/** The computer's name (default: its host name). */
	name?: string;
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
} {
	const { context, handlers } = options;
	const now = options.now ?? Date.now;
	let line: RelayClient | undefined;
	/** Whose line it is. */
	let lineUser: string | undefined;
	const pairings = new Map<string, Pairing>();
	const name = options.name ?? computerName();
	const account = options.account ?? (() => accountService(context));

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
		(user ? users()[user] : undefined) ?? { enabled: false, browsers: {} };
	async function saveSetting(user: string, setting: UserSetting) {
		await context.settings.set(REMOTE_USERS, { ...users(), [user]: setting });
	}

	async function computerId(): Promise<string> {
		let id = context.settings.get<string>("computerId");
		if (!id || !/^[0-9a-f-]{36}$/.test(id)) {
			id = randomUUID();
			await context.settings.set("computerId", id);
		}
		return id;
	}

	async function read(): Promise<RemoteControlState> {
		const serverUrl = (await account()).serverUrl();
		const state = line?.current();
		const user = await currentUser().catch(() => undefined);
		const at = now();
		const waiting = [...pairings.values()].filter((p) => p.until > at);
		return {
			enabled: settingOf(user).enabled,
			available: Boolean(serverUrl),
			connected: state?.connected ?? false,
			browsers: state?.browsers ?? 0,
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
		Boolean(from.browser.id) &&
		settingOf(lineUser).browsers[from.browser.id] !== undefined;

	/** A browser that has not paired: a code for it, shown on the computer. */
	function askToPair(from: BrowserSession): void {
		const existing = pairings.get(from.session);
		if (existing && existing.until > now()) return;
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
				line?.audit(from.session, "pairing refused");
				line?.disconnect(from.session);
				changed();
				throw new RequestError("Too many wrong codes.");
			}
			throw new RequestError("That is not the code shown on the computer.");
		}
		pairings.delete(from.session);
		if (!lineUser || !from.browser.id)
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
		try {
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
		return dispatchRemote(handlers, request, context, (action) =>
			line?.audit(from.session, action),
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
			computerId: await computerId(),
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
			const user = await currentUser();
			if (!user)
				throw new RequestError(
					"Sign in to HitchQuill to use this computer from the browser",
				);
			const setting = settingOf(user);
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
			pairings.clear();
			line?.disconnectAll();
			changed();
		},
		denyPairing(session) {
			if (!pairings.delete(session)) return;
			line?.audit(session, "pairing refused");
			line?.disconnect(session);
			changed();
		},
		accountChanged: sync,
		resume: sync,
		event(message) {
			line?.event(message);
		},
	};
}
