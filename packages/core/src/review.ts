import { createHash } from "node:crypto";
import { redactSecrets } from "./context.js";

export type ReviewAnchor = {
	path: string;
	line: number;
	contextHash: string;
};

export type ReviewFinding = {
	id: string;
	path: string;
	line: number;
	severity: "critical" | "high" | "medium" | "low";
	title: string;
	body: string;
	fix?: string;
	fingerprint: string;
	anchor?: ReviewAnchor;
};

export type ReviewFindingInput = Omit<
	ReviewFinding,
	"id" | "fingerprint" | "anchor"
> & {
	/** Stable source context (for example, the changed line or hunk text). */
	anchorContext?: string;
};

export function normalizeFindings(
	findings: ReviewFindingInput[],
	changedLines: Record<string, Set<number>>,
	existingFingerprints: Set<string> = new Set(),
): ReviewFinding[] {
	const output: ReviewFinding[] = [];
	for (const finding of findings) {
		if (!changedLines[finding.path]?.has(finding.line)) continue;
		const normalized = {
			path: finding.path,
			title: finding.title.trim().toLowerCase(),
			body: finding.body.trim().toLowerCase(),
		};
		const contextHash = createHash("sha256")
			.update(
				finding.anchorContext?.trim() || `${finding.path}:${finding.line}`,
			)
			.digest("hex");
		const fingerprint = createHash("sha256")
			.update(
				JSON.stringify({
					...normalized,
					anchor: finding.anchorContext ? contextHash : finding.line,
				}),
			)
			.digest("hex");
		// Accept fingerprints emitted before stable context anchors were added.
		const legacyFingerprint = createHash("sha256")
			.update(
				JSON.stringify({
					path: normalized.path,
					line: finding.line,
					title: normalized.title,
					body: normalized.body,
				}),
			)
			.digest("hex");
		if (
			existingFingerprints.has(fingerprint) ||
			existingFingerprints.has(legacyFingerprint) ||
			output.some((item) => item.fingerprint === fingerprint)
		)
			continue;
		const { anchorContext: _anchorContext, ...result } = finding;
		output.push({
			...result,
			id: fingerprint.slice(0, 16),
			fingerprint,
			anchor: { path: finding.path, line: finding.line, contextHash },
		});
	}
	return output;
}

export type ReviewAdapter = {
	changedLines(reference: string): Promise<Record<string, Set<number>>>;
	existingFingerprints(reference: string): Promise<Set<string>>;
	publish(reference: string, findings: ReviewFinding[]): Promise<void>;
};

export class ReviewWorkflow {
	constructor(
		private readonly analyze: (
			reference: string,
			mode: "quick" | "deep" | "security",
		) => Promise<ReviewFindingInput[]>,
		private readonly adapters: Record<"github" | "gitlab", ReviewAdapter>,
	) {}

	async review(input: {
		provider: "github" | "gitlab";
		reference: string;
		mode: "quick" | "deep" | "security";
		publish: boolean;
		approved: boolean;
	}): Promise<ReviewFinding[]> {
		const adapter = this.adapters[input.provider];
		const findings = normalizeFindings(
			await this.analyze(input.reference, input.mode),
			await adapter.changedLines(input.reference),
			await adapter.existingFingerprints(input.reference),
		);
		if (input.publish) {
			if (!input.approved)
				throw new Error("publishing review findings requires approval");
			await adapter.publish(input.reference, findings);
		}
		return findings;
	}
}

export type CiAttempt = {
	attempt: number;
	diagnosis: string;
	patch?: string;
	passed: boolean;
	patchApplied?: boolean;
	retryApproved?: boolean;
	blocker?: string;
};

export type CiLogIngestion = {
	content: string;
	originalBytes: number;
	ingestedBytes: number;
	truncated: boolean;
};

export function ingestCiLog(input: {
	content: string;
	maxBytes?: number;
	redactPatterns?: Array<string | RegExp>;
}): CiLogIngestion {
	const maxBytes = Math.max(
		0,
		Math.min(input.maxBytes ?? 64 * 1024, 1024 * 1024),
	);
	const originalBytes = Buffer.byteLength(input.content);
	const redacted = redactSecrets(input.content, input.redactPatterns);
	const buffer = Buffer.from(redacted);
	const truncated = buffer.byteLength > maxBytes;
	let content = truncated
		? buffer.subarray(0, maxBytes).toString("utf8")
		: redacted;
	// A byte boundary can bisect a UTF-8 sequence. Re-encode to report the exact
	// safe payload callers are allowed to persist or send to an analyzer.
	while (Buffer.byteLength(content) > maxBytes) content = content.slice(0, -1);
	return {
		content,
		originalBytes,
		ingestedBytes: Buffer.byteLength(content),
		truncated,
	};
}

export type CiRepairResult = CiAttempt[] & {
	status: "passed" | "blocked" | "exhausted" | "no-attempts";
	blockers: string[];
};

export const MAX_CI_REPAIR_ATTEMPTS = 10;

export async function boundedCiRepair(input: {
	maxAttempts: number;
	diagnose(attempt: number): Promise<{ diagnosis: string; patch?: string }>;
	approvePatch(patch: string, attempt: number): Promise<boolean>;
	applyPatch(patch: string): Promise<void>;
	/** Remote retry mutation. When supplied, approveRetry is mandatory. */
	retry?(attempt: number): Promise<void>;
	approveRetry?(attempt: number): Promise<boolean>;
	verify(attempt: number): Promise<boolean>;
}): Promise<CiRepairResult> {
	const attempts: CiAttempt[] = [];
	const blockers: string[] = [];
	let status: CiRepairResult["status"] = "no-attempts";
	const attemptLimit = Math.min(
		MAX_CI_REPAIR_ATTEMPTS,
		Math.max(0, Math.floor(input.maxAttempts)),
	);
	for (let attempt = 1; attempt <= attemptLimit; attempt++) {
		const diagnosis = await input.diagnose(attempt);
		const record: CiAttempt = { attempt, ...diagnosis, passed: false };
		if (diagnosis.patch) {
			if (!(await input.approvePatch(diagnosis.patch, attempt))) {
				record.blocker = `attempt ${attempt}: CI repair patch denied`;
				attempts.push(record);
				blockers.push(record.blocker);
				status = "blocked";
				break;
			}
			await input.applyPatch(diagnosis.patch);
			record.patchApplied = true;
		}
		if (input.retry) {
			if (!input.approveRetry) {
				record.blocker = `attempt ${attempt}: remote CI retry has no approval callback`;
				attempts.push(record);
				blockers.push(record.blocker);
				status = "blocked";
				break;
			}
			record.retryApproved = await input.approveRetry(attempt);
			if (!record.retryApproved) {
				record.blocker = `attempt ${attempt}: remote CI retry denied`;
				attempts.push(record);
				blockers.push(record.blocker);
				status = "blocked";
				break;
			}
			await input.retry(attempt);
		}
		record.passed = await input.verify(attempt);
		attempts.push(record);
		if (record.passed) {
			status = "passed";
			break;
		}
		status = "exhausted";
	}
	if (status === "exhausted")
		blockers.push(`CI repair did not pass after ${attempts.length} attempt(s)`);
	return Object.assign(attempts, { status, blockers });
}
