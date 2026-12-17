/**
 * Which row of the Chats list is highlighted: the chat in the active editor
 * when the host says which one that is. Otherwise the chat last opened from
 * the list, but only while it still has a tab: once its tab is closed nothing
 * is highlighted (it used to stay highlighted for good).
 */
export function highlightedChatId(items, lastOpenedId) {
	const active = items?.find((item) => item.active);
	if (active) return active.id;
	if (!lastOpenedId) return undefined;
	const remembered = items?.find((item) => item.id === lastOpenedId);
	return remembered?.open ? lastOpenedId : undefined;
}
