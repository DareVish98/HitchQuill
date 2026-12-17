// Search for the Home page: which items match what was typed.

/** Lower-case words of a query; empty for blank input. */
export function queryWords(query) {
	return String(query ?? "")
		.toLowerCase()
		.split(/\s+/)
		.filter(Boolean);
}

/** True when every word of the query appears in the item's text. */
export function itemMatches(item, query) {
	const words = queryWords(query);
	if (words.length === 0) return true;
	const haystack =
		`${item.label} ${item.description ?? ""} ${item.keywords ?? ""}`.toLowerCase();
	return words.every((word) => haystack.includes(word));
}

/**
 * The model with only the matching items. Sections left empty disappear; the
 * primary row and the footer link stay out when they do not match.
 */
export function filterHome(model, query) {
	const sections = model.sections
		.map((section) => ({
			...section,
			items: section.items.filter((item) => itemMatches(item, query)),
		}))
		.filter((section) => section.items.length > 0);
	return {
		primary: itemMatches(model.primary, query) ? model.primary : undefined,
		sections,
		switchView:
			model.switchView && itemMatches(model.switchView, query)
				? model.switchView
				: undefined,
	};
}

/** How many items a filtered model shows. */
export function visibleCount(filtered) {
	return (
		(filtered.primary ? 1 : 0) +
		filtered.sections.reduce((sum, section) => sum + section.items.length, 0) +
		(filtered.switchView ? 1 : 0)
	);
}
