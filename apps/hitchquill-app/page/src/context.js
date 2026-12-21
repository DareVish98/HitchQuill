// What every screen gets: the app's requests and events, navigation, the
// shared menus and prompts, and small notes.
import {
	openHitchQuillProfile,
	showHitchQuillForm,
	showHitchQuillMenu,
	showHitchQuillPrompt,
} from "@menus";
import { toast } from "./dom.js";
import { on, request } from "./host.js";

/**
 * @typedef {{
 *   request: typeof request,
 *   on: typeof on,
 *   navigate: (route: string, arg?: any) => void,
 *   setAttention: (count: number) => void,
 *   menu: (request: import("@menus").IHitchQuillMenuRequest) => Promise<import("@menus").HitchQuillMenuResult>,
 *   prompt: (request: import("@menus").IHitchQuillPromptRequest) => Promise<import("@menus").HitchQuillPromptResult>,
 *   form: (request: import("@menus").IHitchQuillFormRequest, host?: import("@menus").IHitchQuillFormHost) => Promise<import("@menus").HitchQuillFormResult>,
 *   toast: (text: string) => void,
 *   info: { version: string, platform: string, folders: Array<{ path: string, name: string, home: boolean }>, preferences: Record<string, unknown> },
 * }} ScreenContext
 */

const host = () => /** @type {HTMLElement} */ (document.getElementById("app"));

/** @param {Omit<ScreenContext, "request" | "on" | "menu" | "prompt" | "form" | "toast">} parts @returns {ScreenContext} */
export function makeContext(parts) {
	return {
		...parts,
		request,
		on,
		menu: (menuRequest) => showHitchQuillMenu(host(), menuRequest),
		prompt: (promptRequest) => showHitchQuillPrompt(host(), promptRequest),
		form: (formRequest, formHost) =>
			showHitchQuillForm(host(), formRequest, formHost),
		toast,
	};
}

export { openHitchQuillProfile };
