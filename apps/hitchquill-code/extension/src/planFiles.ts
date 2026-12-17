/**
 * Plans as Markdown files. Every plan HitchQuill proposes, revises or tracks is
 * written under `.hitchquill/plans/` of the repository the chat works in, so it can
 * be opened, reviewed and kept outside the chat.
 */

export type PlanStatus =
	| "proposed"
	| "approved"
	| "sent back"
	| "edited and approved";

/** Characters a file name cannot hold on common platforms. */
export function planFileName(title: string, id: string): string {
	const cleaned = [...title.trim()]
		.map((character) =>
			character.charCodeAt(0) < 32 || '<>:"/\\|?*'.includes(character)
				? "-"
				: character,
		)
		.join("")
		.replace(/\s+/g, " ")
		.slice(0, 60)
		.trim();
	return `${cleaned || "plan"}-${id.slice(0, 8)}`;
}

/** The latest version of a chat's plan. */
export function planDocument(input: {
	title: string;
	body: string;
	status: PlanStatus;
	at: Date;
	feedback?: string;
}): string {
	const lines = [
		`# ${input.title || "Plan"}`,
		"",
		`_${input.status[0]?.toUpperCase()}${input.status.slice(1)} · ${input.at.toISOString()}_`,
		"",
		input.body.trim(),
	];
	if (input.feedback?.trim())
		lines.push("", "## Feedback", "", input.feedback.trim());
	return `${lines.join("\n")}\n`;
}

/** The to-do list the agent keeps while it works, as a Markdown checklist. */
export function progressDocument(input: {
	title: string;
	items: Array<{ text: string; status: string }>;
	explanation?: string;
	at: Date;
}): string {
	const mark = (status: string) =>
		status === "completed" ? "x" : status === "in_progress" ? "~" : " ";
	const done = input.items.filter((item) => item.status === "completed").length;
	const lines = [
		`# ${input.title || "Plan"}: progress`,
		"",
		`_${done} of ${input.items.length} done · ${input.at.toISOString()}_`,
		"",
		...input.items.map(
			(item) =>
				`- [${mark(item.status)}] ${item.text}${item.status === "in_progress" ? " _(in progress)_" : ""}`,
		),
	];
	if (input.explanation?.trim()) lines.push("", input.explanation.trim());
	return `${lines.join("\n")}\n`;
}

/** The part of a saved plan below its header, so a re-save of the same plan is
 * not archived as a new version. */
export function planBody(document: string): string {
	return document
		.replace(/^# .*\n\n_.*_\n\n/, "")
		.replace(/\n## Feedback[\s\S]*$/, "")
		.trim();
}

/** Archive name for a version that is about to be replaced. */
export function archivedPlanName(name: string, at: Date): string {
	return `${name}-${at.toISOString().replace(/[:.]/g, "-")}.md`;
}

/** `![caption](path)` images in a plan that point at a file on this machine
 * (not a web address or inline data), in the order they appear. */
const PLAN_IMAGE = /!\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"\n]*")?\s*\)/g;
const IMAGE_EXTENSION = /\.(png|jpe?g|gif|webp|svg)$/i;

export const PLAN_IMAGE_MIME: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	svg: "image/svg+xml",
};

export function planImagePaths(plan: string, limit = 8): string[] {
	const found: string[] = [];
	for (const match of plan.matchAll(PLAN_IMAGE)) {
		const path = match[2];
		if (/^[a-z][a-z0-9+.-]*:/i.test(path) && !path.startsWith("file:"))
			continue;
		if (!IMAGE_EXTENSION.test(path.split(/[?#]/)[0])) continue;
		if (!found.includes(path)) found.push(path);
		if (found.length >= limit) break;
	}
	return found;
}

/** The plan file lives in `.hitchquill/plans/`, so a path relative to the
 * repository is rewritten to an address that works from there. */
export function absolutizePlanImages(
	plan: string,
	resolve: (path: string) => string | undefined,
): string {
	return plan.replace(PLAN_IMAGE, (whole, caption: string, path: string) => {
		if (!planImagePaths(`![](${path})`).length) return whole;
		const absolute = resolve(path);
		return absolute ? `![${caption}](${absolute})` : whole;
	});
}
