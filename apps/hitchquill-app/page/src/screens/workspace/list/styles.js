// HitchQuill Code's chat list stylesheet (media/launcher.css), shared rather
// than copied. It was written for a page of its own (its rules style <body>
// and every <button>), so here it is scoped to the list with @scope, and its
// app-shell rules (body[data-shell="on"]) always apply.
import launcherCss from "@media/launcher.css" with { type: "text" };

const ID = "ws-launcher-css";

/** The shell's list rules, limited to `.ws-nav`. @param {string} css */
export function scopeLauncherCss(css) {
	const body = css.replaceAll('body[data-shell="on"] ', "");
	return `@scope (.ws-nav) {\n${body}\n}\n`;
}

export function installListStyles() {
	if (document.getElementById(ID)) return;
	const style = document.createElement("style");
	style.id = ID;
	style.textContent = scopeLauncherCss(launcherCss);
	document.head.append(style);
}
