import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
	copyFile,
	lstat,
	mkdir,
	readdir,
	readFile,
	readlink,
	realpath,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
	ContextManifestItem,
	DelegationContract,
} from "@hitchquill/protocol";
import { readFileWindow } from "./file-read.js";

export * from "./agentic.js";
export * from "./agents.js";
export * from "./auto-model-routing.js";
export * from "./change-review.js";
export * from "./command-policy.js";
export * from "./context.js";
export * from "./context-prune.js";
export * from "./customization.js";
export * from "./documents/index.js";
export * from "./editing.js";
export * from "./events.js";
export * from "./file-read.js";
export * from "./followup-classifier.js";
export * from "./followup-router.js";
export * from "./git-delivery.js";
export * from "./gitlab.js";
export * from "./hook-runtime.js";
export * from "./mcp.js";
export * from "./media.js";
export * from "./model-controls.js";
export * from "./power.js";
export * from "./process.js";
export * from "./pty.js";
export * from "./quality.js";
export * from "./recovery.js";
export * from "./review.js";
export * from "./run-store.js";
export * from "./semantic-index.js";
export * from "./task-scheduler.js";
export * from "./testing.js";
export * from "./update.js";
export * from "./verification.js";

export type ToolEffect = "read" | "write" | "execute" | "network";

export type Policy = {
	workspaceRoot: string;
	allowedEffects: ToolEffect[];
	allowedHosts: string[];
	allowedCommands?: string[];
	allowedCwds?: string[];
	allowedEnvironment?: string[];
	commandTimeoutMs?: number;
	maxOutputBytes?: number;
};

/** Why a step waits, in the words the approval card shows. */
const EFFECT_APPROVAL: Record<ToolEffect, string> = {
	read: "Reading files needs your approval",
	write: "Changing files needs your approval",
	execute: "Running a command needs your approval",
	network: "Using the network needs your approval",
};

export function authorize(
	policy: Policy,
	request: { effect: ToolEffect; path?: string; host?: string },
): { allowed: boolean; reason: string } {
	if (!policy.allowedEffects.includes(request.effect)) {
		return { allowed: false, reason: EFFECT_APPROVAL[request.effect] };
	}
	if (request.path) {
		const root = resolve(policy.workspaceRoot);
		const target = resolve(root, request.path);
		if (target !== root && !target.startsWith(`${root}${sep}`)) {
			return { allowed: false, reason: "path is outside the workspace" };
		}
	}
	if (request.host && !policy.allowedHosts.includes(request.host)) {
		return { allowed: false, reason: "network host is not allowed" };
	}
	return { allowed: true, reason: "allowed by policy" };
}

export type Checkpoint = {
	id: string;
	createdAt: string;
	files: Record<string, string | null>;
};

export class CheckpointStore {
	constructor(
		private readonly root: string,
		private readonly workspaceRoot: string,
	) {}

	async create(paths: string[]): Promise<Checkpoint> {
		const files: Record<string, string | null> = {};
		for (const path of paths) {
			const absolute = await secureWorkspacePath(this.workspaceRoot, path);
			try {
				files[path] = await readFile(absolute, "utf8");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				files[path] = null;
			}
		}
		const checkpoint: Checkpoint = {
			id: randomUUID(),
			createdAt: new Date().toISOString(),
			files,
		};
		await mkdir(this.root, { recursive: true });
		await writeFile(
			resolve(this.root, `${checkpoint.id}.json`),
			JSON.stringify(checkpoint, null, 2),
		);
		return checkpoint;
	}

	/** Restore every file in the checkpoint, or only `paths` when given.
	 * Returns the paths actually restored. */
	async restore(checkpoint: Checkpoint, paths?: string[]): Promise<string[]> {
		const selected = paths ? new Set(paths) : undefined;
		const restored: string[] = [];
		for (const [path, content] of Object.entries(checkpoint.files)) {
			if (selected && !selected.has(path)) continue;
			restored.push(path);
			const absolute = await secureWorkspacePath(this.workspaceRoot, path);
			if (content === null) {
				await rm(absolute, { force: true });
				continue;
			}
			await mkdir(dirname(absolute), { recursive: true });
			// Never write through a link: replace it, and refuse to follow one that
			// appears between this check and the write.
			const existing = await lstat(absolute).catch(() => undefined);
			if (existing?.isSymbolicLink()) await rm(absolute, { force: true });
			await writeFile(absolute, content, {
				flag:
					fsConstants.O_WRONLY |
					fsConstants.O_CREAT |
					fsConstants.O_TRUNC |
					(fsConstants.O_NOFOLLOW ?? 0),
			});
		}
		return restored;
	}

	async get(id: string): Promise<Checkpoint> {
		if (!/^[a-zA-Z0-9-]+$/.test(id)) throw new Error("invalid checkpoint id");
		const checkpoint = JSON.parse(
			await readFile(resolve(this.root, `${id}.json`), "utf8"),
		) as Checkpoint;
		if (checkpoint.id !== id) throw new Error("checkpoint id mismatch");
		return checkpoint;
	}

	async list(): Promise<Checkpoint[]> {
		try {
			const checkpoints = await Promise.all(
				(await readdir(this.root))
					.filter((name) => /^[a-zA-Z0-9-]+\.json$/.test(name))
					.map((name) => this.get(name.slice(0, -5))),
			);
			return checkpoints.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
	}

	async restoreById(id: string): Promise<Checkpoint> {
		const checkpoint = await this.get(id);
		await this.restore(checkpoint);
		return checkpoint;
	}
}

/** The real location of a path whose tail may not exist yet: the deepest
 * existing ancestor is resolved, the rest is appended unchanged. */
async function realpathOfExistingPart(path: string): Promise<string> {
	const tail: string[] = [];
	let cursor = path;
	for (;;) {
		try {
			return join(await realpath(cursor), ...tail.reverse());
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			const parent = dirname(cursor);
			if (parent === cursor) return path;
			tail.push(cursor.slice(parent.length + 1));
			cursor = parent;
		}
	}
}

export async function secureWorkspacePath(
	workspaceRoot: string,
	path: string,
): Promise<string> {
	const root = await realpath(resolve(workspaceRoot));
	let target = resolve(root, path);
	// An absolute path that names the workspace through a symlink (macOS keeps
	// /tmp and /var under /private) is inside it; compare real locations.
	if (
		isAbsolute(path) &&
		target !== root &&
		!target.startsWith(`${root}${sep}`)
	)
		target = await realpathOfExistingPart(target);
	if (target !== root && !target.startsWith(`${root}${sep}`)) {
		throw new Error("path is outside the workspace");
	}
	let cursor = target;
	while (cursor !== root) {
		try {
			const metadata = await lstat(cursor);
			if (metadata.isSymbolicLink()) {
				let linked: string;
				try {
					linked = await realpath(cursor);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
					// A link whose target does not exist yet: writing through it
					// would create the target, wherever it points.
					linked = await resolveDanglingLink(cursor);
				}
				if (linked !== root && !linked.startsWith(`${root}${sep}`)) {
					throw new Error("path escapes workspace through a symlink");
				}
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		cursor = dirname(cursor);
	}
	return target;
}

/** Where a symlink whose target is missing would land: follow it by hand,
 * through further missing links, to the real location of the target. */
async function resolveDanglingLink(link: string, depth = 0): Promise<string> {
	if (depth > 16) throw new Error("path escapes workspace through a symlink");
	const target = resolve(dirname(link), await readlink(link));
	const real = await realpathOfExistingPart(target);
	const metadata = await lstat(real).catch(() => undefined);
	if (metadata?.isSymbolicLink()) return resolveDanglingLink(real, depth + 1);
	return real;
}

export class TaskGraph {
	private readonly tasks = new Map<string, DelegationContract>();
	private readonly completed = new Set<string>();

	add(contract: DelegationContract): void {
		if (this.tasks.has(contract.id))
			throw new Error(`duplicate task: ${contract.id}`);
		this.tasks.set(contract.id, contract);
		this.assertAcyclic();
	}

	markCompleted(id: string): void {
		if (!this.tasks.has(id)) throw new Error(`unknown task: ${id}`);
		this.completed.add(id);
	}

	ready(): DelegationContract[] {
		return [...this.tasks.values()].filter(
			(task) =>
				!this.completed.has(task.id) &&
				task.dependsOn.every((id) => this.completed.has(id)),
		);
	}

	private assertAcyclic(): void {
		const visiting = new Set<string>();
		const visited = new Set<string>();
		const visit = (id: string): void => {
			if (visiting.has(id)) throw new Error("task graph contains a cycle");
			if (visited.has(id)) return;
			visiting.add(id);
			for (const dependency of this.tasks.get(id)?.dependsOn ?? []) {
				if (this.tasks.has(dependency)) visit(dependency);
			}
			visiting.delete(id);
			visited.add(id);
		};
		for (const id of this.tasks.keys()) visit(id);
	}
}

export type ModelEvaluation = {
	model: string;
	language: string;
	task: string;
	quality: number;
	costPerMillionTokens: number;
	latencyMs: number;
	residency: string;
	supportsStreaming?: boolean;
	supportsTools?: boolean;
	successRate?: number;
	acceptanceRate?: number;
	samples?: number;
};

export function routeModel(
	evaluations: ModelEvaluation[],
	requirement: {
		language: string;
		task: string;
		allowedResidencies: string[];
		maxCostPerMillionTokens: number;
		requireStreaming?: boolean;
		requireTools?: boolean;
	},
): ModelEvaluation | undefined {
	return evaluations
		.filter(
			(result) =>
				result.language === requirement.language &&
				result.task === requirement.task &&
				requirement.allowedResidencies.includes(result.residency) &&
				result.costPerMillionTokens <= requirement.maxCostPerMillionTokens &&
				(!requirement.requireStreaming || result.supportsStreaming !== false) &&
				(!requirement.requireTools || result.supportsTools !== false),
		)
		.sort(
			(a, b) =>
				modelScore(b) - modelScore(a) ||
				a.latencyMs - b.latencyMs ||
				a.costPerMillionTokens - b.costPerMillionTokens,
		)[0];
}

function modelScore(evaluation: ModelEvaluation): number {
	const confidence = Math.min(1, (evaluation.samples ?? 0) / 20);
	const observed =
		(evaluation.successRate ?? evaluation.quality) * 0.65 +
		(evaluation.acceptanceRate ?? evaluation.quality) * 0.35;
	const quality = evaluation.quality * (1 - confidence) + observed * confidence;
	return (
		quality * 100 -
		Math.log1p(evaluation.latencyMs) * 0.5 -
		evaluation.costPerMillionTokens * 0.05
	);
}

export class ModelRouter {
	private readonly evaluations = new Map<string, ModelEvaluation>();

	register(evaluation: ModelEvaluation): void {
		this.evaluations.set(this.key(evaluation), { ...evaluation });
	}

	record(
		model: string,
		language: string,
		task: string,
		observation: {
			latencyMs: number;
			succeeded: boolean;
			accepted?: boolean;
		},
	): void {
		const key = `${model}\0${language}\0${task}`;
		const current = this.evaluations.get(key);
		if (!current) return;
		const samples = (current.samples ?? 0) + 1;
		const previousSamples = samples - 1;
		current.latencyMs =
			(current.latencyMs * previousSamples + observation.latencyMs) / samples;
		current.successRate =
			((current.successRate ?? current.quality) * previousSamples +
				Number(observation.succeeded)) /
			samples;
		if (observation.accepted !== undefined) {
			current.acceptanceRate =
				((current.acceptanceRate ?? current.quality) * previousSamples +
					Number(observation.accepted)) /
				samples;
		}
		current.samples = samples;
	}

	select(
		requirement: Parameters<typeof routeModel>[1],
	): ModelEvaluation | undefined {
		return routeModel([...this.evaluations.values()], requirement);
	}

	snapshot(): ModelEvaluation[] {
		return [...this.evaluations.values()].map((evaluation) => ({
			...evaluation,
		}));
	}

	private key(evaluation: ModelEvaluation): string {
		return `${evaluation.model}\0${evaluation.language}\0${evaluation.task}`;
	}
}

export async function buildContextManifest(
	workspaceRoot: string,
	maxFiles = 100,
): Promise<ContextManifestItem[]> {
	const items: ContextManifestItem[] = [];
	const walk = async (directory: string): Promise<void> => {
		for (const entry of await readdir(directory, { withFileTypes: true })) {
			if (
				items.length >= maxFiles ||
				[".git", "node_modules", "dist", "build"].includes(entry.name)
			)
				continue;
			const absolute = resolve(directory, entry.name);
			if (entry.isDirectory()) await walk(absolute);
			else if (entry.isFile()) {
				const metadata = await stat(absolute);
				items.push({
					path: relative(workspaceRoot, absolute),
					reason: "workspace-index",
					freshness: metadata.mtime.toISOString(),
					sensitivity: /(?:secret|credential|\.env)/i.test(entry.name)
						? "sensitive"
						: "normal",
					estimatedTokens: Math.ceil(metadata.size / 4),
				});
			}
		}
	};
	await walk(workspaceRoot);
	return items;
}

export function evidenceDigest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function diffText(path: string, before: string, after: string): string {
	if (before === after) return "";
	// A new file as git shows it: nothing removed, and no blank line for the
	// newline it ends with.
	if (before === "") {
		const added = after.replace(/\r\n/g, "\n");
		const ended = added.endsWith("\n");
		const lines = (ended ? added.slice(0, -1) : added).split("\n");
		return `--- a/${path}\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines
			.map((line) => `+${line}`)
			.join("\n")}\n${ended ? "" : "\\ No newline at end of file\n"}`;
	}
	const oldLines = before.replace(/\r\n/g, "\n").split("\n");
	const newLines = after.replace(/\r\n/g, "\n").split("\n");
	const operations = lineDiff(oldLines, newLines);
	const contextLines = 3;
	const changed = operations
		.map((operation, index) => (operation.kind === "context" ? -1 : index))
		.filter((index) => index >= 0);
	const ranges: Array<{ start: number; end: number }> = [];
	for (const index of changed) {
		const start = Math.max(0, index - contextLines);
		const end = Math.min(operations.length, index + contextLines + 1);
		const previous = ranges.at(-1);
		if (previous && start <= previous.end)
			previous.end = Math.max(previous.end, end);
		else ranges.push({ start, end });
	}
	const hunks = ranges.map(({ start, end }) => {
		const preceding = operations.slice(0, start);
		const body = operations.slice(start, end);
		const oldStart =
			preceding.filter((operation) => operation.kind !== "add").length + 1;
		const newStart =
			preceding.filter((operation) => operation.kind !== "delete").length + 1;
		const oldCount = body.filter(
			(operation) => operation.kind !== "add",
		).length;
		const newCount = body.filter(
			(operation) => operation.kind !== "delete",
		).length;
		const lines = body.map((operation) => {
			const prefix =
				operation.kind === "add"
					? "+"
					: operation.kind === "delete"
						? "-"
						: " ";
			return `${prefix}${operation.line}`;
		});
		return `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@\n${lines.join("\n")}`;
	});
	return `--- a/${path}\n+++ b/${path}\n${hunks.join("\n")}\n`;
}

type LineDiffOperation = {
	kind: "context" | "add" | "delete";
	line: string;
};

// Myers' shortest-edit-path algorithm keeps full-file writes readable without
// quadratic memory. The resulting operations are grouped into ordinary
// three-line-context unified hunks by diffText() above.
function lineDiff(oldLines: string[], newLines: string[]): LineDiffOperation[] {
	const oldLength = oldLines.length;
	const newLength = newLines.length;
	const trace: Array<Map<number, number>> = [];
	const furthest = new Map<number, number>([[1, 0]]);
	const value = (map: Map<number, number>, diagonal: number) =>
		map.get(diagonal) ?? Number.NEGATIVE_INFINITY;

	for (let distance = 0; distance <= oldLength + newLength; distance++) {
		trace.push(new Map(furthest));
		for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
			let oldIndex: number;
			if (
				diagonal === -distance ||
				(diagonal !== distance &&
					value(furthest, diagonal - 1) < value(furthest, diagonal + 1))
			) {
				oldIndex = value(furthest, diagonal + 1);
			} else {
				oldIndex = value(furthest, diagonal - 1) + 1;
			}
			if (!Number.isFinite(oldIndex)) oldIndex = 0;
			let newIndex = oldIndex - diagonal;
			while (
				oldIndex < oldLength &&
				newIndex < newLength &&
				oldLines[oldIndex] === newLines[newIndex]
			) {
				oldIndex++;
				newIndex++;
			}
			furthest.set(diagonal, oldIndex);
			if (oldIndex >= oldLength && newIndex >= newLength) {
				return backtrackLineDiff(trace, oldLines, newLines);
			}
		}
	}
	return [];
}

function backtrackLineDiff(
	trace: Array<Map<number, number>>,
	oldLines: string[],
	newLines: string[],
): LineDiffOperation[] {
	let oldIndex = oldLines.length;
	let newIndex = newLines.length;
	const reversed: LineDiffOperation[] = [];
	const value = (map: Map<number, number>, diagonal: number) =>
		map.get(diagonal) ?? Number.NEGATIVE_INFINITY;

	for (let distance = trace.length - 1; distance >= 0; distance--) {
		const furthest = trace[distance]!;
		const diagonal = oldIndex - newIndex;
		const previousDiagonal =
			diagonal === -distance ||
			(diagonal !== distance &&
				value(furthest, diagonal - 1) < value(furthest, diagonal + 1))
				? diagonal + 1
				: diagonal - 1;
		const previousOld = Math.max(0, value(furthest, previousDiagonal));
		const previousNew = previousOld - previousDiagonal;
		while (oldIndex > previousOld && newIndex > previousNew) {
			reversed.push({ kind: "context", line: oldLines[oldIndex - 1] ?? "" });
			oldIndex--;
			newIndex--;
		}
		if (distance === 0) break;
		if (oldIndex === previousOld) {
			reversed.push({ kind: "add", line: newLines[newIndex - 1] ?? "" });
			newIndex--;
		} else {
			reversed.push({ kind: "delete", line: oldLines[oldIndex - 1] ?? "" });
			oldIndex--;
		}
	}
	return reversed.reverse();
}

export type Evidence = {
	criterion: string;
	kind: "test" | "inspection" | "diff" | "log" | "review";
	artifact: string;
	digest: string;
	recordedAt: string;
};

export class EvidenceLedger {
	private readonly entries: Evidence[] = [];

	record(
		criterion: string,
		kind: Evidence["kind"],
		artifact: string,
	): Evidence {
		const evidence = {
			criterion,
			kind,
			artifact,
			digest: evidenceDigest({ criterion, kind, artifact }),
			recordedAt: new Date().toISOString(),
		};
		this.entries.push(evidence);
		return evidence;
	}

	verify(criteria: string[]): { complete: boolean; missing: string[] } {
		const covered = new Set(this.entries.map((entry) => entry.criterion));
		const missing = criteria.filter((criterion) => !covered.has(criterion));
		return { complete: missing.length === 0, missing };
	}

	export(): readonly Evidence[] {
		return this.entries;
	}
}

export type IntegrationTestEvidence = {
	command: string;
	status: "passed" | "failed" | "not-run";
	summary?: string;
	recordedAt: string;
};

export type WorktreeIntegrationProposal = {
	id: string;
	worktreePath: string;
	branch?: string;
	baseCommit: string;
	headCommit: string;
	targetHead: string;
	targetStateDigest: string;
	changedFiles: string[];
	patch: string;
	commits: Array<{ sha: string; subject: string }>;
	testEvidence: IntegrationTestEvidence[];
	conflicts: string[];
	hasUncommittedChanges: boolean;
	createdAt: string;
	digest: string;
};

export type WorktreeIntegrationDecision =
	| "inspect"
	| "apply-working-tree"
	| "cherry-pick"
	| "keep-branch"
	| "open-separately"
	| "discard";

export type WorktreeIntegrationResult = {
	decision: WorktreeIntegrationDecision;
	changed: boolean;
	checkpointId?: string;
	checkpointRef?: string;
	path?: string;
	proposal?: WorktreeIntegrationProposal;
};

/** Keeps HitchQuill's own files (`.hitchquill/`) out of every git repository's
 * status: a `.gitignore` of `*` inside the folder ignores the folder and
 * itself, so no tracked file is edited. Only a git checkout gets one, and an
 * existing `.gitignore` is left alone. */
export async function ensureHitchQuillIgnored(
	repository: string,
): Promise<void> {
	try {
		await stat(join(repository, ".git"));
		const directory = join(repository, ".hitchquill");
		await mkdir(directory, { recursive: true });
		await writeFile(join(directory, ".gitignore"), "*\n", { flag: "wx" });
	} catch {
		// Not a checkout, already ignored, or read-only: nothing to do.
	}
}

export type WorktreeInfo = {
	path: string;
	head?: string;
	branch?: string;
	bare: boolean;
	inUse: boolean;
	dirty: boolean;
	ahead: number;
	behind: number;
};

export type WorktreeRenameOptions = {
	baseCommit: string;
	/** Caller must reject sessions with active runs, prior commands or ownership elsewhere. */
	canRename: boolean | (() => boolean | Promise<boolean>);
};

const STOPWORDS = new Set([
	"a",
	"an",
	"and",
	"at",
	"by",
	"for",
	"from",
	"in",
	"into",
	"of",
	"on",
	"the",
	"to",
	"with",
	"usage",
	"use",
	"please",
	"my",
	"our",
]);
const MAX_WORKTREE_SLUG_LENGTH = 48;

/** Sanitize a user-supplied name or a prompt fragment into a safe directory slug. */
export function sanitizeWorktreeSlug(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, MAX_WORKTREE_SLUG_LENGTH)
		.replace(/-+$/g, "");
}

/** Name once from the issue and task; keep a short task-only fallback. */
export function worktreeSlugFromPrompt(prompt: string): string {
	const issue = prompt.match(/\b([a-z][a-z0-9]+-\d+)\b/i);
	if (issue) {
		const task =
			(prompt.split(/\r?\n/)[0] ?? "")
				.replace(/https?:\/\/\S+/gi, " ")
				.replace(/\b[a-z][a-z0-9]+-\d+\b/gi, " ")
				.toLowerCase()
				.match(/[a-z0-9]+/g) ?? [];
		return sanitizeWorktreeSlug(
			[
				issue[1],
				...task.filter((word) => !STOPWORDS.has(word)).slice(0, 5),
			].join("-"),
		);
	}
	const mr = prompt.match(/(?:\b(?:merge request|mr)\s*!?#|!)(\d+)\b/i);
	if (mr) return `mr-${mr[1]}`;
	const words = prompt.toLowerCase().match(/[a-z0-9]+/g) ?? [];
	return (
		sanitizeWorktreeSlug(
			words
				.filter((word) => !STOPWORDS.has(word))
				.slice(0, 5)
				.join("-"),
		) || "chat"
	);
}

export class WorktreeManager {
	constructor(
		private readonly repository: string,
		private readonly branchPrefix = "hitchquill/",
	) {
		if (!branchPrefix || !/^[a-zA-Z0-9/_-]+\/$/.test(branchPrefix))
			throw new Error("invalid worktree branch prefix");
	}

	/** Reserve a collision-free slug/branch for a prompt or explicit name. */
	async suggestName(
		prompt: string,
		worktreeName?: string,
	): Promise<{ slug: string; branch: string }> {
		const slug =
			worktreeName === undefined
				? worktreeSlugFromPrompt(prompt)
				: sanitizeWorktreeSlug(worktreeName);
		if (!slug) throw new Error("invalid worktree name");
		const repository = await realpath(this.repository);
		for (let suffix = 1; suffix < 10_000; suffix++) {
			const candidate =
				suffix === 1
					? slug
					: `${slug.slice(0, MAX_WORKTREE_SLUG_LENGTH - String(suffix).length - 1)}-${suffix}`;
			const branch = `${this.branchPrefix}${candidate}`;
			const exists = await captureResult(
				"git",
				["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
				repository,
			);
			if (
				exists.code !== 0 &&
				!(await this.pathExists(
					resolve(repository, ".hitchquill", "worktrees", candidate),
				))
			)
				return { slug: candidate, branch };
		}
		throw new Error("no available worktree name");
	}

	/** Existing create(taskId, base) callers retain the same path and branch. */
	async create(
		taskId: string,
		base = "HEAD",
		branchName?: string,
	): Promise<string> {
		return this.registerWorktree(taskId, base, branchName, false);
	}

	private async registerWorktree(
		taskId: string,
		base: string,
		branchName: string | undefined,
		deferCheckout: boolean,
	): Promise<string> {
		if (!/^[a-zA-Z0-9._-]+$/.test(taskId) || taskId === "." || taskId === "..")
			throw new Error("invalid worktree task id");
		const repository = await realpath(this.repository);
		const branch = branchName ?? `${this.branchPrefix}${taskId}`;
		if (
			!branch.startsWith(this.branchPrefix) ||
			!/^[a-zA-Z0-9/._-]+$/.test(branch) ||
			!branch.slice(this.branchPrefix.length) ||
			branch.includes("..") ||
			branch.endsWith(".") ||
			branch.endsWith(".lock") ||
			branch.includes("//")
		)
			throw new Error("invalid worktree branch name");
		const path = resolve(repository, ".hitchquill", "worktrees", taskId);
		if (await this.pathExists(path))
			throw new Error("worktree path already exists");
		await mkdir(dirname(path), { recursive: true });
		const freeBranch = await this.freeBranchName(repository, branch, base);
		await run(
			"git",
			[
				"-c",
				"checkout.workers=4",
				"worktree",
				"add",
				...(deferCheckout ? ["--no-checkout"] : []),
				"-b",
				freeBranch,
				path,
				base,
			],
			repository,
		);
		return realpath(path);
	}

	/** Create the registered worktree and its complete index, then materialize
	 * guidance before exposing it to a model. Remaining files can be checked out
	 * concurrently with model thinking; callers MUST await completeCheckout()
	 * before tools/custom harnesses or successful run completion. */
	async prepare(
		taskId: string,
		base = "HEAD",
		branchName?: string,
	): Promise<{ path: string; files: string[] }> {
		const path = await this.registerWorktree(taskId, base, branchName, true);
		await run("git", ["read-tree", "HEAD"], path);
		const tree = await capture("git", ["ls-tree", "-r", "-z", "HEAD"], path);
		const entries = new Map(
			tree
				.split("\0")
				.filter(Boolean)
				.map((line) => {
					const tab = line.indexOf("\t");
					return [line.slice(tab + 1), line.slice(0, tab).split(" ")[0]];
				}),
		);
		const files = [...entries.keys()];
		const initial = new Set(
			files.filter(
				(file) =>
					/\.(?:md|mdc)$/i.test(file) ||
					/(?:^|\/)\.cursorrules$/.test(file) ||
					/^(?:\.hitchquill|\.cursor|\.claude|\.agents|\.github)(?:\/|$)/.test(
						file,
					),
			),
		);
		const policyLinks = new Set(
			[...initial].filter((file) => entries.get(file) === "120000"),
		);
		// Directory aliases can lead to nested guidance even when the alias
		// itself has no instruction extension (for example .github -> config).
		for (const file of files)
			if (entries.get(file) === "120000") initial.add(file);
		const links = new Map<string, string>();
		const linkTarget = async (file: string) => {
			let link = links.get(file);
			if (link === undefined) {
				link = await capture("git", ["show", `HEAD:${file}`], path);
				links.set(file, link);
			}
			return link;
		};
		const resolveTrackedPath = async (
			name: string,
			allowDirectory = false,
		): Promise<string | undefined> => {
			let candidate = name;
			for (let depth = 0; depth < 64; depth++) {
				const parts = candidate.split("/");
				let changed = false;
				for (let n = 1; n <= parts.length; n++) {
					const prefix = parts.slice(0, n).join("/");
					if (entries.get(prefix) !== "120000") continue;
					candidate = relative(
						path,
						resolve(
							path,
							dirname(prefix),
							await linkTarget(prefix),
							...parts.slice(n),
						),
					);
					if (candidate.startsWith(`..${sep}`) || isAbsolute(candidate))
						return undefined;
					changed = true;
					break;
				}
				if (!changed)
					return entries.has(candidate) ||
						(allowDirectory &&
							files.some(
								(file) => !candidate || file.startsWith(`${candidate}/`),
							))
						? candidate
						: undefined;
			}
			return undefined;
		};
		const expandPolicyLinks = async () => {
			for (const file of policyLinks) {
				const logical = relative(
					path,
					resolve(path, dirname(file), await linkTarget(file)),
				);
				if (logical.startsWith(`..${sep}`) || isAbsolute(logical)) continue;
				const target = await resolveTrackedPath(logical, true);
				if (target === undefined) continue;
				for (const candidate of files)
					if (
						candidate === target ||
						(target && candidate.startsWith(`${target}/`))
					) {
						initial.add(candidate);
						if (entries.get(candidate) === "120000") policyLinks.add(candidate);
					}
			}
		};
		await expandPolicyLinks();
		if (initial.size) await this.checkoutFiles(path, [...initial]);
		const manifestTarget = await resolveTrackedPath(
			".hitchquill/knowledge.json",
		);
		if (manifestTarget && !initial.has(manifestTarget)) {
			await this.checkoutFiles(path, [manifestTarget]);
			initial.add(manifestTarget);
		}
		const materialized = new Set(initial);
		// Read the canonical, already restored manifest so directory/file
		// symlink manifests obey exactly the normal knowledge-loader boundary.
		try {
			const manifestPath = await realpath(
				resolve(path, ".hitchquill/knowledge.json"),
			);
			const inside = relative(path, manifestPath);
			if (
				inside &&
				!inside.startsWith(`..${sep}`) &&
				!isAbsolute(inside) &&
				(await stat(manifestPath)).size <= 32_000
			) {
				const manifest: unknown = JSON.parse(
					await readFile(manifestPath, "utf8"),
				);
				if (Array.isArray(manifest))
					for (const item of manifest) {
						if (
							!item ||
							typeof item.path !== "string" ||
							isAbsolute(item.path) ||
							item.path.split(/[\\/]/).includes("..")
						)
							continue;
						const candidate = await resolveTrackedPath(item.path);
						if (candidate) initial.add(candidate);
					}
			}
		} catch {
			/* Missing or malformed optional knowledge is handled by its normal loader. */
		}
		await this.checkoutFiles(
			path,
			[...initial].filter((file) => !materialized.has(file)),
		);
		const remaining = files.filter((file) => !initial.has(file));
		await writeFile(await this.checkoutMarker(path), JSON.stringify(remaining));
		return { path, files };
	}

	/** A durable marker makes an interrupted preparation resumable after the
	 * daemon restarts. It lives in Git metadata, outside the agent's files. */
	async pendingCheckout(
		path: string,
	): Promise<{ files: string[] } | undefined> {
		let target: string;
		try {
			target = await this.managedPath(path);
		} catch (error) {
			// Git can retain registrations after a checkout is moved or deleted.
			// An absent directory is not evidence of an interrupted checkout.
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
		let text: string;
		try {
			text = await readFile(await this.checkoutMarker(target), "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
		const remaining: unknown = JSON.parse(text);
		if (
			!Array.isArray(remaining) ||
			remaining.some(
				(file) =>
					typeof file !== "string" ||
					isAbsolute(file) ||
					file.split(/[\\/]/).includes("..") ||
					file.includes("\0"),
			)
		)
			throw new Error("invalid pending worktree checkout");
		const files = nullDelimited(
			await capture("git", ["ls-files", "-z"], target),
		);
		return { files };
	}

	async completeCheckout(path: string, signal?: AbortSignal): Promise<void> {
		const target = await this.managedPath(path);
		const marker = await this.checkoutMarker(target);
		let text: string;
		try {
			text = await readFile(marker, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		const remaining: unknown = JSON.parse(text);
		if (
			!Array.isArray(remaining) ||
			remaining.some(
				(file) =>
					typeof file !== "string" ||
					isAbsolute(file) ||
					file.split(/[\\/]/).includes("..") ||
					file.includes("\0"),
			)
		)
			throw new Error("invalid pending worktree checkout");
		await this.checkoutFiles(target, remaining, signal);
		await rm(marker, { force: true });
	}

	private async checkoutMarker(path: string): Promise<string> {
		const git = (await readFile(resolve(path, ".git"), "utf8")).trim();
		if (!git.startsWith("gitdir: "))
			throw new Error("managed worktree metadata is missing");
		return resolve(path, git.slice(8), "hitchquill-checkout-pending.json");
	}

	private async checkoutFiles(
		path: string,
		files: string[],
		signal?: AbortSignal,
	): Promise<void> {
		if (!files.length) return;
		const result = await captureResult(
			"git",
			["-c", "checkout.workers=4", "checkout-index", "-z", "--stdin"],
			path,
			`${files.join("\0")}\0`,
			signal,
		);
		// checkout-index deliberately preserves an already existing file. This
		// also protects a person's edit made while the rest of the tree loads.
		const conflictsOnly = result.stderr
			.trim()
			.split("\n")
			.every((line) => line.endsWith(" already exists, no checkout"));
		if (result.code !== 0 && !conflictsOnly)
			throw new Error(result.stderr || "worktree checkout failed");
	}

	/**
	 * The requested branch (`hitchquill/<id>` by default), unless an earlier worktree
	 * left it behind (removing a worktree did not remove its branch, so asking for
	 * the same name again failed with "branch already exists"). A leftover whose
	 * commits are all in `base` holds nothing and is deleted; one with work of its
	 * own is kept, and the new worktree gets the next free name (`<branch>-2`...).
	 */
	private async freeBranchName(
		repository: string,
		desired: string,
		base: string,
	): Promise<string> {
		const exists = async (name: string) =>
			(
				await captureResult(
					"git",
					["rev-parse", "--verify", "--quiet", `refs/heads/${name}`],
					repository,
				)
			).code === 0;
		for (let attempt = 1; attempt <= 50; attempt++) {
			const name = attempt === 1 ? desired : `${desired}-${attempt}`;
			if (!(await exists(name))) return name;
			const merged = await captureResult(
				"git",
				["merge-base", "--is-ancestor", name, base],
				repository,
			);
			if (merged.code === 0) {
				await run("git", ["branch", "-D", name], repository);
				return name;
			}
		}
		throw new Error(`too many leftover branches for worktree ${desired}`);
	}

	/**
	 * Removes a managed worktree and its managed (`hitchquill/...`) branch. The branch
	 * goes when it is merged (nothing is lost) or when `discard` says the work is
	 * to be thrown away; a branch with commits that were never merged is kept, so
	 * removing the folder never silently deletes someone's work. A worktree with
	 * staged, unstaged or untracked changes is refused unless `force` or `discard`
	 * says to throw them away.
	 */
	async remove(
		path: string,
		options: { discard?: boolean; force?: boolean } = {},
	): Promise<void> {
		const repository = await realpath(this.repository);
		const target = await this.managedPath(path);
		if (await this.pendingCheckout(target))
			throw new Error("worktree checkout is still preparing");
		if (
			!options.force &&
			!options.discard &&
			(
				await capture(
					"git",
					["status", "--porcelain=v1", "--untracked-files=all"],
					target,
				)
			).trim()
		)
			throw new Error(
				"worktree has uncommitted changes; pass force to discard them",
			);
		const branch = (
			await capture(
				"git",
				["symbolic-ref", "--quiet", "--short", "HEAD"],
				target,
			).catch(() => "")
		).trim();
		await run("git", ["worktree", "remove", "--force", target], repository);
		if (!branch.startsWith(this.branchPrefix)) return;
		const merged =
			(
				await captureResult(
					"git",
					["merge-base", "--is-ancestor", branch, "HEAD"],
					repository,
				)
			).code === 0;
		if (merged || options.discard)
			await captureResult("git", ["branch", "-D", branch], repository);
	}

	/**
	 * Removes the folders of finished task worktrees nobody is using: untouched
	 * for `olderThanMs`, not `inUse`, and with nothing uncommitted. A folder is
	 * only a checkout: remove() keeps a branch that holds unmerged commits, so
	 * no work is lost. A folder that is not a clean git worktree is left alone.
	 */
	async tidy(options: {
		olderThanMs: number;
		inUse?: (path: string) => boolean;
		now?: number;
	}): Promise<{ removed: string[]; kept: number }> {
		const repository = await realpath(this.repository);
		const root = resolve(repository, ".hitchquill", "worktrees");
		let names: string[];
		try {
			names = await readdir(root);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT")
				return { removed: [], kept: 0 };
			throw error;
		}
		const now = options.now ?? Date.now();
		const removed: string[] = [];
		let kept = 0;
		for (const name of names) {
			const folder = join(root, name);
			const info = await stat(folder).catch(() => undefined);
			if (!info?.isDirectory()) continue;
			const real = await realpath(folder).catch(() => folder);
			if (
				now - info.mtimeMs < options.olderThanMs ||
				options.inUse?.(real) === true
			) {
				kept++;
				continue;
			}
			const status = await captureResult(
				"git",
				["status", "--porcelain=v1"],
				real,
			);
			if (
				status.code !== 0 ||
				status.stdout.trim() ||
				options.inUse?.(real) === true
			) {
				kept++;
				continue;
			}
			try {
				await this.remove(real);
				removed.push(real);
			} catch {
				kept++;
			}
		}
		return { removed, kept };
	}

	/**
	 * Saves whatever a managed worktree holds (changed and new files) as one
	 * commit on its own branch, so stopping the work never loses it. Does nothing
	 * when the worktree is clean.
	 */
	async commitAll(
		path: string,
		message: string,
	): Promise<{ branch?: string; commit: string; committed: boolean }> {
		const target = await this.managedPath(path);
		const branch =
			(
				await capture(
					"git",
					["symbolic-ref", "--quiet", "--short", "HEAD"],
					target,
				).catch(() => "")
			).trim() || undefined;
		const status = await capture(
			"git",
			["status", "--porcelain=v1", "--untracked-files=all"],
			target,
		);
		let committed = false;
		if (status.trim()) {
			await capture("git", ["add", "-A"], target);
			const identity = (
				await captureResult("git", ["config", "user.email"], target)
			).stdout.trim()
				? []
				: [
						"-c",
						"user.name=HitchQuill",
						"-c",
						"user.email=hitchquill@localhost",
					];
			await capture(
				"git",
				[
					...identity,
					"-c",
					"commit.gpgsign=false",
					"commit",
					"--no-verify",
					"-m",
					message,
				],
				target,
			);
			committed = true;
		}
		const commit = (await capture("git", ["rev-parse", "HEAD"], target)).trim();
		return { ...(branch ? { branch } : {}), commit, committed };
	}

	/** Rename an unused, unadvanced managed worktree without discarding changes. */
	async rename(
		path: string,
		name: string,
		options: WorktreeRenameOptions,
	): Promise<string> {
		const repository = await realpath(this.repository);
		const target = await this.managedPath(path);
		if (await this.pendingCheckout(target))
			throw new Error("worktree checkout is still preparing");
		if (!options?.baseCommit) throw new Error("rename requires a base commit");
		const listed = await capture(
			"git",
			["worktree", "list", "--porcelain"],
			repository,
		);
		if (
			!listed
				.split(/\n\n+/)
				.some((entry) => entry.startsWith(`worktree ${target}\n`))
		)
			throw new Error("worktree is not registered");
		if (
			options.canRename !== true &&
			(typeof options.canRename !== "function" || !(await options.canRename()))
		)
			throw new Error("worktree is in use or has had commands run");
		const oldBranch = (
			await capture(
				"git",
				["symbolic-ref", "--quiet", "--short", "HEAD"],
				target,
			)
		).trim();
		if (!oldBranch.startsWith(this.branchPrefix))
			throw new Error("worktree branch is not managed");
		const head = (await capture("git", ["rev-parse", "HEAD"], target)).trim();
		const base = (
			await capture("git", ["rev-parse", options.baseCommit], repository)
		).trim();
		if (head !== base)
			throw new Error("cannot rename worktree with commits beyond the base");
		const slug = sanitizeWorktreeSlug(name);
		if (!slug) throw new Error("invalid worktree name");
		const newBranch = `${this.branchPrefix}${slug}`;
		const destination = resolve(repository, ".hitchquill", "worktrees", slug);
		if (newBranch === oldBranch && destination === target) return target;
		if (
			(await this.pathExists(destination)) ||
			(
				await captureResult(
					"git",
					["show-ref", "--verify", "--quiet", `refs/heads/${newBranch}`],
					repository,
				)
			).code === 0
		)
			throw new Error("worktree name or branch already exists");
		await run("git", ["worktree", "move", target, destination], repository);
		try {
			await run("git", ["branch", "-m", oldBranch, newBranch], repository);
		} catch (error) {
			await run("git", ["worktree", "move", destination, target], repository);
			throw error;
		}
		return realpath(destination);
	}

	private async pathExists(path: string): Promise<boolean> {
		try {
			await lstat(path);
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
			throw error;
		}
	}

	/** Resolve a ref to a commit SHA in the main repository. */
	async resolveRef(ref: string): Promise<string> {
		const repository = await realpath(this.repository);
		return (await capture("git", ["rev-parse", ref], repository)).trim();
	}

	/**
	 * Build a side-effect-free review artifact for an isolated child. This does
	 * not commit the child, touch the target index, or apply any files.
	 */
	async proposeIntegration(
		path: string,
		baseCommit: string,
		testEvidence: IntegrationTestEvidence[] = [],
	): Promise<WorktreeIntegrationProposal> {
		const repository = await realpath(this.repository);
		const target = await this.managedPath(path);
		await capture(
			"git",
			["merge-base", "--is-ancestor", baseCommit, "HEAD"],
			target,
		);
		const head = (await capture("git", ["rev-parse", "HEAD"], target)).trim();
		let patch = await capture("git", ["diff", "--binary", baseCommit], target);
		const untracked = nullDelimited(
			await capture(
				"git",
				["ls-files", "--others", "--exclude-standard", "-z"],
				target,
			),
		);
		for (const file of untracked) {
			const addition = await captureResult(
				"git",
				["diff", "--binary", "--no-index", "--", "/dev/null", file],
				target,
			);
			if (addition.code !== 1 && addition.code !== 0)
				throw new Error(
					`could not create patch for ${file}: ${addition.stderr}`,
				);
			patch += addition.stdout;
		}
		const changedFiles = [
			...nullDelimited(
				await capture("git", ["diff", "--name-only", "-z", baseCommit], target),
			),
			...untracked,
		].filter((file, index, files) => files.indexOf(file) === index);
		const commits = (
			await capture(
				"git",
				["log", "--format=%H%x00%s", "-z", `${baseCommit}..HEAD`],
				target,
			)
		)
			.split("\0")
			.filter(Boolean)
			.reduce<Array<{ sha: string; subject: string }>>(
				(items, value, index, all) => {
					if (index % 2 === 0)
						items.push({ sha: value, subject: all[index + 1] ?? "" });
					return items;
				},
				[],
			);
		const branchValue = (
			await capture(
				"git",
				["symbolic-ref", "--quiet", "--short", "HEAD"],
				target,
			).catch(() => "")
		).trim();
		const targetHead = (
			await capture("git", ["rev-parse", "HEAD"], repository)
		).trim();
		const targetStateDigest = await repositoryStateDigest(repository);
		const conflicts: string[] = [];
		if (patch.trim()) {
			const check = await captureResult(
				"git",
				["apply", "--check", "--3way", "--whitespace=nowarn", "-"],
				repository,
				patch,
			);
			if (check.code !== 0)
				conflicts.push(check.stderr.trim() || "patch does not apply cleanly");
		}
		const protectedChanges = changedFiles.filter(
			(path) =>
				path === ".env" ||
				path === ".hitchquill" ||
				path.startsWith(".hitchquill/"),
		);
		if (protectedChanges.length)
			conflicts.push(
				`proposal changes protected paths: ${protectedChanges.join(", ")}`,
			);
		const hasUncommittedChanges =
			(await capture("git", ["status", "--porcelain=v1"], target)).trim()
				.length > 0;
		const core = {
			id: randomUUID(),
			worktreePath: target,
			branch: branchValue || undefined,
			baseCommit,
			headCommit: head,
			targetHead,
			targetStateDigest,
			changedFiles,
			patch,
			commits,
			testEvidence: structuredClone(testEvidence),
			conflicts,
			hasUncommittedChanges,
			createdAt: new Date().toISOString(),
		};
		return { ...core, digest: evidenceDigest(core) };
	}

	/**
	 * Apply an explicit integration decision. Applying a patch validates the
	 * target snapshot, creates a checkpoint, and restores both files and index
	 * if Git reports any failure. Git hooks are never bypassed.
	 */
	async decideIntegration(
		proposal: WorktreeIntegrationProposal,
		decision: WorktreeIntegrationDecision,
		options: { checkpoints?: CheckpointStore } = {},
	): Promise<WorktreeIntegrationResult> {
		const repository = await realpath(this.repository);
		await this.validateProposal(proposal);
		if (decision === "inspect")
			return { decision, changed: false, proposal: structuredClone(proposal) };
		if (decision === "keep-branch") return { decision, changed: false };
		if (decision === "open-separately")
			return { decision, changed: false, path: proposal.worktreePath };
		if (decision === "discard") {
			await this.remove(proposal.worktreePath, { force: true });
			return { decision, changed: true };
		}
		await this.assertTargetUnchanged(proposal, repository);
		if (proposal.conflicts.length)
			throw new Error(
				`integration proposal has conflicts: ${proposal.conflicts.join("; ")}`,
			);
		if (decision === "cherry-pick") {
			if (proposal.hasUncommittedChanges)
				throw new Error(
					"cannot cherry-pick a proposal with uncommitted child changes",
				);
			if (!proposal.commits.length) return { decision, changed: false };
			if ((await targetUserStatus(repository)).trim())
				throw new Error(
					"cherry-pick requires a clean target worktree and index",
				);
			const checkpointRef = `hitchquill/checkpoints/${proposal.id}`;
			await run(
				"git",
				["branch", checkpointRef, proposal.targetHead],
				repository,
			);
			try {
				await run(
					"git",
					["cherry-pick", ...proposal.commits.map((commit) => commit.sha)],
					repository,
				);
			} catch (error) {
				await captureResult("git", ["cherry-pick", "--abort"], repository);
				throw error;
			}
			return { decision, changed: true, checkpointRef };
		}
		if (!options.checkpoints)
			throw new Error("apply-working-tree requires a checkpoint store");
		if (proposal.patch.includes("GIT binary patch"))
			throw new Error("binary proposals must be integrated by cherry-pick");
		if (/^(?:old |new )?mode 120000$/m.test(proposal.patch))
			throw new Error(
				"symbolic-link proposals must be integrated by cherry-pick",
			);
		if (!proposal.patch.trim()) return { decision, changed: false };
		const checkpoint = await options.checkpoints.create(proposal.changedFiles);
		const indexPath = (
			await capture("git", ["rev-parse", "--git-path", "index"], repository)
		).trim();
		const absoluteIndex = resolve(repository, indexPath);
		const indexBackup = `${absoluteIndex}.${proposal.id}.hitchquill-backup`;
		let hadIndex = true;
		try {
			await copyFile(absoluteIndex, indexBackup);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			hadIndex = false;
		}
		try {
			await capture(
				"git",
				["apply", "--3way", "--whitespace=nowarn", "-"],
				repository,
				undefined,
				proposal.patch,
			);
			await restoreIndex(absoluteIndex, indexBackup, hadIndex);
			return {
				decision,
				changed: true,
				checkpointId: checkpoint.id,
			};
		} catch (error) {
			await options.checkpoints.restore(checkpoint);
			await restoreIndex(absoluteIndex, indexBackup, hadIndex);
			throw error;
		}
	}

	/** @deprecated Automatic merge-back is intentionally disabled. */
	async mergeBack(
		path: string,
		baseCommit: string,
	): Promise<{
		changed: boolean;
		conflict?: string;
		proposal: WorktreeIntegrationProposal;
	}> {
		const proposal = await this.proposeIntegration(path, baseCommit);
		return {
			changed: proposal.changedFiles.length > 0,
			conflict: proposal.changedFiles.length
				? "automatic worktree integration is disabled; review the integration proposal"
				: undefined,
			proposal,
		};
	}

	private async managedPath(path: string): Promise<string> {
		const repository = await realpath(this.repository);
		const root = resolve(repository, ".hitchquill", "worktrees");
		const target = await realpath(resolve(path));
		if (target === root || !target.startsWith(`${root}${sep}`))
			throw new Error("worktree path is outside managed worktrees");
		return target;
	}

	private async validateProposal(
		proposal: WorktreeIntegrationProposal,
	): Promise<void> {
		await this.managedPath(proposal.worktreePath);
		const { digest: _digest, ...core } = proposal;
		if (evidenceDigest(core) !== proposal.digest)
			throw new Error("integration proposal failed integrity validation");
	}

	private async assertTargetUnchanged(
		proposal: WorktreeIntegrationProposal,
		repository: string,
	): Promise<void> {
		const head = (
			await capture("git", ["rev-parse", "HEAD"], repository)
		).trim();
		if (head !== proposal.targetHead)
			throw new Error("stale integration proposal: target HEAD changed");
		if (
			(await repositoryStateDigest(repository)) !== proposal.targetStateDigest
		)
			throw new Error(
				"stale integration proposal: target worktree or index changed",
			);
	}

	/** Registration checks need only Git's registry, never a status scan of
	 * every checkout. A missing or large unrelated checkout must not delay a
	 * chat starting in a different worktree. */
	async registered(): Promise<
		Array<Pick<WorktreeInfo, "path" | "head" | "branch" | "bare">>
	> {
		const repository = await realpath(this.repository);
		const output = await capture(
			"git",
			["worktree", "list", "--porcelain"],
			repository,
		);
		return output
			.trim()
			.split(/\n\n+/)
			.filter(Boolean)
			.map((block) => {
				const fields = Object.fromEntries(
					block.split("\n").map((line) => {
						const [key, ...value] = line.split(" ");
						return [key, value.join(" ")];
					}),
				);
				return {
					path: fields.worktree ?? "",
					head: fields.HEAD,
					branch: fields.branch?.replace(/^refs\/heads\//, ""),
					bare: "bare" in fields,
				};
			});
	}

	/** inUse is caller-owned state: pass active session worktree paths. */
	async list(
		options: { inUsePaths?: readonly string[]; baseRef?: string } = {},
	): Promise<WorktreeInfo[]> {
		const repository = await realpath(this.repository);
		const output = await capture(
			"git",
			["worktree", "list", "--porcelain"],
			repository,
		);
		const baseRef = options.baseRef ?? "HEAD";
		const baseCommit = (
			await capture("git", ["rev-parse", baseRef], repository)
		).trim();
		const used = new Set(
			options.inUsePaths?.map((path) => resolve(path)) ?? [],
		);
		return Promise.all(
			output
				.trim()
				.split(/\n\n+/)
				.filter(Boolean)
				.map(async (block) => {
					const fields = Object.fromEntries(
						block.split("\n").map((line) => {
							const [key, ...value] = line.split(" ");
							return [key, value.join(" ")];
						}),
					);
					const path = fields.worktree ?? "";
					const bare = "bare" in fields;
					const branch = fields.branch?.replace(/^refs\/heads\//, "");
					const dirty =
						!bare &&
						!fields.prunable &&
						(
							await capture(
								"git",
								["status", "--porcelain=v1", "--untracked-files=all"],
								path,
							)
						).trim().length > 0;
					let ahead = 0;
					let behind = 0;
					if (!bare && !fields.prunable) {
						const counts = (
							await capture(
								"git",
								["rev-list", "--left-right", "--count", `${baseCommit}...HEAD`],
								path,
							)
						)
							.trim()
							.split(/\s+/);
						behind = Number(counts[0] ?? 0);
						ahead = Number(counts[1] ?? 0);
					}
					return {
						path,
						head: fields.HEAD,
						branch,
						bare,
						inUse: used.has(resolve(path)),
						dirty,
						ahead,
						behind,
					};
				}),
		);
	}

	async status(
		path: string,
	): Promise<{ path: string; clean: boolean; output: string }> {
		const root = resolve(this.repository);
		const target = resolve(path);
		if (target !== root && !target.startsWith(`${root}${sep}`))
			throw new Error("worktree path is outside repository");
		const output = await capture("git", ["status", "--porcelain=v1"], target);
		return { path: target, clean: output.length === 0, output };
	}
}

export type ToolRequest =
	| {
			tool: "readFile";
			path: string;
			offset?: number;
			limit?: number;
			pages?: string;
	  }
	| {
			tool: "writeFile";
			path: string;
			content: string;
			expectedHash?: string;
	  }
	| {
			tool: "applyPatch";
			path: string;
			patch: string;
			expectedHash?: string;
	  }
	| {
			tool: "searchReplace";
			path: string;
			search: string;
			replace: string;
			replaceAll?: boolean;
			expectedHash?: string;
	  }
	| { tool: "editBatch"; edits: import("./editing.js").FileEdit[] }
	| {
			tool: "run";
			command: string;
			args: string[];
			cwd?: string;
			env?: Record<string, string>;
			timeoutMs?: number;
			outputCapBytes?: number;
			sandbox?: boolean | import("./command-policy.js").SandboxExecution;
			/** Start it, return at once and let it run on (see ToolProcessHooks). */
			background?: boolean;
	  };

/** Longest a command started in the background may run. */
export const BACKGROUND_COMMAND_MAX_MS = 60 * 60_000;

export type Approval = (
	request: ToolRequest,
	reason: string,
) => Promise<boolean>;

export type ToolProcessHooks = {
	onStart?: (
		manager: import("./process.js").ProcessManager,
		id: string,
	) => void;
	onChunk?: (chunk: import("./process.js").ProcessChunk) => void;
	onFinish?: (id: string) => void;
	/** A background command ended (it had already returned). */
	onBackgroundExit?: (
		id: string,
		result: import("./process.js").ProcessResult,
	) => void;
};

export class ToolRuntime {
	constructor(
		private readonly policy: Policy,
		private readonly approve: Approval,
		private readonly checkpoints: CheckpointStore,
		private readonly onCheckpoint?: (
			checkpoint: Checkpoint,
		) => void | Promise<void>,
		private readonly sandboxBackend?: import("./command-policy.js").CommandSandboxBackend,
		private readonly processHooks?: ToolProcessHooks,
	) {}

	async execute(request: ToolRequest, signal?: AbortSignal): Promise<string> {
		if (signal?.aborted) throw signal.reason ?? new Error("process cancelled");
		const effect: ToolEffect =
			request.tool === "readFile"
				? "read"
				: ["writeFile", "applyPatch", "searchReplace", "editBatch"].includes(
							request.tool,
						)
					? "write"
					: "execute";
		const path =
			request.tool === "run" || request.tool === "editBatch"
				? undefined
				: request.path;
		const decision = authorize(this.policy, { effect, path });
		if (decision.reason === "path is outside the workspace") {
			throw new Error(decision.reason);
		}
		if (!decision.allowed && !(await this.approve(request, decision.reason))) {
			throw new Error(`tool denied: ${decision.reason}`);
		}
		if (signal?.aborted) throw signal.reason ?? new Error("process cancelled");
		if (request.tool === "readFile") {
			const target = await secureWorkspacePath(
				this.policy.workspaceRoot,
				request.path,
			);
			return readFileWindow(
				target,
				{ offset: request.offset, limit: request.limit, pages: request.pages },
				request.path,
			);
		}
		if (
			request.tool === "writeFile" ||
			request.tool === "applyPatch" ||
			request.tool === "searchReplace" ||
			request.tool === "editBatch"
		) {
			const { AtomicEditManager } = await import("./editing.js");
			const edits =
				request.tool === "editBatch"
					? request.edits
					: [
							request.tool === "writeFile"
								? {
										kind: "writeFile" as const,
										path: request.path,
										content: request.content,
										expectedHash: request.expectedHash,
									}
								: request.tool === "applyPatch"
									? {
											kind: "applyPatch" as const,
											path: request.path,
											patch: request.patch,
											expectedHash: request.expectedHash,
										}
									: {
											kind: "searchReplace" as const,
											path: request.path,
											search: request.search,
											replace: request.replace,
											replaceAll: request.replaceAll,
											expectedHash: request.expectedHash,
										},
						];
			const manager = new AtomicEditManager(
				this.policy.workspaceRoot,
				this.checkpoints,
				async (id) => this.onCheckpoint?.(await this.checkpoints.get(id)),
			);
			return JSON.stringify(await manager.apply(edits));
		}
		const { ProcessManager } = await import("./process.js");
		const background = request.background === true;
		const manager = new ProcessManager({
			workspaceRoot: this.policy.workspaceRoot,
			allowedCommands: this.policy.allowedCommands,
			allowedCwds: this.policy.allowedCwds,
			allowedEnvironment: this.policy.allowedEnvironment,
			defaultTimeoutMs: background
				? BACKGROUND_COMMAND_MAX_MS
				: this.policy.commandTimeoutMs,
			...(background ? { maxTimeoutMs: BACKGROUND_COMMAND_MAX_MS } : {}),
			maxOutputBytes: this.policy.maxOutputBytes,
			sandboxBackend: this.sandboxBackend,
			sandboxNetworkHosts: this.policy.allowedHosts,
			onChunk: this.processHooks?.onChunk,
		});
		if (background) {
			if (signal?.aborted)
				throw signal.reason ?? new Error("process cancelled");
			const started = await manager.start({
				command: request.command,
				args: request.args,
				cwd: request.cwd,
				env: request.env,
				timeoutMs: request.timeoutMs,
				outputCapBytes: request.outputCapBytes,
				sandbox: request.sandbox,
			});
			// Nothing reads it: a command waiting on its terminal would hang.
			manager.endInput(started.id);
			this.processHooks?.onStart?.(manager, started.id);
			void started.result.then(
				(result) => this.processHooks?.onBackgroundExit?.(started.id, result),
				() => undefined,
			);
			return `Started in the background as process ${started.id}. Its output streams to the person as it runs. To wait for it, call wait_for with condition "process" and processId "${started.id}"; it gives up after ${Math.round((request.timeoutMs ?? BACKGROUND_COMMAND_MAX_MS) / 60_000)} min.`;
		}
		const abort = () => {
			for (const id of manager.list()) manager.cancel(id);
		};
		signal?.addEventListener("abort", abort, { once: true });
		let result: import("./process.js").ProcessResult;
		let active: Awaited<ReturnType<typeof manager.start>> | undefined;
		try {
			if (signal?.aborted)
				throw signal.reason ?? new Error("process cancelled");
			active = await manager.start({
				command: request.command,
				args: request.args,
				cwd: request.cwd,
				env: request.env,
				timeoutMs: request.timeoutMs,
				outputCapBytes: request.outputCapBytes,
				sandbox: request.sandbox,
			});
			if (signal?.aborted) manager.cancel(active.id);
			this.processHooks?.onStart?.(manager, active.id);
			result = await active.result;
		} catch (error) {
			if (active) manager.cancel(active.id);
			throw error;
		} finally {
			if (active) this.processHooks?.onFinish?.(active.id);
			signal?.removeEventListener("abort", abort);
		}
		if (signal?.aborted || result.cancelled)
			throw signal?.reason ?? new Error("process cancelled");
		if (result.timedOut)
			throw new Error(`process timed out: ${request.command}`);
		if (result.exitCode !== 0)
			throw new Error(
				failedCommandMessage(
					request.command,
					result.exitCode,
					result.stdout,
					result.stderr,
				),
			);
		return result.stdout;
	}
}

/**
 * What a failed command tells the model. Test runners, compilers and linters
 * print their findings on stdout, so reporting only stderr handed the model an
 * empty message and sent it hunting for the output with redirects.
 */
export function failedCommandMessage(
	command: string,
	code: number | null,
	stdout: string,
	stderr: string,
): string {
	const out = stdout.trim();
	const err = stderr.trim();
	return `${command} exited with ${code}: ${err}${err && out ? "\n" : ""}${out}`;
}

async function run(
	command: string,
	args: string[],
	cwd: string,
): Promise<void> {
	await capture(command, args, cwd);
}

function nullDelimited(value: string): string[] {
	return value.split("\0").filter(Boolean);
}

async function repositoryStateDigest(repository: string): Promise<string> {
	const pathspec = ["--", ".", ":(exclude).hitchquill"];
	const status = await capture(
		"git",
		["status", "--porcelain=v1", "-z", "--untracked-files=all", ...pathspec],
		repository,
	);
	const tracked = await capture(
		"git",
		["diff", "--binary", "HEAD", ...pathspec],
		repository,
	);
	const staged = await capture(
		"git",
		["diff", "--cached", "--binary", "HEAD", ...pathspec],
		repository,
	);
	const untracked = nullDelimited(
		await capture(
			"git",
			["ls-files", "--others", "--exclude-standard", "-z", ...pathspec],
			repository,
		),
	);
	const digest = createHash("sha256")
		.update(status)
		.update(tracked)
		.update(staged);
	for (const path of untracked.sort()) {
		const absolute = resolve(repository, path);
		const metadata = await lstat(absolute);
		digest.update(path).update("\0");
		if (metadata.isSymbolicLink()) digest.update(await readlink(absolute));
		else if (metadata.isFile()) digest.update(await readFile(absolute));
	}
	return digest.digest("hex");
}

async function targetUserStatus(repository: string): Promise<string> {
	return capture(
		"git",
		[
			"status",
			"--porcelain=v1",
			"--untracked-files=all",
			"--",
			".",
			":(exclude).hitchquill",
		],
		repository,
	);
}

async function restoreIndex(
	indexPath: string,
	backupPath: string,
	hadIndex: boolean,
): Promise<void> {
	if (hadIndex) await rename(backupPath, indexPath);
	else {
		await rm(indexPath, { force: true });
		await rm(backupPath, { force: true });
	}
}

/** git reads should not rewrite .git/index: Code's Git extension watches it
 * and flashes its sync icon on every change. */
function gitQuietEnv(command: string): NodeJS.ProcessEnv {
	return command === "git"
		? { ...process.env, GIT_OPTIONAL_LOCKS: "0" }
		: process.env;
}

async function captureResult(
	command: string,
	args: string[],
	cwd: string,
	input?: string,
	signal?: AbortSignal,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
	return new Promise((resolvePromise, reject) => {
		const child = spawn(command, args, {
			cwd,
			stdio: "pipe",
			shell: false,
			env: gitQuietEnv(command),
			signal,
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		let settled = false;
		let exitTimer: NodeJS.Timeout | undefined;
		const done = (error?: Error, code: number | null = null) => {
			if (settled) return;
			settled = true;
			clearTimeout(limit);
			if (exitTimer) clearTimeout(exitTimer);
			if (error) reject(error);
			else resolvePromise({ code, stdout, stderr });
		};
		// Worktree setup and checkout waits on these, and every command in
		// every chat waits on checkouts: a hook, LFS smudge or credential
		// prompt that hangs must not hold them for ever.
		const limit = setTimeout(() => {
			child.kill("SIGKILL");
			done(
				new Error(
					`${command} ${args[0] ?? ""} did not finish within ${Math.round(CAPTURE_TIMEOUT_MS / 60_000)} min`,
				),
			);
		}, CAPTURE_TIMEOUT_MS);
		limit.unref();
		child.on("error", (error) => done(error));
		child.stdin.on("error", (error) => done(error));
		// `close` waits for the output pipes, which a helper the command left
		// running can hold open; once it has exited, finish shortly after.
		child.on("exit", (code: number | null) => {
			exitTimer = setTimeout(() => done(undefined, code), 2_000);
			exitTimer.unref();
		});
		child.on("close", (code: number | null) => done(undefined, code));
		if (input !== undefined) child.stdin.write(input);
		child.stdin.end();
	});
}

/** Longest a git or helper command run through captureResult may take. */
const CAPTURE_TIMEOUT_MS = 10 * 60_000;

async function capture(
	command: string,
	args: string[],
	cwd: string,
	signal?: AbortSignal,
	input?: string,
): Promise<string> {
	return new Promise<string>((resolvePromise, reject) => {
		const child = spawn(command, args, {
			cwd,
			stdio: "pipe",
			shell: false,
			signal,
			env: gitQuietEnv(command),
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		child.on("error", reject);
		child.on("close", (code: number | null) => {
			if (code === 0) resolvePromise(stdout);
			else
				reject(new Error(failedCommandMessage(command, code, stdout, stderr)));
		});
		if (input !== undefined) child.stdin.write(input);
		child.stdin.end();
	});
}
