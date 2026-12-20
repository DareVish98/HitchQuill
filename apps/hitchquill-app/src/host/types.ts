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
	appVersion: string;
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
