import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { extname, relative, resolve, sep } from "node:path";
import type {
	ClientDiagnostic,
	ClientRecentEdit,
	ContextAttachment,
	ContextKind,
	ContextRange,
	ContextResolveParams,
	ContextResult,
	ContextSearchParams,
	ProviderAuth,
} from "@hitchquill/protocol";

export const DEFAULT_EXCLUSIONS = [
	".git",
	"node_modules",
	"dist",
	"build",
	"coverage",
	".hitchquill",
	"vendor",
];
const SOURCE_EXTENSIONS = new Set([
	".ts",
	".tsx",
	".js",
	".jsx",
	".mjs",
	".cjs",
	".cs",
	".kt",
	".kts",
	".py",
]);

export type ContextServiceOptions = {
	exclusions?: string[];
	maxFileBytes?: number;
	maxFiles?: number;
	gitTimeoutMs?: number;
	secretPatterns?: Array<string | RegExp>;
	embeddingProvider?: EmbeddingProvider;
	embeddingsEnabled?: boolean;
};

/** Tells whether a file changed without reading it. ctime is there for edits
 * that keep the size and put the old mtime back (`cp -p`, archives). */
export type FileStamp = { size: number; mtimeMs: number; ctimeMs: number };

export interface EmbeddingProvider {
	embed(texts: string[], signal?: AbortSignal): Promise<number[][]>;
}

export type DatabricksEmbeddingOptions = {
	workspaceUrl: string;
	endpoint: string;
	auth: Extract<ProviderAuth, { type: "databricks-pat" }>;
	fetch?: typeof globalThis.fetch;
};

/** Optional adapter. ContextService never invokes it unless embeddingsEnabled is true. */
export class DatabricksEmbeddingProvider implements EmbeddingProvider {
	private readonly fetchImpl: typeof globalThis.fetch;

	constructor(private readonly options: DatabricksEmbeddingOptions) {
		this.fetchImpl = options.fetch ?? globalThis.fetch;
	}

	async embed(texts: string[], signal?: AbortSignal): Promise<number[][]> {
		const response = await this.fetchImpl(
			`${this.options.workspaceUrl.replace(/\/+$/, "")}/serving-endpoints/${encodeURIComponent(this.options.endpoint)}/invocations`,
			{
				method: "POST",
				signal,
				headers: {
					authorization: `Bearer ${this.options.auth.token}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({ input: texts }),
			},
		);
		if (!response.ok)
			throw new Error(`Databricks embeddings returned ${response.status}`);
		const body = (await response.json()) as {
			data?: Array<{ embedding?: number[] }>;
			predictions?: number[][];
		};
		const embeddings =
			body.data?.map((item) => item.embedding ?? []) ?? body.predictions ?? [];
		if (embeddings.length !== texts.length) {
			throw new Error(
				"Databricks embeddings returned an unexpected result count",
			);
		}
		return embeddings;
	}
}

const BUILT_IN_SECRETS = [
	/\b(?:sk|pk)_[a-zA-Z0-9_-]{16,}\b/g,
	/\b(?:ghp|github_pat)_[a-zA-Z0-9_]{16,}\b/g,
	/\bAKIA[0-9A-Z]{16}\b/g,
	/\b(?:dapi|dapij)[a-zA-Z0-9]{20,}\b/g,
	/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
	/\b(password|passwd|api[_-]?key|access[_-]?token|client[_-]?secret)\s*[:=]\s*["']?([^\s"',;]{6,})/gi,
] as const;

export function redactSecrets(
	value: string,
	configured: Array<string | RegExp> = [],
): string {
	let result = value;
	const patterns: RegExp[] = [...BUILT_IN_SECRETS];
	for (const pattern of configured) {
		try {
			patterns.push(
				typeof pattern === "string"
					? new RegExp(pattern, "gi")
					: new RegExp(
							pattern.source,
							pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`,
						),
			);
		} catch {
			// Invalid configured patterns are ignored rather than breaking prompting.
		}
	}
	for (const pattern of patterns) {
		result = result.replace(pattern, (_match, key: unknown) =>
			typeof key === "string" &&
			/^(?:password|passwd|api[_-]?key|access[_-]?token|client[_-]?secret)$/i.test(
				key,
			)
				? `${key}=[REDACTED]`
				: "[REDACTED]",
		);
	}
	return result;
}

export function estimateTokens(content: string): number {
	return Math.ceil(content.length / 4);
}

// A tool call's raw output (a `run`/bash result especially — capped at
// ProcessManager's own 1MB ceiling, meant for on-demand inspection, not for
// resending every turn) goes straight into conversation history verbatim
// today, with nothing bounding what actually gets folded back in as context.
// Every provider call is stateless and resends the whole conversation as its
// prompt, so one big diff or grep dump early in a long tool-calling run gets
// paid for again on every subsequent round of that same run -- this is the
// single largest lever behind a run's reported usage ballooning into the
// hundreds of thousands of tokens. Bound what's kept in the conversation the
// same way Claude Code/Cursor bound their own tool output: a clear cutoff
// with a notice, nudging the model toward a narrower follow-up (grep for a
// pattern, head/tail a range) instead of ever assuming more output just
// isn't there. The full, untruncated result is still whatever the tool
// itself captured (e.g. ProcessManager's own scrollback) for on-demand
// inspection -- this only bounds what gets folded into the model-facing
// conversation and resent turn after turn.
export function boundToolResultForContext(
	text: string,
	maxLength = 4_000,
): string {
	if (text.length <= maxLength) return text;
	const reference = createHash("sha256")
		.update(text)
		.digest("hex")
		.slice(0, 12);
	// Splitting a multi-hundred-megabyte tool result into lines can itself
	// exhaust the daemon heap before the result is truncated. Keep only two
	// bounded slices for such responses and let the user inspect scrollback.
	if (text.length > 1_000_000) {
		const head = text.slice(0, Math.floor(maxLength * 0.6));
		const tail = text.slice(-Math.floor(maxLength * 0.2));
		return `${head}\n[... ${text.length.toLocaleString("en-US")} characters total; full result reference ${reference} ...]\n${tail}`.slice(
			0,
			maxLength,
		);
	}
	const lines = text.split(/\r?\n/);
	const priority = lines.filter((line) =>
		/(?:^|\b)(?:error|failed|failure|fatal|warning|exception|traceback|panic|timeout|denied)(?:\b|:)|^(?:diff --git|--- |\+\+\+ |@@ )|(?:^|\s)(?:[\w./-]+\.(?:ts|tsx|js|jsx|mjs|cs|kt|py|go|rs|java|json|ya?ml|md))(?::\d+)?/i.test(
			line,
		),
	);
	const head = text.slice(0, Math.floor(maxLength * 0.45));
	const tail = text.slice(-Math.floor(maxLength * 0.2));
	const remaining = Math.max(0, maxLength - head.length - tail.length - 160);
	const important = [...new Set(priority)].join("\n").slice(0, remaining);
	const body = [
		head,
		important ? `\n[Important/error/diff lines]\n${important}` : "",
		`\n[... ${text.length.toLocaleString("en-US")} characters total; full result reference ${reference} ...]\n`,
		tail,
	].join("");
	const omitted = Math.max(0, text.length - body.length);
	return `${body}\n\n[Output compacted: about ${omitted.toLocaleString("en-US")} characters omitted. Errors, file/diff markers, the beginning, and the end were prioritized. Re-run with a narrower scope if more detail is needed. Reference: ${reference}.]`;
}

// boundToolResultForContext() above caps each NEW tool result going forward,
// but a long-running tool-calling turn resends the WHOLE conversation on
// every round, so already
//-bounded-but-still-substantial results from many rounds back keep adding up
// every single round even though the model has long since moved on from
// them. Mirror the mitigation Claude Code/Cursor use for the same problem:
// keep the most recent tool results verbatim (the model is actively working
// with those), and shrink everything older than that further -- the model
// can always re-run a command if it genuinely needs an old result again, the
// same way it would need to anyway once real compaction/summarization drops
// that history for good. This is deliberately cheap and local (no LLM call,
// no session-store mutation) -- call it fresh each round against the
// request's current message list, right before it goes out.
/** Shorter results are never replaced by a "duplicate" note. */
const MIN_DEDUPE_LENGTH = 800;

export function compactStaleToolResults<T extends Record<string, unknown>>(
	messages: T[],
	{
		keepRecentToolResults = 3,
		maxStaleLength = 300,
		maxRecentLength = 4_000,
	}: {
		keepRecentToolResults?: number;
		maxStaleLength?: number;
		maxRecentLength?: number;
	} = {},
): T[] {
	const toolIndices: number[] = [];
	const fingerprints = new Map<string, number>();
	// Which tool made each result, so a decision (a plan sent back, an answer)
	// is never swapped for "identical to an earlier result".
	const toolOfCall = new Map<string, string>();
	for (let index = 0; index < messages.length; index++) {
		if (messages[index]?.role === "tool") toolIndices.push(index);
		const request = messages[index]?.toolRequest as
			| { id?: unknown; tool?: unknown }
			| undefined;
		if (
			messages[index]?.role === "assistant" &&
			typeof request?.id === "string" &&
			typeof request.tool === "string"
		)
			toolOfCall.set(request.id, request.tool);
	}
	const staleCount = Math.max(0, toolIndices.length - keepRecentToolResults);
	const staleIndices = new Set(toolIndices.slice(0, staleCount));
	let changed = false;
	const next = messages.map((message, index) => {
		if (message.role !== "tool" || typeof message.content !== "string")
			return message;
		const fingerprint = createHash("sha256")
			.update(message.content)
			.digest("hex")
			.slice(0, 12);
		const duplicateOf = fingerprints.get(fingerprint);
		fingerprints.set(fingerprint, duplicateOf ?? index);
		// Repeats are only worth collapsing when they are big (a file read twice).
		// A short result, or one from a plan or question tool, means something
		// where it sits: the same "keep planning" reply twice is two decisions.
		const keepWhole =
			message.content.length <= MIN_DEDUPE_LENGTH ||
			PINNED_TOOL_CALLS.has(
				toolOfCall.get(String(message.toolCallId ?? "")) ?? "",
			);
		if (duplicateOf !== undefined && !keepWhole) {
			changed = true;
			return {
				...message,
				content: `[Duplicate tool output omitted; identical to earlier result ${fingerprint}. Reuse that observation instead of repeating the same tool call.]`,
			};
		}
		if (!staleIndices.has(index)) {
			const bounded = boundToolResultForContext(
				message.content,
				maxRecentLength,
			);
			if (bounded === message.content) return message;
			changed = true;
			return { ...message, content: bounded };
		}
		if (message.content.length <= maxStaleLength) return message;
		changed = true;
		return {
			...message,
			content: `${message.content.slice(0, maxStaleLength)}\n\n[Older tool output ${fingerprint} condensed to keep context bounded. Re-run narrowly only if the omitted detail is needed.]`,
		};
	});
	return changed ? next : messages;
}

/** Tools whose call arguments the model must see verbatim to stay coherent
 * (same set context-prune.ts pins). */
const PINNED_TOOL_CALLS = new Set([
	"ask_user",
	"askUser",
	"propose_plan",
	"proposePlan",
	"update_plan",
	"updatePlan",
]);

// compactStaleToolResults() shrinks old tool RESULTS, but the arguments of old
// tool CALLS (editBatch edits, run commands with heredocs/scripts) are resent
// in full on every round. Replace the arguments of tool calls older than the
// most recent few with a small marker object once they exceed maxStaleLength.
// Deterministic and keyed only on position from the end, so the recent window
// (and the prompt-cache prefix before it) stays stable between rounds. The id
// and tool name are kept so the call still pairs with its result.
export function compactStaleToolCallArguments<
	T extends Record<string, unknown>,
>(
	messages: T[],
	{
		keepRecentToolCalls = 3,
		maxStaleLength = 300,
	}: {
		keepRecentToolCalls?: number;
		maxStaleLength?: number;
	} = {},
): T[] {
	const callIndices: number[] = [];
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		const request = message?.toolRequest;
		if (
			message?.role === "assistant" &&
			typeof request === "object" &&
			request !== null
		)
			callIndices.push(index);
	}
	const staleCount = Math.max(0, callIndices.length - keepRecentToolCalls);
	if (staleCount === 0) return messages;
	const staleIndices = new Set(callIndices.slice(0, staleCount));
	let changed = false;
	const next = messages.map((message, index) => {
		if (!staleIndices.has(index)) return message;
		const request = message.toolRequest as {
			tool?: unknown;
			arguments?: unknown;
		};
		const tool = typeof request.tool === "string" ? request.tool : "";
		if (PINNED_TOOL_CALLS.has(tool)) return message;
		if (request.arguments === undefined) return message;
		const serialized = JSON.stringify(request.arguments) ?? "";
		if (serialized.length <= maxStaleLength) return message;
		changed = true;
		return {
			...message,
			toolRequest: {
				...request,
				arguments: {
					_elided: `${tool || "tool"} arguments (${serialized.length} chars) dropped from older history; the result that follows shows what happened`,
				},
			},
		};
	});
	return changed ? next : messages;
}

export function extractWorkspaceSymbols(
	path: string,
	content: string,
): Array<{ name: string; kind: string; range: ContextRange; content: string }> {
	const extension = extname(path).toLowerCase();
	if (!SOURCE_EXTENSIONS.has(extension)) return [];
	const patterns =
		extension === ".py"
			? [
					{ kind: "class", regex: /^\s*class\s+([A-Za-z_]\w*)/ },
					{ kind: "function", regex: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/ },
				]
			: extension === ".kt" || extension === ".kts"
				? [
						{
							kind: "class",
							regex:
								/^\s*(?:data\s+|sealed\s+|enum\s+)?(?:class|interface|object)\s+([A-Za-z_]\w*)/,
						},
						{
							kind: "function",
							regex: /^\s*(?:suspend\s+)?fun\s+(?:<[^>]+>\s*)?([A-Za-z_]\w*)/,
						},
					]
				: extension === ".cs"
					? [
							{
								kind: "type",
								regex:
									/^\s*(?:public|private|protected|internal|static|sealed|abstract|partial|\s)*(?:class|interface|record|struct|enum)\s+([A-Za-z_]\w*)/,
							},
							{
								kind: "method",
								regex:
									/^\s*(?:public|private|protected|internal|static|virtual|override|async|\s)+[\w<>,.?[\]]+\s+([A-Za-z_]\w*)\s*\(/,
							},
						]
					: [
							{
								kind: "type",
								regex:
									/^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/,
							},
							{
								kind: "function",
								regex:
									/^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/,
							},
							{
								kind: "function",
								regex:
									/^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
							},
						];
	const lines = content.split(/\r?\n/);
	const symbols: Array<{
		name: string;
		kind: string;
		range: ContextRange;
		content: string;
	}> = [];
	for (let index = 0; index < lines.length; index++) {
		for (const pattern of patterns) {
			const match = pattern.regex.exec(lines[index] ?? "");
			if (!match?.[1]) continue;
			const end = Math.min(lines.length, index + 12);
			symbols.push({
				name: match[1],
				kind: pattern.kind,
				range: {
					startLine: index + 1,
					startColumn: 0,
					endLine: end,
					endColumn: 0,
				},
				content: lines.slice(index, end).join("\n"),
			});
			break;
		}
	}
	return symbols;
}

export class ContextService {
	private readonly maxFileBytes: number;
	private readonly maxFiles: number;
	private readonly exclusions: string[];
	private readonly secretPatterns: Array<string | RegExp>;

	constructor(
		readonly workspaceRoot: string,
		private readonly options: ContextServiceOptions = {},
	) {
		this.maxFileBytes = options.maxFileBytes ?? 1_000_000;
		this.maxFiles = options.maxFiles ?? 5_000;
		this.exclusions = [...DEFAULT_EXCLUSIONS, ...(options.exclusions ?? [])];
		this.secretPatterns = options.secretPatterns ?? [];
	}

	/** Public wrapper around the same workspace file walk search() itself
	 * uses (gitignore/exclusion/symlink-safety rules included) -- exposed so
	 * other workspace-wide scans (e.g. the semantic index in
	 * semantic-index.ts) don't have to re-implement or drift from this same
	 * walk. */
	async listFiles(extraExclusions: string[] = []): Promise<string[]> {
		return this.files(extraExclusions);
	}

	/** listFiles() with each file's stamp. A file that goes away between the
	 * two steps is left out. */
	async listFileStamps(): Promise<Map<string, FileStamp>> {
		const root = await realpath(resolve(this.workspaceRoot));
		const paths = await this.files([]);
		const stamps = new Map<string, FileStamp>();
		const batch = 64;
		for (let start = 0; start < paths.length; start += batch) {
			const group = paths.slice(start, start + batch);
			const found = await Promise.all(
				group.map((path) => lstat(resolve(root, path)).catch(() => undefined)),
			);
			group.forEach((path, i) => {
				const file = found[i];
				if (!file?.isFile()) return;
				stamps.set(path, {
					size: file.size,
					mtimeMs: file.mtimeMs,
					ctimeMs: file.ctimeMs,
				});
			});
		}
		return stamps;
	}

	/** Public wrapper around search()'s own safe file read (workspace-root
	 * containment, size cap, binary-content sniffing) -- same reuse rationale
	 * as listFiles() above. */
	async readFileSafe(
		path: string,
	): Promise<{ content: string; freshness: string } | undefined> {
		return this.safeRead(path);
	}

	async search(input: ContextSearchParams): Promise<ContextResult> {
		const files = await this.files(input.exclusions);
		const terms = tokenize(input.query);
		const items: ContextAttachment[] = [];
		for (const path of files) {
			const loaded = await this.safeRead(path);
			if (!loaded) continue;
			const pathScore = lexicalScore(path, terms) * 3;
			const contentScore = lexicalScore(loaded.content, terms);
			if (pathScore + contentScore <= 0) continue;
			items.push(
				this.attachment(
					"file",
					path,
					loaded.content,
					"lexical-search",
					pathScore + contentScore,
					loaded.freshness,
				),
			);
			for (const symbol of extractWorkspaceSymbols(path, loaded.content)) {
				const score =
					lexicalScore(symbol.name, terms) * 5 +
					lexicalScore(symbol.content, terms);
				if (score <= 0) continue;
				items.push(
					this.attachment(
						"symbol",
						path,
						symbol.content,
						`symbol:${symbol.name}`,
						score,
						loaded.freshness,
						symbol.range,
						{
							symbol: symbol.name,
							symbolKind: symbol.kind,
						},
					),
				);
			}
		}
		items.push(...this.diagnosticItems(input.diagnostics, terms));
		items.push(...this.recentEditItems(input.recentEdits, terms));
		if (input.includeGitState) {
			const git = await this.gitState();
			if (git) items.push(git);
		}
		const ranked = await this.rank(input.query, this.dedupe(items));
		return {
			items: ranked.slice(0, input.limit),
			omitted: ranked.slice(input.limit).map((item) => ({
				id: item.id,
				reason: "global-budget" as const,
				estimatedTokens: item.estimatedTokens,
			})),
			estimatedTokens: ranked
				.slice(0, input.limit)
				.reduce((sum, item) => sum + item.estimatedTokens, 0),
		};
	}

	async resolve(input: ContextResolveParams): Promise<ContextResult> {
		const searched = await this.search(input);
		const selected = input.ids.length
			? searched.items.filter((item) => input.ids.includes(item.id))
			: searched.items;
		const items: ContextAttachment[] = [];
		const omitted = [...searched.omitted];
		let used = 0;
		for (const item of selected) {
			let candidate = item;
			if (candidate.estimatedTokens > input.perItemTokenBudget) {
				const content = input.ids.length
					? candidate.content.slice(0, input.perItemTokenBudget * 4)
					: relevantExcerpt(
							candidate.content,
							input.query,
							input.perItemTokenBudget * 4,
						);
				candidate = {
					...candidate,
					content,
					estimatedTokens: estimateTokens(content),
					truncated: true,
					originalEstimatedTokens: candidate.estimatedTokens,
				};
				omitted.push({
					id: item.id,
					reason: "per-item-budget",
					estimatedTokens: item.estimatedTokens - candidate.estimatedTokens,
				});
			}
			if (used + candidate.estimatedTokens > input.tokenBudget) {
				omitted.push({
					id: item.id,
					reason: "global-budget",
					estimatedTokens: candidate.estimatedTokens,
				});
				continue;
			}
			items.push(candidate);
			used += candidate.estimatedTokens;
		}
		return {
			items,
			omitted,
			estimatedTokens: used,
			tokenBudget: input.tokenBudget,
		};
	}

	async gitState(): Promise<ContextAttachment | undefined> {
		try {
			const [status, diff] = await Promise.all([
				runBounded(
					"git",
					["--no-optional-locks", "status", "--short"],
					this.workspaceRoot,
					this.options.gitTimeoutMs,
				),
				// diff-index compares the tree to HEAD without touching the index
				// (plain `git diff` rewrites it); a repo with no commits yet falls
				// back to the plain form.
				runBounded(
					"git",
					["diff-index", "-p", "--no-ext-diff", "--unified=2", "HEAD"],
					this.workspaceRoot,
					this.options.gitTimeoutMs,
				).catch(() =>
					runBounded(
						"git",
						["diff", "--no-ext-diff", "--unified=2"],
						this.workspaceRoot,
						this.options.gitTimeoutMs,
					),
				),
			]);
			const content = `Git status:\n${status || "(clean)"}\n\nWorking tree diff:\n${diff || "(none)"}`;
			return this.attachment(
				"git-state",
				".git",
				content,
				"git-status-and-diff",
				1,
				new Date().toISOString(),
			);
		} catch {
			return undefined;
		}
	}

	private async files(extraExclusions: string[]): Promise<string[]> {
		const root = await realpath(resolve(this.workspaceRoot));
		const ignorePatterns = await this.ignorePatterns(root);
		const exclusions = compileIgnore([
			...this.exclusions,
			...extraExclusions,
			...ignorePatterns,
		]);
		const result: string[] = [];
		const walk = async (directory: string): Promise<void> => {
			let entries: Dirent[];
			try {
				entries = await readdir(directory, { withFileTypes: true });
			} catch (error) {
				// A folder deleted while walking, or one we may not open, has no
				// files for us. That the workspace itself can't be read is an error.
				const code = (error as NodeJS.ErrnoException).code ?? "";
				if (
					directory !== root &&
					["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(code)
				)
					return;
				throw error;
			}
			entries.sort((a, b) => a.name.localeCompare(b.name));
			for (const entry of entries) {
				if (result.length >= this.maxFiles) return;
				const absolute = resolve(directory, entry.name);
				const path = relative(root, absolute).split(sep).join("/");
				if (ignored(path, entry.isDirectory(), exclusions)) continue;
				if (entry.isSymbolicLink()) {
					try {
						const linked = await realpath(absolute);
						if (linked !== root && !linked.startsWith(`${root}${sep}`))
							continue;
					} catch {
						continue;
					}
				}
				if (entry.isDirectory()) await walk(absolute);
				else if (entry.isFile()) result.push(path);
			}
		};
		await walk(root);
		return result;
	}

	private async ignorePatterns(root: string): Promise<string[]> {
		try {
			return (await readFile(resolve(root, ".gitignore"), "utf8"))
				.split(/\r?\n/)
				.map((line) => line.trim())
				.filter((line) => line && !line.startsWith("#"));
		} catch {
			return [];
		}
	}

	private async safeRead(
		path: string,
	): Promise<{ content: string; freshness: string } | undefined> {
		const root = await realpath(resolve(this.workspaceRoot));
		const absolute = resolve(root, path);
		if (absolute !== root && !absolute.startsWith(`${root}${sep}`))
			return undefined;
		try {
			const metadata = await lstat(absolute);
			if (
				!metadata.isFile() ||
				metadata.size > this.maxFileBytes ||
				metadata.isSymbolicLink()
			)
				return undefined;
			const buffer = await readFile(absolute);
			if (buffer.subarray(0, Math.min(buffer.length, 8_192)).includes(0))
				return undefined;
			return {
				content: buffer.toString("utf8"),
				freshness: metadata.mtime.toISOString(),
			};
		} catch {
			return undefined;
		}
	}

	private diagnosticItems(
		values: ClientDiagnostic[],
		terms: string[],
	): ContextAttachment[] {
		return values.flatMap((diagnostic) => {
			const score =
				lexicalScore(`${diagnostic.path} ${diagnostic.message}`, terms) +
				(diagnostic.severity === "error" ? 3 : 1);
			if (terms.length && score <= 0) return [];
			return [
				this.attachment(
					"diagnostic",
					diagnostic.path,
					`${diagnostic.severity}: ${diagnostic.message}`,
					`client-diagnostic:${diagnostic.severity}`,
					score,
					diagnostic.updatedAt ?? new Date(0).toISOString(),
					diagnostic.range,
				),
			];
		});
	}

	private recentEditItems(
		values: ClientRecentEdit[],
		terms: string[],
	): ContextAttachment[] {
		return values.flatMap((edit) => {
			const content = edit.content ?? `Recently edited: ${edit.path}`;
			const score = lexicalScore(`${edit.path} ${content}`, terms) + 2;
			if (terms.length && score <= 0) return [];
			return [
				this.attachment(
					"recent-edit",
					edit.path,
					content,
					"client-recent-edit",
					score,
					edit.editedAt,
					edit.range,
				),
			];
		});
	}

	private attachment(
		kind: ContextKind,
		path: string,
		content: string,
		reason: string,
		score: number,
		freshness: string,
		range?: ContextRange,
		metadata: Record<string, unknown> = {},
	): ContextAttachment {
		const contentHash = hash(content);
		const id = hash(
			`${kind}\0${path}\0${range ? JSON.stringify(range) : ""}\0${contentHash}`,
		).slice(0, 24);
		return {
			id,
			kind,
			label:
				kind === "symbol" && typeof metadata.symbol === "string"
					? `${metadata.symbol} — ${path}`
					: path,
			content,
			provenance: {
				path,
				...(range ? { range } : {}),
				source:
					kind.startsWith("recent") || kind === "diagnostic"
						? "client"
						: "workspace",
				reason,
				freshness,
				contentHash,
			},
			sensitivity: classifySensitivity(path, content),
			estimatedTokens: estimateTokens(content),
			score,
			truncated: false,
			metadata,
		};
	}

	private dedupe(items: ContextAttachment[]): ContextAttachment[] {
		const seen = new Set<string>();
		return items.filter((item) => {
			const key = `${item.provenance.path}\0${item.provenance.contentHash}`;
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
	}

	private async rank(
		query: string,
		items: ContextAttachment[],
	): Promise<ContextAttachment[]> {
		if (
			this.options.embeddingsEnabled &&
			this.options.embeddingProvider &&
			items.length
		) {
			const texts = [
				redactSecrets(query, this.secretPatterns),
				...items.map((item) =>
					redactSecrets(item.content.slice(0, 8_000), this.secretPatterns),
				),
			];
			const vectors = await this.options.embeddingProvider.embed(texts);
			const queryVector = vectors[0];
			if (queryVector) {
				items = items.map((item, index) => ({
					...item,
					score: item.score + cosine(queryVector, vectors[index + 1] ?? []) * 5,
				}));
			}
		}
		return items.sort(
			(a, b) =>
				b.score - a.score ||
				a.provenance.path.localeCompare(b.provenance.path) ||
				a.id.localeCompare(b.id),
		);
	}
}

/** Keep the best matching window when an automatically found file is too large. */
export function relevantExcerpt(
	content: string,
	query: string,
	maxCharacters: number,
): string {
	if (content.length <= maxCharacters) return content;
	const terms = [
		...new Set(query.toLowerCase().match(/[a-z][a-z0-9_]{2,}/g) ?? []),
	].slice(0, 12);
	if (!terms.length) return content.slice(0, maxCharacters);
	const lines = content.split(/\r?\n/);
	let bestLine = -1;
	let bestScore = 0;
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index]?.toLowerCase() ?? "";
		const score = terms.reduce(
			(sum, term) => sum + (line.includes(term) ? 1 : 0),
			0,
		);
		if (score > bestScore) {
			bestLine = index;
			bestScore = score;
		}
	}
	if (bestLine < 0) return content.slice(0, maxCharacters);
	const preceding = lines
		.slice(0, bestLine)
		.reduce((sum, line) => sum + line.length + 1, 0);
	const start = Math.max(
		0,
		Math.min(
			content.length - maxCharacters,
			preceding - Math.floor(maxCharacters / 4),
		),
	);
	const excerpt = content.slice(start, start + maxCharacters);
	const prefix = start
		? `[Earlier content omitted; excerpt near line ${bestLine + 1}]\n`
		: "";
	const suffix =
		start + maxCharacters < content.length
			? "\n[Later content omitted; read the file for more]"
			: "";
	return `${prefix}${excerpt}${suffix}`.slice(0, maxCharacters);
}

function hash(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function tokenize(value: string): string[] {
	return [
		...new Set(
			value
				.toLowerCase()
				.split(/[^a-z0-9_$.-]+/)
				.filter((term) => term.length > 1),
		),
	];
}

function lexicalScore(value: string, terms: string[]): number {
	const lower = value.toLowerCase();
	return terms.reduce((score, term) => {
		let offset = 0;
		let count = 0;
		while (count < 20) {
			offset = lower.indexOf(term, offset);
			if (offset < 0) break;
			count++;
			offset += term.length;
		}
		return score + count;
	}, 0);
}

function classifySensitivity(
	path: string,
	content: string,
): ContextAttachment["sensitivity"] {
	if (redactSecrets(content) !== content) return "secret";
	if (
		/(?:^|\/)(?:\.env|.*(?:secret|credential|token|key).*)(?:$|\.)/i.test(path)
	)
		return "sensitive";
	return "normal";
}

type IgnoreRule = {
	negated: boolean;
	directoryOnly: boolean;
	/** A rule with no `*`: this path, anything under it, or a folder or file of
	 * this name anywhere. */
	literal?: string;
	file?: RegExp;
	directory?: RegExp;
};

/** The ignore lines, ready to test. Done once for a walk: building each
 * line's expression again for every path was most of the walk's time. */
function compileIgnore(patterns: readonly string[]): IgnoreRule[] {
	return patterns.flatMap((raw): IgnoreRule[] => {
		const pattern = raw.replace(/^!/, "").replace(/^\/|\/$/g, "");
		if (!pattern) return [];
		const rule = {
			negated: raw.startsWith("!"),
			directoryOnly: raw.endsWith("/"),
		};
		if (!pattern.includes("*")) return [{ ...rule, literal: pattern }];
		const source = `(?:^|/)${pattern
			.replace(/[.+^${}()|[\]\\]/g, "\\$&")
			.replace(/\*\*/g, "__DOUBLE_STAR__")
			.replace(/\*/g, "[^/]*")
			.replaceAll("__DOUBLE_STAR__", ".*")}`;
		return [
			{
				...rule,
				file: new RegExp(`${source}$`),
				directory: new RegExp(`${source}(?:/|$)`),
			},
		];
	});
}

function ignored(
	path: string,
	directory: boolean,
	rules: readonly IgnoreRule[],
): boolean {
	let excluded = false;
	// "/a/b/" holds "/name/" exactly when one of its parts is that name.
	const parts = `/${path}/`;
	for (const rule of rules) {
		if (rule.directoryOnly && !directory) continue;
		const { literal } = rule;
		const matches =
			literal !== undefined
				? literal.includes("/")
					? path === literal || path.startsWith(`${literal}/`)
					: parts.includes(`/${literal}/`)
				: ((directory ? rule.directory : rule.file)?.test(path) ?? false);
		if (matches) excluded = !rule.negated;
	}
	return excluded;
}

function cosine(a: number[], b: number[]): number {
	if (!a.length || a.length !== b.length) return 0;
	let dot = 0;
	let aa = 0;
	let bb = 0;
	for (let index = 0; index < a.length; index++) {
		dot += (a[index] ?? 0) * (b[index] ?? 0);
		aa += (a[index] ?? 0) ** 2;
		bb += (b[index] ?? 0) ** 2;
	}
	return aa && bb ? dot / Math.sqrt(aa * bb) : 0;
}

async function runBounded(
	command: string,
	args: string[],
	cwd: string,
	timeoutMs = 2_000,
	maxBytes = 512_000,
): Promise<string> {
	return new Promise((resolvePromise, reject) => {
		// git otherwise rewrites .git/index while reading; Code's Git extension
		// watches it and flashes its sync icon on every refresh.
		const child = spawn(command, args, {
			cwd,
			shell: false,
			stdio: "pipe",
			env:
				command === "git"
					? { ...process.env, GIT_OPTIONAL_LOCKS: "0" }
					: process.env,
		});
		let output = "";
		let error = "";
		const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
		child.stdout.on("data", (chunk: Buffer) => {
			if (output.length < maxBytes)
				output += chunk.toString().slice(0, maxBytes - output.length);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			if (error.length < 8_000)
				error += chunk.toString().slice(0, 8_000 - error.length);
		});
		child.on("error", reject);
		child.on("close", (code) => {
			clearTimeout(timer);
			if (code === 0) resolvePromise(output.trim());
			else reject(new Error(`${command} exited with ${code}: ${error}`));
		});
	});
}
