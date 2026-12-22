import type { HitchQuillClient } from "@hitchquill/client";

/** A folder the app works in: one daemon each, as a city in Workspace. */
export type Folder = {
	path: string;
	name: string;
	/** The home folder: chats that belong to no project. */
	home: boolean;
};

export type HostContext = {
	/** The client for a folder's daemon (the home folder when omitted). Only
	 * folders in `folders()` are allowed. */
	client(folder?: string): Promise<HitchQuillClient>;
	folders(): Promise<Folder[]>;
	/** Sends a message to the page: `{ topic, ...payload }`. */
	send(topic: string, payload?: Record<string, unknown>): void;
	/** Small app settings kept in the app's own folder. */
	settings: {
		get<T>(key: string): T | undefined;
		set(key: string, value: unknown): Promise<void>;
	};
	/** Opens a link in the system browser (https only) or a path in Finder. */
	openExternal(target: string): Promise<void>;
	/** Opens a file with its default app; resolves to an error message, or "". */
	openPath?(path: string): Promise<string>;
	/** Moves a file to the Trash. */
	trashItem?(path: string): Promise<void>;
	/** Shows a file in Finder. */
	showItemInFolder?(path: string): void;
	/** Asks the person to pick a file; undefined when they cancel. */
	pickFile?(options?: { title?: string }): Promise<string | undefined>;
	/** The app's own data folder. */
	dataDir?: string;
	/** Reads the folder list again at once (after one is added or removed). */
	forgetFolders?(): void;
	appVersion: string;
	/** Using this computer from a browser tab (docs/web-app.md), where the
	 * app offers it. */
	remoteControl?: {
		state(): Promise<RemoteControlState>;
		set(enabled: boolean): Promise<RemoteControlState>;
		/** Every browser tab off this computer now, and every browser it
		 * paired with forgotten: they need a new code to come back. */
		disconnectAll(): Promise<void>;
		/** Refuses one browser waiting to pair. */
		denyPairing(session: string): void;
		/** The person signed in, out, or as someone else: the line stops, and
		 * starts again only for a person who turned it on themselves. */
		accountChanged(): Promise<void>;
	};
	/** Installing a newer version of the app, where this copy can. */
	updates?: {
		state(): import("./updater.js").UpdateState;
		/** Downloads and unpacks the newest version (checking first if needed). */
		install(): Promise<void>;
		/** Quits and opens the new version. */
		restart(): Promise<void>;
	};
};

/** One request the page may send: `check` turns its raw fields into the
 * parameters `run` takes, and throws a RequestError when they are wrong. */
export type Handler<P = unknown> = {
	check(input: Record<string, unknown>): P;
	run(params: P, context: HostContext): Promise<unknown> | unknown;
};

export type Handlers = Record<string, Handler<never>>;

export function handler<P>(
	check: (input: Record<string, unknown>) => P,
	run: (params: P, context: HostContext) => Promise<unknown> | unknown,
): Handler<never> {
	return { check, run } as unknown as Handler<never>;
}

export type RemoteControlState = {
	/** The person turned it on. */
	enabled: boolean;
	/** The build has a team server to go through. */
	available: boolean;
	connected: boolean;
	browsers: number;
	problem?: string;
	/** Where the browser opens it (the team server's /app). */
	url?: string;
	/** Browsers asking to pair, with the code to type in each. */
	pairing?: Array<{
		session: string;
		code: string;
		agent: string;
		address: string;
	}>;
};
