import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";

export type ProjectKnowledgeMatch = {
	path: string;
	content: string;
	stale: boolean;
};

type KnowledgeEntry = {
	path: string;
	triggers: string[];
	reviewedAt?: string;
};

const MAX_MANIFEST_BYTES = 32_000;
const MAX_DOCUMENT_BYTES = 128_000;
const MAX_MATCHES = 2;
const MAX_CONTENT_CHARS = 3_000;
const STALE_AFTER_DAYS = 90;

/** Selects only project-authored guidance relevant to this task. Never follows
 * manifest paths outside the workspace or loads the entire documentation tree. */
export async function selectProjectKnowledge(
	workspaceRoot: string,
	query: string,
	now = new Date(),
): Promise<ProjectKnowledgeMatch[]> {
	if (!query.trim()) return [];
	const root = await realpath(workspaceRoot);
	const manifestPath = join(root, ".hitchquill", "knowledge.json");
	let entries: KnowledgeEntry[];
	try {
		const manifestRealPath = await realpath(manifestPath);
		const manifestRelative = relative(root, manifestRealPath);
		if (
			!manifestRelative ||
			manifestRelative.startsWith("..") ||
			isAbsolute(manifestRelative)
		)
			return [];
		const info = await stat(manifestRealPath);
		if (!info.isFile() || info.size > MAX_MANIFEST_BYTES) return [];
		const manifest: unknown = JSON.parse(
			await readFile(manifestRealPath, "utf8"),
		);
		if (!Array.isArray(manifest)) return [];
		entries = manifest.filter(isKnowledgeEntry);
	} catch {
		return [];
	}
	const normalized = normalize(query);
	const ranked = entries
		.map((entry) => ({
			entry,
			score: Math.max(
				0,
				...entry.triggers.map((trigger) => {
					const term = normalize(trigger);
					return term.length >= 3 && normalized.includes(term)
						? term.split(" ").length + 1
						: 0;
				}),
			),
		}))
		.filter(({ score }) => score > 0)
		.sort(
			(a, b) => b.score - a.score || a.entry.path.localeCompare(b.entry.path),
		);
	const matches: ProjectKnowledgeMatch[] = [];
	for (const { entry } of ranked) {
		if (matches.length >= MAX_MATCHES) break;
		if (isAbsolute(entry.path) || entry.path.split(/[\\/]/).includes(".."))
			continue;
		try {
			const path = await realpath(resolve(root, entry.path));
			const inside = relative(root, path);
			if (inside.startsWith("..") || isAbsolute(inside) || !inside) continue;
			const info = await stat(path);
			if (!info.isFile() || info.size > MAX_DOCUMENT_BYTES) continue;
			const document = await readFile(path, "utf8");
			const body = document.startsWith("---\n")
				? document.replace(/^---\n[\s\S]*?\n---\n/, "")
				: document;
			const content = body.slice(0, MAX_CONTENT_CHARS);
			const reviewed = entry.reviewedAt
				? new Date(entry.reviewedAt)
				: undefined;
			const stale =
				!reviewed ||
				!Number.isFinite(reviewed.getTime()) ||
				now.getTime() - reviewed.getTime() > STALE_AFTER_DAYS * 86_400_000;
			matches.push({ path: inside, content, stale });
		} catch {
			// Deleted or inaccessible guidance must not prevent the chat from running.
		}
	}
	return matches;
}

function isKnowledgeEntry(value: unknown): value is KnowledgeEntry {
	if (!value || typeof value !== "object") return false;
	const entry = value as Partial<KnowledgeEntry>;
	return (
		typeof entry.path === "string" &&
		entry.path.endsWith(".md") &&
		Array.isArray(entry.triggers) &&
		entry.triggers.length > 0 &&
		entry.triggers.every((trigger) => typeof trigger === "string") &&
		(entry.reviewedAt === undefined || typeof entry.reviewedAt === "string")
	);
}

function normalize(value: string): string {
	return ` ${value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim()} `;
}
