// The pane draws into a shadow root with HitchQuill Code's own stylesheets
// (they style html, body, button and code for a page of their own, so inside
// the shadow root they reach only the pane). The theme's variables come in
// from the document.
import changesCss from "@media/changes.css" with { type: "text" };
import diffCss from "@media/diff-render.css" with { type: "text" };
import jiraCss from "@media/jira-edit.css" with { type: "text" };
import pipelineCss from "@media/pipeline.css" with { type: "text" };
import reviewCss from "@media/review.css" with { type: "text" };
import tokensCss from "@media/tokens.css" with { type: "text" };
import browserCss from "./browser.css" with { type: "text" };
import ownCss from "./review.css" with { type: "text" };

/** A stylesheet written for a page of its own, made to apply in the shadow
 * root: its page rules become rules for the root's host.
 * @param {string} css */
function forHost(css) {
	return css
		.replace(/(^|\n)(\s*)html,\s*\n?\s*body(?=\s*[{,])/g, "$1$2:host")
		.replace(/(^|\n)(\s*)body\[([^\]]+)\]/g, "$1$2:host([$3])")
		.replace(/(^|\n)(\s*)body\.([\w-]+)/g, "$1$2:host-context(.$3)")
		.replace(/(^|\n)(\s*)(?:body|html|:root)(?=\s*[{,])/g, "$1$2:host");
}

/** A full-page view's stylesheet (Review changes, the pipeline, the Jira
 * editor), made to apply to the sheet it opens in.
 * @param {string} css @param {string} sheetClass */
function forSheet(css, sheetClass) {
	return css.replace(
		/(^|\n)(\s*)html,\s*\n?\s*body(?=\s*[{,])/g,
		`$1$2.rv-sheet-body.${sheetClass}`,
	);
}

/** @type {CSSStyleSheet[] | undefined} */
let sheets;

/** The stylesheets for a shadow root, made once. */
export function reviewSheets() {
	if (!sheets)
		sheets = [
			forHost(tokensCss),
			forHost(diffCss),
			forHost(reviewCss),
			forSheet(changesCss, "rv-sheet-changes"),
			forSheet(pipelineCss, "rv-sheet-pipeline"),
			forSheet(jiraCss, "rv-sheet-jira"),
			ownCss,
			browserCss,
		].map((css) => {
			const sheet = new CSSStyleSheet();
			sheet.replaceSync(css);
			return sheet;
		});
	return sheets;
}
