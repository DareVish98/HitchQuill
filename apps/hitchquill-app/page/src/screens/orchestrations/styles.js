// The shell's page styles for this screen only. The Library's stylesheet is
// written for a page of its own (rules on html, body and every element, and
// its page mode on body attributes); here they apply to the screen's element,
// and only while the screen is shown.
import libraryCss from "@media/library.css" with { type: "text" };
import orchestrationCss from "@media/orchestration.css" with { type: "text" };

const ROOT = ".orch-screen";

/** @param {string} css */
export function scopeStyles(css) {
	return css
		.replace(/(^|\n)html,\s*body\s*\{/g, `$1${ROOT} {`)
		.replace(/(^|\n)body\s*\{/g, `$1${ROOT} {`)
		.replaceAll('body[data-shell="on"] ', `${ROOT} `)
		.replaceAll('body[data-shell="on"]', ROOT)
		.replaceAll('body[data-page="on"] ', `${ROOT} `)
		.replaceAll("body.lib-detail ", `${ROOT}.lib-detail `)
		.replace(/(^|\n)\*\s*\{/g, `$1${ROOT} * {`)
		.replace(
			/(^|\n)button,\s*input,\s*select\s*\{/g,
			`$1${ROOT} button, ${ROOT} input, ${ROOT} select {`,
		)
		.replace(/(^|\n)code\s*\{/g, `$1${ROOT} code {`);
}

const STYLES = [libraryCss, orchestrationCss].map(scopeStyles).join("\n");

/** Adds the styles; returns what takes them away again. */
export function addStyles() {
	const style = document.createElement("style");
	style.dataset.screen = "orchestrations";
	style.textContent = STYLES;
	document.head.append(style);
	return () => style.remove();
}
