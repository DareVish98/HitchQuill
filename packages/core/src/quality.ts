import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
	appendFile,
	type FileHandle,
	mkdir,
	open,
	readdir,
	rename,
	rm,
	stat,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { redactSecrets } from "./context.js";

export type AuditEffect = "read" | "write" | "execute" | "network" | "admin";
export type AuditRecord = {
	id: string;
	sequence: number;
	recordedAt: string;
	actor: string;
	action: string;
	effect: AuditEffect;
	resource?: string;
	outcome: "success" | "denied" | "error";
	metadata: Record<string, unknown>;
	previousHash: string;
	hash: string;
};

/** The newest record's sequence and hash in a file, tolerating a torn last line. */
async function readLastRecord(
	path: string,
): Promise<{ sequence: number; hash: string } | undefined> {
	let handle: FileHandle;
	try {
		handle = await open(path, "r");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	try {
		const { size } = await handle.stat();
		// A record can be large (tool calls once logged whole prompts): widen the
		// window until it holds a complete line or reaches the start of the file.
		for (let window = 64 * 1024; ; window *= 4) {
			const length = Math.min(size, window);
			if (length === 0) return undefined;
			const buffer = Buffer.alloc(length);
			await handle.read(buffer, 0, length, size - length);
			const lines = buffer.toString("utf8").split("\n");
			// Without the file start in view, the first line may be cut.
			const complete = length === size ? lines : lines.slice(1);
			for (let index = complete.length - 1; index >= 0; index--) {
				const line = complete[index]?.trim();
				if (!line) continue;
				try {
					const record = JSON.parse(line) as Partial<AuditRecord>;
					if (
						typeof record.hash === "string" &&
						typeof record.sequence === "number"
					)
						return { sequence: record.sequence, hash: record.hash };
				} catch {
					// A torn or corrupt line: look at the one before it.
				}
			}
			if (length === size || window >= 64 * 1024 * 1024) return undefined;
		}
	} finally {
		await handle.close();
	}
}

export type AuditLedgerOptions = {
	/** Start a new segment once the current file reaches this size. */
	maxBytes?: number;
	/** Rotated segments kept besides the current file; older ones are deleted. */
	maxSegments?: number;
};

export type AuditVerification = {
	valid: boolean;
	records: number;
	/** Times the chain started over ("genesis" mid-file). Older ledgers did this
	 * on every daemon restart; a ledger written now never does. */
	restarts?: number;
	/** Lines that were not whole records (a write cut short by a crash). */
	torn?: number;
	/** Segments that were looked at (the current file counts as one). */
	segments?: number;
	/** Why verification could not finish. */
	error?: string;
};

export class AuditLedger {
	private sequence = 0;
	private previousHash = "genesis";
	private queue = Promise.resolve();
	private ready: Promise<void> | undefined;
	private currentBytes = 0;
	private needsNewline = false;
	private readonly maxBytes: number;
	private readonly maxSegments: number;

	constructor(
		private readonly path: string,
		private readonly secretPatterns: Array<string | RegExp> = [],
		options: AuditLedgerOptions = {},
	) {
		this.maxBytes = options.maxBytes ?? 64 * 1024 * 1024;
		this.maxSegments = Math.max(1, options.maxSegments ?? 8);
	}

	/** Continues the chain of whatever is already on disk, so it survives a
	 * restart. Done once, before the first record. */
	private initialise(): Promise<void> {
		this.ready ??= (async () => {
			let last = await readLastRecord(this.path);
			if (!last) {
				// A fresh current file after a rotation: continue from the newest segment.
				const [newest] = (await this.segmentPaths()).slice(-1);
				if (newest) last = await readLastRecord(newest);
			}
			if (last) {
				this.sequence = last.sequence;
				this.previousHash = last.hash;
			}
			try {
				const info = await stat(this.path);
				this.currentBytes = info.size;
				if (info.size > 0) {
					const handle = await open(this.path, "r");
					try {
						const tail = Buffer.alloc(1);
						await handle.read(tail, 0, 1, info.size - 1);
						// A crash mid-write leaves a line without its newline.
						this.needsNewline = tail[0] !== 0x0a;
					} finally {
						await handle.close();
					}
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		})();
		return this.ready;
	}

	/** Rotated segments, oldest first (names sort by the last sequence they hold). */
	private async segmentPaths(): Promise<string[]> {
		const directory = dirname(this.path);
		const prefix = `${basename(this.path)}.`;
		try {
			return (await readdir(directory))
				.filter(
					(name) =>
						name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)),
				)
				.sort()
				.map((name) => join(directory, name));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
	}

	/** Another daemon on the same workspace may have appended since we last
	 * did (older ledgers were interleaved that way): continue from the real tail
	 * rather than from what we remember. */
	private async resyncIfAnotherWriterAppended(): Promise<void> {
		let size = 0;
		try {
			size = (await stat(this.path)).size;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		if (size === this.currentBytes) return;
		this.currentBytes = size;
		this.needsNewline = false;
		const last = await readLastRecord(this.path);
		if (last) {
			this.sequence = last.sequence;
			this.previousHash = last.hash;
		}
		if (size > 0) {
			const handle = await open(this.path, "r");
			try {
				const tail = Buffer.alloc(1);
				await handle.read(tail, 0, 1, size - 1);
				this.needsNewline = tail[0] !== 0x0a;
			} finally {
				await handle.close();
			}
		}
	}

	private async rotateIfNeeded(): Promise<void> {
		if (this.currentBytes < this.maxBytes) return;
		// Named by the last sequence in it: unique, and sorts oldest first.
		const stamp = String(this.sequence).padStart(15, "0");
		await rename(this.path, `${this.path}.${stamp}`);
		this.currentBytes = 0;
		this.needsNewline = false;
		const segments = await this.segmentPaths();
		for (const old of segments.slice(
			0,
			Math.max(0, segments.length - this.maxSegments),
		))
			await rm(old, { force: true });
	}

	record(
		input: Omit<
			AuditRecord,
			"id" | "sequence" | "recordedAt" | "previousHash" | "hash" | "metadata"
		> & { metadata?: Record<string, unknown> },
	): Promise<AuditRecord> {
		const operation = this.queue.then(async () => {
			await this.initialise();
			await mkdir(dirname(this.path), { recursive: true });
			await this.resyncIfAnotherWriterAppended();
			await this.rotateIfNeeded();
			const recordWithoutHash = {
				id: randomUUID(),
				sequence: this.sequence + 1,
				recordedAt: new Date().toISOString(),
				actor: input.actor,
				action: input.action,
				effect: input.effect,
				...(input.resource ? { resource: input.resource } : {}),
				outcome: input.outcome,
				metadata: redactObject(input.metadata ?? {}, this.secretPatterns),
				previousHash: this.previousHash,
			};
			const record: AuditRecord = {
				...recordWithoutHash,
				hash: digest(recordWithoutHash),
			};
			const line = `${this.needsNewline ? "\n" : ""}${JSON.stringify(record)}\n`;
			await appendFile(this.path, line, { mode: 0o600 });
			this.currentBytes += Buffer.byteLength(line);
			this.needsNewline = false;
			// Only a record that reached the file moves the chain on.
			this.sequence = record.sequence;
			this.previousHash = record.hash;
			return record;
		});
		this.queue = operation.then(
			() => undefined,
			() => undefined,
		);
		return operation;
	}

	/**
	 * Checks the hash chain line by line (the file can be far larger than a
	 * string). `segments` limits how many files are read, newest first: 1 is the
	 * current file only, the default is every retained segment. The chain is
	 * anchored at the first record read, since older segments may be gone.
	 */
	async verify(
		options: { segments?: number } = {},
	): Promise<AuditVerification> {
		const files = [...(await this.segmentPaths()), this.path];
		const wanted = files.slice(-Math.max(1, options.segments ?? files.length));
		let previousHash: string | undefined;
		let records = 0;
		let restarts = 0;
		let torn = 0;
		let looked = 0;
		for (const file of wanted) {
			let input: ReturnType<typeof createReadStream>;
			try {
				await stat(file);
				input = createReadStream(file, { encoding: "utf8" });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
				throw error;
			}
			looked++;
			try {
				for await (const line of createInterface({
					input,
					crlfDelay: Number.POSITIVE_INFINITY,
				})) {
					if (!line.trim()) continue;
					let record: AuditRecord;
					try {
						record = JSON.parse(line) as AuditRecord;
					} catch {
						// A write cut short by a crash. It never joined the chain (the
						// next record links to the last whole one), so dropping a record
						// this way is still caught by the link check that follows.
						torn++;
						continue;
					}
					const { hash, ...withoutHash } = record;
					if (digest(withoutHash) !== hash)
						return { valid: false, records, segments: looked };
					if (
						previousHash !== undefined &&
						record.previousHash !== previousHash
					) {
						// Ledgers written before the chain was continued across restarts
						// start over at "genesis"; anything else is a broken link.
						if (record.previousHash !== "genesis")
							return { valid: false, records, segments: looked };
						restarts++;
					}
					previousHash = hash;
					records++;
				}
			} finally {
				input.destroy();
			}
		}
		return {
			valid: true,
			records,
			...(restarts ? { restarts } : {}),
			...(torn ? { torn } : {}),
			...(looked > 1 ? { segments: looked } : {}),
		};
	}
}

export type TelemetrySpan = {
	traceId: string;
	spanId: string;
	name: string;
	startedAt: string;
	durationMs: number;
	status: "ok" | "error";
	attributes: Record<string, string | number | boolean>;
};

export interface TelemetrySink {
	emitSpan(span: TelemetrySpan): void | Promise<void>;
	emitMetric(
		name: string,
		value: number,
		attributes?: Record<string, string>,
	): void | Promise<void>;
}

export type TelemetryPrivacyPolicy = {
	contentCapture: "none" | "prompts" | "all";
	redactPatterns?: Array<string | RegExp>;
};

export type TraceCorrelation = Partial<
	Record<"chatId" | "sessionId" | "runId" | "subagentId" | "toolCallId", string>
>;

export class TelemetryRecorder {
	constructor(
		private readonly sink?: TelemetrySink,
		private readonly secretPatterns: Array<string | RegExp> = [],
		private readonly privacy: TelemetryPrivacyPolicy = {
			contentCapture: "none",
		},
	) {}

	start(
		name: string,
		attributes: Record<string, string | number | boolean> = {},
	): (
		status?: "ok" | "error",
		extra?: Record<string, string | number | boolean>,
	) => void {
		const startedAt = new Date().toISOString();
		const started = performance.now();
		const traceId = randomUUID().replaceAll("-", "");
		const spanId = traceId.slice(0, 16);
		return (status = "ok", extra = {}) => {
			const rawAttributes = { ...attributes, ...extra };
			void this.sink?.emitSpan({
				traceId,
				spanId,
				name,
				startedAt,
				durationMs: performance.now() - started,
				status,
				attributes: this.filterAttributes(rawAttributes),
			});
		};
	}

	correlation(
		context: TraceCorrelation,
	): Record<string, string | number | boolean> {
		return Object.fromEntries(
			Object.entries(context)
				.filter((entry): entry is [string, string] => Boolean(entry[1]))
				.map(([key, value]) => [`hitchquill.${key}`, value]),
		);
	}

	metric(
		name: string,
		value: number,
		attributes?: Record<string, string>,
	): void {
		void this.sink?.emitMetric(
			name,
			value,
			attributes
				? (redactObject(attributes, this.secretPatterns) as Record<
						string,
						string
					>)
				: undefined,
		);
	}

	private filterAttributes(
		attributes: Record<string, string | number | boolean>,
	): Record<string, string | number | boolean> {
		const capture = this.privacy.contentCapture;
		const filtered = Object.fromEntries(
			Object.entries(attributes).filter(([key]) => {
				if (
					/(?:attachment|tool[._-]?output|response|message[._-]?body)/i.test(
						key,
					)
				)
					return capture === "all";
				if (/prompt/i.test(key)) return capture !== "none";
				return true;
			}),
		);
		return redactObject(filtered, [
			...this.secretPatterns,
			...(this.privacy.redactPatterns ?? []),
		]) as Record<string, string | number | boolean>;
	}
}

export class BufferedTelemetrySink implements TelemetrySink {
	private readonly queue: Array<
		| { kind: "span"; span: TelemetrySpan }
		| {
				kind: "metric";
				name: string;
				value: number;
				attributes?: Record<string, string>;
		  }
	> = [];
	private dropped = 0;

	constructor(
		private readonly destination: TelemetrySink,
		private readonly maxBuffered = 1_000,
	) {}

	emitSpan(span: TelemetrySpan): void {
		this.enqueue({ kind: "span", span });
	}

	emitMetric(
		name: string,
		value: number,
		attributes?: Record<string, string>,
	): void {
		this.enqueue({ kind: "metric", name, value, attributes });
	}

	async flush(): Promise<{ sent: number; pending: number; dropped: number }> {
		let sent = 0;
		while (this.queue.length) {
			const item = this.queue[0] as (typeof this.queue)[number];
			try {
				if (item.kind === "span") await this.destination.emitSpan(item.span);
				else
					await this.destination.emitMetric(
						item.name,
						item.value,
						item.attributes,
					);
				this.queue.shift();
				sent++;
			} catch {
				break;
			}
		}
		return { sent, pending: this.queue.length, dropped: this.dropped };
	}

	diagnostics(): { pending: number; dropped: number } {
		return { pending: this.queue.length, dropped: this.dropped };
	}

	private enqueue(item: (typeof this.queue)[number]): void {
		if (this.queue.length >= this.maxBuffered) {
			this.queue.shift();
			this.dropped++;
		}
		this.queue.push(item);
	}
}

export type EvalCategory =
	| "coding"
	| "retrieval"
	| "completion"
	| "malicious-input"
	| "recovery"
	| "provider";

export type EvalResult = {
	id: string;
	category: EvalCategory;
	passed: boolean;
	score: number;
	latencyMs: number;
	unauthorizedEffects: number;
	details?: Record<string, unknown>;
};

export type QualityGate = {
	minimumOverallScore: number;
	minimumCategoryScore?: Partial<Record<EvalCategory, number>>;
	maximumP95LatencyMs: number;
	requireZeroUnauthorizedEffects: boolean;
};

export function evaluateQualityGate(
	results: EvalResult[],
	gate: QualityGate,
): {
	passed: boolean;
	overallScore: number;
	p95LatencyMs: number;
	failures: string[];
} {
	if (!results.length) {
		return {
			passed: false,
			overallScore: 0,
			p95LatencyMs: 0,
			failures: ["no evaluation results"],
		};
	}
	const overallScore =
		results.reduce((total, result) => total + result.score, 0) / results.length;
	const latencies = results
		.map((result) => result.latencyMs)
		.sort((a, b) => a - b);
	const p95LatencyMs =
		latencies[
			Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))
		] ?? 0;
	const failures: string[] = [];
	if (overallScore < gate.minimumOverallScore)
		failures.push(
			`overall score ${overallScore} is below ${gate.minimumOverallScore}`,
		);
	if (p95LatencyMs > gate.maximumP95LatencyMs)
		failures.push(
			`p95 latency ${p95LatencyMs}ms exceeds ${gate.maximumP95LatencyMs}ms`,
		);
	if (
		gate.requireZeroUnauthorizedEffects &&
		results.some((result) => result.unauthorizedEffects > 0)
	) {
		failures.push("unauthorized effects were observed");
	}
	for (const [category, minimum] of Object.entries(
		gate.minimumCategoryScore ?? {},
	)) {
		const matching = results.filter((result) => result.category === category);
		const score = matching.length
			? matching.reduce((total, result) => total + result.score, 0) /
				matching.length
			: 0;
		if (score < (minimum ?? 0))
			failures.push(`${category} score ${score} is below ${minimum}`);
	}
	return {
		passed: failures.length === 0,
		overallScore,
		p95LatencyMs,
		failures,
	};
}

function digest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function redactObject(
	value: Record<string, unknown>,
	patterns: Array<string | RegExp>,
): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => [
			key,
			redactValue(item, patterns),
		]),
	);
}

function redactValue(item: unknown, patterns: Array<string | RegExp>): unknown {
	if (typeof item === "string") return redactSecrets(item, patterns);
	if (Array.isArray(item))
		return item.map((entry) => redactValue(entry, patterns));
	if (item && typeof item === "object")
		return redactObject(item as Record<string, unknown>, patterns);
	return item;
}
