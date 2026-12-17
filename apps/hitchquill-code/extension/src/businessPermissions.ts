import { isBusiness } from "./edition";
import { toDaemonPermissionMode } from "./nativeChat";

/**
 * The permission mode a chat runs with. Business users are not asked about
 * every file edit (their deliverables are files); commands the policy does not
 * already treat as safe still ask. They keep full tools either way.
 */
export function daemonPermissionMode(pickerMode: string | undefined) {
	// A business chat nobody has set a mode on starts by accepting file edits;
	// a mode picked in the picker is always honoured.
	if (pickerMode === undefined && isBusiness()) return "acceptEdits";
	return toDaemonPermissionMode(pickerMode) ?? "review";
}
