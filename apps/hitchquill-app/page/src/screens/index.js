// The screens, one module each. A screen exports
//   { mount(root, context, arg) => cleanup, update?(arg) }
// `arg` says what to show (a chat, a Library tab); `update` takes a new one
// without remounting.
import admin from "./admin/index.js";
import headquarters from "./headquarters/index.js";
import library from "./library/index.js";
import orchestrations from "./orchestrations/index.js";
import scheduled from "./scheduled/index.js";
import workspace from "./workspace/index.js";

export const SCREENS = {
	headquarters,
	workspace,
	orchestrations,
	scheduled,
	library,
	admin,
};
