import type { CityChats } from "./cityChats";
import type { CityChoice } from "./headquartersWorld";

/**
 * How the chat list and the composer reach other cities in the one central
 * app: which city a folder is, every city's chats, and starting a chat in
 * another city through that city's own chat manager. Set once by
 * the extension when the world is ready; unset (a single-folder app) means
 * the list and the composer behave as before.
 */
export type CityLink = {
	/** The city a folder belongs to. */
	cityOf(root: string | undefined): Promise<CityChoice | undefined>;
	choices(): Promise<CityChoice[]>;
	/** Every city's chats except `except`'s. */
	chats(except: string | undefined): Promise<CityChats[]>;
	/** Starts a chat in a city, with what was typed so far. */
	newChatIn(key: string, text?: string): Promise<boolean>;
	/** Called when a city's list may have changed. */
	onChange(listener: () => void): { dispose(): void };
};

let current: CityLink | undefined;

export function setCityLink(link: CityLink | undefined): void {
	current = link;
}

export function cityLink(): CityLink | undefined {
	return current;
}
