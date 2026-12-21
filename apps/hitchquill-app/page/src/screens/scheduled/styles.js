// The Scheduled screen's look: HitchQuill Code's own Library and cloud task
// stylesheets, as they are. They were written for a page of their own (rules
// on html, body and #app, and the shell's body[data-shell="on"] look), so the
// screen draws inside a shadow root and the same rules are pointed at it:
// the page's body becomes the shadow host, #app the cloud run's box.
import cloudCss from "@media/cloud-task.css" with { type: "text" };
import libraryCss from "@media/library.css" with { type: "text" };
import tokensCss from "@media/tokens.css" with { type: "text" };
import ownCss from "./scheduled.css" with { type: "text" };

/** One shell stylesheet, scoped to the shadow host. @param {string} css */
export function scope(css) {
	return (
		css
			// Fonts are the page's own (loaded with its tokens.css).
			.replace(/@font-face\s*\{[^}]*\}/g, "")
			.replace(/html,\s*body\s*\{/g, ":host {")
			.replace(/body\[data-(?:shell|page)="on"\]/g, ":host")
			.replace(/body\.lib-detail\b/g, ":host([data-detail])")
			.replace(/body\.(vscode-[\w-]+)/g, ":host-context(body.$1)")
			.replace(/#app\b/g, ".ct-app")
			.replace(/:root\b/g, ":host")
			// The screen is a box under the app's top bar, not the window.
			.replace(/100vh/g, "100%")
	);
}

let sheet;
/** The stylesheet every Scheduled shadow root shares. */
export function screenSheet() {
	if (!sheet) {
		sheet = new CSSStyleSheet();
		sheet.replaceSync(
			[tokensCss, libraryCss, cloudCss].map(scope).join("\n") + ownCss,
		);
	}
	return sheet;
}
