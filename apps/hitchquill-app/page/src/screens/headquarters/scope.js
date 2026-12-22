// HitchQuill Code's Headquarters styles were written for a page of their
// own (they style `body`, `aside`, `h1`, `.card`…). Here they are kept to
// the screen: every rule is moved under a class, and the sheet is on the
// document only while the screen shows.

/** Splits a selector list at its top-level commas. @param {string} list */
function selectors(list) {
	const out = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < list.length; i++) {
		const c = list[i];
		if (c === "(" || c === "[") depth++;
		else if (c === ")" || c === "]") depth--;
		else if (c === "," && depth === 0) {
			out.push(list.slice(start, i).trim());
			start = i + 1;
		}
	}
	out.push(list.slice(start).trim());
	return out;
}

/** One selector under `scope`: the page's own root becomes the scope. */
export function scopeSelector(selector, scope) {
	// `body.vscode-light …` is a theme rule: the class stays on the body and
	// what follows goes under the scope.
	const themed = selector.match(/^(html|body)((?:\.[\w-]+)+)(?=\s|$)/);
	if (themed) return `${themed[0]} ${scope}${selector.slice(themed[0].length)}`;
	const root = selector.match(/^(:root|html|body)\b/);
	if (root) return `${scope}${selector.slice(root[0].length)}`;
	return `${scope} ${selector}`;
}

/** @param {CSSRuleList} rules @param {string} scope @returns {string} */
function rewrite(rules, scope) {
	let out = "";
	for (const rule of rules) {
		if (rule instanceof CSSStyleRule)
			out += `${selectors(rule.selectorText)
				.map((item) => scopeSelector(item, scope))
				.join(",")}{${rule.style.cssText}}\n`;
		else if (rule instanceof CSSMediaRule)
			out += `@media ${rule.conditionText}{${rewrite(rule.cssRules, scope)}}\n`;
		else if (rule instanceof CSSSupportsRule)
			out += `@supports ${rule.conditionText}{${rewrite(rule.cssRules, scope)}}\n`;
		else out += `${rule.cssText}\n`;
	}
	return out;
}

const made = new Map();

/** The stylesheet `css` with every rule under `scope`. @param {string} css @param {string} scope */
export function scopedSheet(css, scope) {
	const key = `${scope}\n${css}`;
	let sheet = made.get(key);
	if (!sheet) {
		const source = new CSSStyleSheet();
		source.replaceSync(css);
		sheet = new CSSStyleSheet();
		sheet.replaceSync(rewrite(source.cssRules, scope));
		made.set(key, sheet);
	}
	return sheet;
}

/** Puts a sheet on the document; the returned function takes it off. @param {CSSStyleSheet} sheet */
export function adopt(sheet) {
	if (!document.adoptedStyleSheets.includes(sheet))
		document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
	return () => {
		document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
			(item) => item !== sheet,
		);
	};
}
