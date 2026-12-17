import { createHash, randomUUID } from "node:crypto";
import type { CanonicalFileDiff } from "./editing.js";

export type ChangeProvenance = {
	sourceId: string;
	kind: "main-run" | "child-run";
	runId: string;
	sessionId?: string;
	taskId?: string;
	tool?: string;
	label?: string;
	worktreePath?: string;
	branch?: string;
};

export type ChangeReviewSource = {
	provenance: ChangeProvenance;
	files: CanonicalFileDiff[];
};

export type ChangeReviewSnapshot = {
	headCommit: string;
	stateDigest: string;
	/** Current target hashes for paths represented by the review, when known. */
	fileHashes?: Record<string, string>;
};

export type HunkDecision = "pending" | "accepted" | "rejected";
export type HunkLineKind = "context" | "addition" | "deletion";

export type ChangeReviewLine = {
	kind: HunkLineKind;
	content: string;
	oldLine?: number;
	newLine?: number;
};

export type ChangeReviewHunk = {
	anchor: string;
	index: number;
	header: string;
	section?: string;
	oldStart: number;
	oldCount: number;
	newStart: number;
	newCount: number;
	lines: ChangeReviewLine[];
	decision: HunkDecision;
};

export type ChangeReviewFile = {
	id: string;
	path: string;
	beforeHash: string;
	afterHash: string;
	provenance: ChangeProvenance;
	hunks: ChangeReviewHunk[];
};

export type ChangeReviewLineAnchor = {
	hunkAnchor: string;
	path: string;
	side: "old" | "new";
	line: number;
};

export type ChangeReviewComment = {
	id: string;
	anchor: ChangeReviewLineAnchor;
	body: string;
	author?: string;
	createdAt: string;
	resolved: boolean;
};

export type ChangeReviewVerificationEvidence = {
	id: string;
	command: string;
	status: "passed" | "failed" | "not-run";
	summary?: string;
	recordedAt: string;
	/** Binds the result to the exact reviewed changes. */
	reviewDigest: string;
};

export type ChangeReview = {
	id: string;
	createdAt: string;
	snapshot: ChangeReviewSnapshot;
	files: ChangeReviewFile[];
	comments: ChangeReviewComment[];
	verificationEvidence: ChangeReviewVerificationEvidence[];
	/** Digest of the immutable source changes and target snapshot. */
	digest: string;
};

export function createChangeReview(input: {
	sources: ChangeReviewSource[];
	snapshot: ChangeReviewSnapshot;
	id?: string;
	createdAt?: string;
}): ChangeReview {
	const sourceIds = new Set<string>();
	const files: ChangeReviewFile[] = [];
	for (const source of input.sources) {
		validateProvenance(source.provenance);
		if (sourceIds.has(source.provenance.sourceId)) {
			throw new Error(`duplicate change source: ${source.provenance.sourceId}`);
		}
		sourceIds.add(source.provenance.sourceId);
		const paths = new Set<string>();
		for (const file of source.files) {
			if (paths.has(file.path)) {
				throw new Error(
					`duplicate path in change source ${source.provenance.sourceId}: ${file.path}`,
				);
			}
			paths.add(file.path);
			const hunks = parseReviewHunks(
				file.unified,
				source.provenance.sourceId,
				file.path,
			);
			files.push({
				id: stableHash([source.provenance.sourceId, file.path]).slice(0, 24),
				path: file.path,
				beforeHash: file.beforeHash,
				afterHash: file.afterHash,
				provenance: { ...source.provenance },
				hunks,
			});
		}
	}
	const snapshot = cloneSnapshot(input.snapshot);
	const digest = reviewDigest(snapshot, files);
	return {
		id: input.id ?? randomUUID(),
		createdAt: input.createdAt ?? new Date().toISOString(),
		snapshot,
		files,
		comments: [],
		verificationEvidence: [],
		digest,
	};
}

export function parseReviewHunks(
	unified: string,
	sourceId: string,
	path: string,
): ChangeReviewHunk[] {
	const lines = unified.replace(/\r\n/g, "\n").split("\n");
	const hunks: ChangeReviewHunk[] = [];
	for (let cursor = 0; cursor < lines.length; cursor++) {
		const header = lines[cursor] ?? "";
		const match = header.match(
			/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:\s?(.*))$/,
		);
		if (!match) continue;
		const oldStart = Number(match[1]);
		const oldCount = match[2] === undefined ? 1 : Number(match[2]);
		const newStart = Number(match[3]);
		const newCount = match[4] === undefined ? 1 : Number(match[4]);
		let oldLine = oldStart;
		let newLine = newStart;
		const body: ChangeReviewLine[] = [];
		const canonical: string[] = [header];
		for (cursor++; cursor < lines.length; cursor++) {
			const raw = lines[cursor] ?? "";
			if (raw.startsWith("@@ ")) {
				cursor--;
				break;
			}
			if (raw.startsWith("--- ") || raw.startsWith("+++ ")) continue;
			if (raw === "\\ No newline at end of file") {
				canonical.push(raw);
				continue;
			}
			const marker = raw[0];
			if (marker !== " " && marker !== "+" && marker !== "-") {
				if (raw === "" && cursor === lines.length - 1) break;
				throw new Error(`invalid unified diff line for ${path}: ${raw}`);
			}
			canonical.push(raw);
			const content = raw.slice(1);
			if (marker === " ") {
				body.push({ kind: "context", content, oldLine, newLine });
				oldLine++;
				newLine++;
			} else if (marker === "-") {
				body.push({ kind: "deletion", content, oldLine });
				oldLine++;
			} else {
				body.push({ kind: "addition", content, newLine });
				newLine++;
			}
		}
		if (oldLine - oldStart !== oldCount || newLine - newStart !== newCount) {
			throw new Error(`hunk line counts do not match header for ${path}`);
		}
		const anchor = stableHash([
			sourceId,
			path,
			String(oldStart),
			String(oldCount),
			String(newStart),
			String(newCount),
			canonical.join("\n"),
		]);
		hunks.push({
			anchor,
			index: hunks.length,
			header,
			section: match[5] || undefined,
			oldStart,
			oldCount,
			newStart,
			newCount,
			lines: body,
			decision: "pending",
		});
	}
	return hunks;
}

export function decideChangeReviewHunk(
	review: ChangeReview,
	hunkAnchor: string,
	decision: HunkDecision,
): ChangeReview {
	let found = false;
	const files = review.files.map((file) => ({
		...file,
		provenance: { ...file.provenance },
		hunks: file.hunks.map((hunk) => {
			if (hunk.anchor !== hunkAnchor) return cloneHunk(hunk);
			found = true;
			return { ...cloneHunk(hunk), decision };
		}),
	}));
	if (!found) throw new Error(`unknown review hunk: ${hunkAnchor}`);
	return { ...review, files };
}

export function addChangeReviewComment(
	review: ChangeReview,
	input: {
		anchor: ChangeReviewLineAnchor;
		body: string;
		author?: string;
		id?: string;
		createdAt?: string;
	},
): ChangeReview {
	const body = input.body.trim();
	if (!body) throw new Error("review comment must not be empty");
	assertChangedLineAnchor(review, input.anchor);
	const id = input.id ?? randomUUID();
	if (review.comments.some((comment) => comment.id === id)) {
		throw new Error(`duplicate review comment: ${id}`);
	}
	return {
		...review,
		comments: [
			...review.comments,
			{
				id,
				anchor: { ...input.anchor },
				body,
				author: input.author,
				createdAt: input.createdAt ?? new Date().toISOString(),
				resolved: false,
			},
		],
	};
}

export function attachChangeReviewVerification(
	review: ChangeReview,
	input: Omit<ChangeReviewVerificationEvidence, "id" | "reviewDigest"> & {
		id?: string;
		reviewDigest?: string;
	},
): ChangeReview {
	if (input.reviewDigest && input.reviewDigest !== review.digest) {
		throw new Error("verification evidence belongs to a stale review");
	}
	const command = input.command.trim();
	if (!command) throw new Error("verification command must not be empty");
	const evidence: ChangeReviewVerificationEvidence = {
		id: input.id ?? randomUUID(),
		command,
		status: input.status,
		summary: input.summary,
		recordedAt: input.recordedAt,
		reviewDigest: review.digest,
	};
	if (review.verificationEvidence.some((item) => item.id === evidence.id)) {
		throw new Error(`duplicate verification evidence: ${evidence.id}`);
	}
	return {
		...review,
		verificationEvidence: [...review.verificationEvidence, evidence],
	};
}

export function validateChangeReviewSnapshot(
	review: ChangeReview,
	current: ChangeReviewSnapshot,
): { fresh: boolean; reasons: string[] } {
	const reasons: string[] = [];
	if (current.headCommit !== review.snapshot.headCommit) {
		reasons.push("target HEAD changed after review creation");
	}
	if (current.stateDigest !== review.snapshot.stateDigest) {
		reasons.push("target working tree or index changed after review creation");
	}
	if (current.fileHashes) {
		for (const file of review.files) {
			const actual = current.fileHashes[file.path];
			if (actual !== undefined && actual !== file.beforeHash) {
				reasons.push(`reviewed file changed after preview: ${file.path}`);
			}
		}
	}
	return { fresh: reasons.length === 0, reasons: [...new Set(reasons)] };
}

export function assertChangeReviewFresh(
	review: ChangeReview,
	current: ChangeReviewSnapshot,
): void {
	const result = validateChangeReviewSnapshot(review, current);
	if (!result.fresh)
		throw new Error(`stale change review: ${result.reasons.join("; ")}`);
}

function assertChangedLineAnchor(
	review: ChangeReview,
	anchor: ChangeReviewLineAnchor,
): void {
	const hunk = review.files
		.filter((file) => file.path === anchor.path)
		.flatMap((file) => file.hunks)
		.find((candidate) => candidate.anchor === anchor.hunkAnchor);
	if (!hunk) throw new Error("review comment references an unknown hunk");
	const matches = hunk.lines.some((line) =>
		anchor.side === "new"
			? line.kind === "addition" && line.newLine === anchor.line
			: line.kind === "deletion" && line.oldLine === anchor.line,
	);
	if (!matches)
		throw new Error("review comments must be anchored to a changed line");
}

function validateProvenance(provenance: ChangeProvenance): void {
	if (!provenance.sourceId.trim() || !provenance.runId.trim()) {
		throw new Error("change provenance requires sourceId and runId");
	}
	if (
		provenance.kind === "child-run" &&
		!provenance.taskId &&
		!provenance.worktreePath
	) {
		throw new Error("child change provenance requires taskId or worktreePath");
	}
}

function cloneSnapshot(snapshot: ChangeReviewSnapshot): ChangeReviewSnapshot {
	return {
		...snapshot,
		fileHashes: snapshot.fileHashes ? { ...snapshot.fileHashes } : undefined,
	};
}

function cloneHunk(hunk: ChangeReviewHunk): ChangeReviewHunk {
	return { ...hunk, lines: hunk.lines.map((line) => ({ ...line })) };
}

function reviewDigest(
	snapshot: ChangeReviewSnapshot,
	files: ChangeReviewFile[],
): string {
	return stableHash([
		canonicalJson(snapshot),
		canonicalJson(
			[...files]
				.sort((left, right) => left.id.localeCompare(right.id))
				.map((file) => ({
					path: file.path,
					beforeHash: file.beforeHash,
					afterHash: file.afterHash,
					provenance: file.provenance,
					hunks: file.hunks.map(({ decision: _decision, ...hunk }) => hunk),
				})),
		),
	]);
}

function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map(canonicalJson).join(",")}]`;
	}
	if (value && typeof value === "object") {
		return `{${Object.entries(value)
			.filter(([, item]) => item !== undefined)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

function stableHash(parts: string[]): string {
	const hash = createHash("sha256");
	for (const part of parts) {
		hash.update(String(part.length));
		hash.update(":");
		hash.update(part);
	}
	return hash.digest("hex");
}
