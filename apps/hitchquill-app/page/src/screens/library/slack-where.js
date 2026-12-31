// Library → Slack: rules the page follows that need no page to test.

/** Why "Chats from Slack run on" cannot be changed right now, or undefined when it
 * can: it only matters once Slack may start chats here. */
export function whereNote(prefs, refused) {
	if (refused) return refused;
	if (!prefs?.remoteControl)
		return "Turn on “Use HitchQuill from Slack” above to choose.";
	return undefined;
}
