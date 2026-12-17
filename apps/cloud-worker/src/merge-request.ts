/** Opening a GitLab merge request for a task's branch, with the person's own
 * GitLab credential: the task's work comes back as something to review and
 * merge into the branch the person's chat was on. Best effort and never fatal:
 * the work is already pushed whatever happens here. */

import { summarizeObjective } from "@hitchquill/core/objective-summary";

/** Added to what the agent is told, so its closing message has the shape the
 * merge request is written from. */
export const CLOSING_REPORT_NOTE =
	'\n\nFinish with a short report: what changed, why, and how it was verified or what is left. Put verification on its own line starting "Verification:" (or "Not verified:").';

export type MergeRequestInput = {
	/** The https clone URL of the repository. */
	repository: string;
	token: string;
	sourceBranch: string;
	targetBranch: string;
	objective: string;
	model?: string;
	/** The snapshot of the person's work the task started from, if any. */
	startBranch?: string;
	/** The agent's closing message: the change, from its own words. */
	closingText?: string;
	/** The files the task changed. */
	files?: string[];
	fetch?: typeof globalThis.fetch;
};

export type MergeRequestResult = { url?: string; error?: string };

/** A short title from what the task was asked. Draft, so nothing merges it by
 * accident: the person marks it ready when they have looked. */
export function mergeRequestTitle(objective: string): string {
	return `Draft: ${summarizeObjective(objective, 72) || "Cloud task"}`;
}

const CHANGE_MAX = 1_500;
const VERIFICATION_MAX = 600;
const WHY_MAX = 200;
const OBJECTIVE_MAX = 4_000;
const FILES_LISTED = 8;
const NOT_STATED = "not stated by the task";

const isHeading = (line: string) => /^\s*#{1,6}\s/.test(line);
const isBullet = (line: string) => /^\s*(?:[-*+]|\d+[.)])\s/.test(line);

/** Lines that start a verification or limits part of a report: "Verification:",
 * "Tests: …", "## Not verified", "Left: …". Groups 1 and 2 are the label and its content. */
const VERIFICATION_LABEL =
	/^\s*(?:#{1,6}\s*)?(?:[-*+]\s+)?\**(verification|verified|how (?:it was |this was )?verified|not verified|unverified|testing|tests?|limits?|limitations|known limitations|what(?:'|’)s left|left|remaining|still to do)\b\**\s*:?\**\s*(.*)$/i;

function clip(text: string, max: number): string {
	if (text.length <= max) return text;
	const room = text.slice(0, max - 1);
	// End at a line, else at a word.
	const line = room.lastIndexOf("\n");
	const space = room.lastIndexOf(" ");
	const at = line >= max * 0.6 ? line : space >= max * 0.6 ? space : max - 1;
	return `${room.slice(0, at).trimEnd()}…`;
}

/** The parts of an agent's closing message a merge request is written from:
 * what it says first (the change), and the lines that say how it was verified
 * or what is left. */
export function readClosingReport(text: string): {
	change: string;
	verification: string;
	unverified: string;
	limitations: string;
} {
	const lines = text.replace(/\r/g, "").split("\n");
	const verification: string[] = [];
	const unverified: string[] = [];
	const limitations: string[] = [];
	const used = new Set<number>();
	for (let i = 0; i < lines.length; i++) {
		const match = VERIFICATION_LABEL.exec(lines[i] ?? "");
		if (!match) continue;
		used.add(i);
		const label = match[1] ?? "";
		const bucket = /^(not verified|unverified)$/i.test(label)
			? unverified
			: /^(limits?|limitations|known limitations|what|left|remaining|still)/i.test(
						label,
					)
				? limitations
				: verification;
		const rest = (match[2] ?? "").trim();
		if (rest) bucket.push(rest);
		if (rest && !isHeading(lines[i] ?? "")) continue;
		// A label on its own line, or a heading: what follows, up to a blank
		// line or the next heading.
		let contentStarted = Boolean(rest);
		for (let j = i + 1; j < lines.length; j++) {
			const next = lines[j] ?? "";
			if (!next.trim()) {
				if (contentStarted) break;
				used.add(j);
				i = j;
				continue;
			}
			if (isHeading(next) || VERIFICATION_LABEL.test(next)) break;
			contentStarted = true;
			bucket.push(next.trim());
			used.add(j);
			i = j;
		}
	}

	// The change: the first paragraph, or the first run of bullets, that is
	// not a heading, a result line, or the verification.
	const blocks: string[][] = [];
	let current: string[] = [];
	lines.forEach((line, index) => {
		if (used.has(index) || !line.trim()) {
			if (current.length) blocks.push(current);
			current = [];
			return;
		}
		if (isHeading(line) || /^\s*result:/i.test(line)) {
			if (current.length) blocks.push(current);
			current = [];
			return;
		}
		if (current.length && isBullet(line) !== isBullet(current[0] ?? "")) {
			blocks.push(current);
			current = [];
		}
		current.push(line.trimEnd());
	});
	if (current.length) blocks.push(current);
	const first = blocks[0] ?? [];
	const format = (items: string[]) =>
		clip(
			items.map((line) => (isBullet(line) ? line : `- ${line}`)).join("\n"),
			VERIFICATION_MAX,
		);
	return {
		change: clip(first.join("\n").trim(), CHANGE_MAX),
		verification: format(verification),
		unverified: format(unverified),
		limitations: format(limitations),
	};
}

/** A code fence longer than any run of backticks inside the text. */
function fenced(text: string): string {
	const longest = Math.max(
		0,
		...(text.match(/`+/g) ?? []).map((m) => m.length),
	);
	const fence = "`".repeat(Math.max(3, longest + 1));
	return `${fence}text\n${text}\n${fence}`;
}

export function mergeRequestDescription(input: {
	objective: string;
	sourceBranch: string;
	targetBranch: string;
	model?: string;
	startBranch?: string;
	closingText?: string;
	files?: string[];
}): string {
	const where = [
		`**Branch:** \`${input.sourceBranch}\` into \`${input.targetBranch}\``,
		input.model ? `**Model:** ${input.model}` : "",
		input.startBranch
			? `**Started from:** \`${input.startBranch}\`, a snapshot of the work in the chat's worktree at the time (including changes that were not committed). Merging this brings that work in too.`
			: "",
	];
	const report = input.closingText?.trim()
		? readClosingReport(input.closingText)
		: undefined;
	let lines: string[];
	if (!report?.change) {
		// No report to write from: the task as it was given.
		lines = [
			"Opened by a HitchQuill cloud task when it finished. Review it, then merge it, or ask the chat that started it for changes.",
			"",
			"**The task**",
			"",
			input.objective.trim().slice(0, OBJECTIVE_MAX),
			"",
			...where,
		];
	} else {
		const files = input.files ?? [];
		const listed = files
			.slice(0, FILES_LISTED)
			.map((file) => `\`${file}\``)
			.join(", ");
		const more =
			files.length > FILES_LISTED
				? ` and ${files.length - FILES_LISTED} more`
				: "";
		const goal = summarizeObjective(input.objective, WHY_MAX);
		lines = [
			"**Change**",
			"",
			report.change,
			files.length ? `\nFiles (${files.length}): ${listed}${more}` : "",
			"",
			"**Why**",
			"",
			goal || NOT_STATED,
			"",
			"**Verification**",
			"",
			report.verification || NOT_STATED,
			...(report.unverified
				? ["", "**Not verified**", "", report.unverified]
				: []),
			...(report.limitations
				? ["", "**Limitations**", "", report.limitations]
				: []),
			"",
			...where,
			"",
			"<details>",
			"<summary>The original task</summary>",
			"",
			fenced(input.objective.trim().slice(0, OBJECTIVE_MAX)),
			"",
			"</details>",
		];
	}
	return lines
		.filter((line, index, all) => line || all[index - 1] !== "")
		.join("\n");
}

function project(repository: string): { origin: string; path: string } {
	const url = new URL(repository);
	if (url.protocol !== "https:") throw new Error("the repository is not https");
	return {
		origin: url.origin,
		path: url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, ""),
	};
}

/** What GitLab said, in a line. */
async function said(response: Response): Promise<string> {
	const text = (await response.text().catch(() => "")).slice(0, 600);
	try {
		const parsed = JSON.parse(text) as { message?: unknown; error?: unknown };
		const message = parsed.message ?? parsed.error;
		if (message)
			return typeof message === "string" ? message : JSON.stringify(message);
	} catch {
		// Not JSON: use the text.
	}
	return text.replace(/\s+/g, " ").trim();
}

export async function openMergeRequest(
	input: MergeRequestInput,
): Promise<MergeRequestResult> {
	const doFetch = input.fetch ?? globalThis.fetch;
	try {
		const { origin, path } = project(input.repository);
		const base = `${origin}/api/v4/projects/${encodeURIComponent(path)}/merge_requests`;
		const headers = {
			authorization: `Bearer ${input.token}`,
			"content-type": "application/json",
		};
		const response = await doFetch(base, {
			method: "POST",
			headers,
			body: JSON.stringify({
				source_branch: input.sourceBranch,
				target_branch: input.targetBranch,
				title: mergeRequestTitle(input.objective),
				description: mergeRequestDescription(input),
				remove_source_branch: false,
			}),
			signal: AbortSignal.timeout(30_000),
		});
		if (response.status === 201 || response.status === 200) {
			const created = (await response.json()) as { web_url?: unknown };
			if (
				typeof created.web_url === "string" &&
				created.web_url.startsWith("https://")
			)
				return { url: created.web_url };
			return { error: "GitLab did not say where the merge request is" };
		}
		const reason = await said(response);
		if (response.status === 409) {
			// One is already open for this branch: that is the one.
			const open = await doFetch(
				`${base}?state=opened&source_branch=${encodeURIComponent(input.sourceBranch)}`,
				{ headers, signal: AbortSignal.timeout(30_000) },
			);
			if (open.ok) {
				const found = (await open.json()) as Array<{ web_url?: unknown }>;
				const url = found[0]?.web_url;
				if (typeof url === "string" && url.startsWith("https://"))
					return { url };
			}
		}
		return {
			error:
				`GitLab answered ${response.status}${reason ? `: ${reason}` : ""}`.slice(
					0,
					400,
				),
		};
	} catch (error) {
		return {
			error:
				`could not reach GitLab: ${error instanceof Error ? error.message : String(error)}`.slice(
					0,
					400,
				),
		};
	}
}
