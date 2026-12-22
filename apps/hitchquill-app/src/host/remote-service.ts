/**
 * Using this computer from the browser (docs/web-app.md): the setting, the
 * computer's id and name, and the line (relay-client.ts) while it is on.
 * The app (main.ts) and the headless host (headless.ts) both use it.
 */
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { accountService } from "./account.js";
import { RelayClient } from "./relay-client.js";
import { dispatchRemote } from "./remote.js";
import type { Handlers, HostContext, RemoteControlState } from "./types.js";

/** This computer's name, as its owner sees it in the browser's picker. */
export function computerName(raw = hostname()): string {
	const name = raw
		.replace(/\.local$/i, "")
		.replace(/\p{Cc}/gu, "")
		.trim()
		.slice(0, 80);
	return name || "This computer";
}

export function remoteControlService(options: {
	context: HostContext;
	handlers: Handlers;
	log: (message: string) => void;
	/** The computer's name (default: its host name). */
	name?: string;
	/** Test seam for the line. */
	makeLine?: (
		options: ConstructorParameters<typeof RelayClient>[0],
	) => RelayClient;
}): NonNullable<HostContext["remoteControl"]> & {
	/** Starts the line if the setting is on (at launch). */
	resume(): Promise<void>;
	/** Sends an event to the browser tabs, if any. */
	event(message: Record<string, unknown>): void;
} {
	const { context, handlers } = options;
	let line: RelayClient | undefined;

	const enabled = () => context.settings.get<boolean>("remoteControl") === true;

	async function computerId(): Promise<string> {
		let id = context.settings.get<string>("computerId");
		if (!id || !/^[0-9a-f-]{36}$/.test(id)) {
			id = randomUUID();
			await context.settings.set("computerId", id);
		}
		return id;
	}

	async function read(): Promise<RemoteControlState> {
		const account = await accountService(context);
		const serverUrl = account.serverUrl();
		const now = line?.current();
		return {
			enabled: enabled(),
			available: Boolean(serverUrl),
			connected: now?.connected ?? false,
			browsers: now?.browsers ?? 0,
			...(now?.problem ? { problem: now.problem } : {}),
			...(serverUrl ? { url: `${serverUrl.replace(/\/+$/, "")}/app/` } : {}),
		};
	}

	function changed(): void {
		void read().then((state) => context.send("remote", { state }));
	}

	async function start(): Promise<void> {
		if (line) return;
		const account = await accountService(context);
		const made = {
			server: () => account.relayServer(),
			computerId: await computerId(),
			name: options.name ?? computerName(),
			answer: (request: unknown) => dispatchRemote(handlers, request, context),
			changed,
			log: (message: string) => options.log(message),
		};
		line = options.makeLine ? options.makeLine(made) : new RelayClient(made);
		line.start();
	}

	function stop(): void {
		line?.stop();
		line = undefined;
	}

	return {
		state: read,
		async set(on) {
			await context.settings.set("remoteControl", on);
			if (on) await start();
			else stop();
			const state = await read();
			changed();
			return state;
		},
		disconnectAll() {
			line?.disconnectAll();
		},
		async resume() {
			if (enabled()) await start();
		},
		event(message) {
			line?.event(message);
		},
	};
}
