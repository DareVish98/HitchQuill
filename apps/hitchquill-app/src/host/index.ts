/**
 * Every request the page may send, by screen. Each screen's file owns its
 * requests; a request name is `<screen>.<what>`.
 */
import { accountHandlers } from "./account.js";
import { appHandlers } from "./app.js";
import { chatHandlers } from "./chat.js";
import { chatCopyHandlers } from "./chat-copies.js";
import { cloudWorkspaceHandlers } from "./cloud-workspace.js";
import { handoffHandlers } from "./handoff.js";
import { headquartersHandlers } from "./headquarters.js";
import { libraryHandlers } from "./library.js";
import { librarySyncHandlers, nudgingLibraryWrites } from "./library-sync.js";
import { orchestrationHandlers } from "./orchestrations.js";
import { remoteControlHandlers } from "./remote-control.js";
import { reviewHandlers } from "./review.js";
import { scheduledHandlers } from "./scheduled.js";
import type { Handlers } from "./types.js";
import { workspaceHandlers } from "./workspace.js";

export function allHandlers(): Handlers {
	const merged: Handlers = {};
	for (const group of [
		appHandlers,
		accountHandlers,
		reviewHandlers,
		chatHandlers,
		workspaceHandlers,
		headquartersHandlers,
		orchestrationHandlers,
		scheduledHandlers,
		libraryHandlers,
		remoteControlHandlers,
		handoffHandlers,
		cloudWorkspaceHandlers,
		chatCopyHandlers,
		librarySyncHandlers,
	])
		for (const [name, entry] of Object.entries(group)) {
			if (Object.hasOwn(merged, name))
				throw new Error(`Two handlers for ${name}`);
			merged[name] = entry;
		}
	return nudgingLibraryWrites(merged);
}
