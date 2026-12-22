/** Opened from inside the HitchQuill app (the shell's Admin screen): the app's
 * top bar is the way between screens, so the page leaves out its own and
 * takes the app's layout. The app asks for it once with `?in=app`; the tab
 * keeps it while the person moves between admin pages. */
const KEY = "hitchquill-in-app";

/** The app shells are Electron. A browser tab once opened with `?in=app`
 * (older HitchQuill Code did that) keeps the website's own layout. */
const IN_ELECTRON =
	typeof navigator !== "undefined" && /\bElectron\//.test(navigator.userAgent);

function readInApp(): boolean {
	try {
		if (!IN_ELECTRON) {
			window.sessionStorage.removeItem(KEY);
			return false;
		}
		if (new URLSearchParams(window.location.search).get("in") === "app")
			window.sessionStorage.setItem(KEY, "1");
		return window.sessionStorage.getItem(KEY) === "1";
	} catch {
		return false;
	}
}

export const IN_APP = readInApp();

if (IN_APP) document.documentElement.dataset.inApp = "on";
