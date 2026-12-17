import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	lstat,
	mkdir,
	readFile,
	realpath,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { dirname, extname, join, resolve, sep } from "node:path";
import type {
	DesignAnnotation,
	ImageWorkflowReference,
	RunArtifact,
} from "@hitchquill/protocol";

export type BrowserAction =
	| { type: "navigate"; url: string }
	| { type: "click"; selector: string }
	| { type: "type"; selector: string; text: string }
	| { type: "scroll"; x: number; y: number }
	| { type: "screenshot" }
	| { type: "inspect-console" }
	| { type: "inspect-network" }
	| { type: "inspect-dom" }
	| { type: "inspect-accessibility" }
	| { type: "inspect-runtime" }
	| {
			type: "set-viewport";
			width: number;
			height: number;
			deviceScaleFactor?: number;
			mobile?: boolean;
	  };

export type BrowserControlState = "agent" | "user";

export type BrowserActionRecord = {
	action: Omit<BrowserAction, "text"> & { text?: string };
	at: string;
	result?: unknown;
};

export type BrowserAdapter = {
	execute(
		sessionId: string,
		action: BrowserAction,
		signal?: AbortSignal,
	): Promise<unknown>;
	close(sessionId: string): Promise<void>;
};

export class BrowserSessionManager {
	private readonly sessions = new Map<
		string,
		{
			currentUrl?: string;
			actions: BrowserActionRecord[];
			control: BrowserControlState;
			viewport: {
				width: number;
				height: number;
				deviceScaleFactor: number;
				mobile: boolean;
			};
		}
	>();

	constructor(
		private readonly adapter: BrowserAdapter,
		private readonly allowedHosts: string[],
		private readonly approve: (
			action: BrowserAction,
			reason: string,
		) => Promise<boolean>,
		private readonly secretPatterns: Array<string | RegExp> = [],
	) {}

	create(): string {
		const id = randomUUID();
		this.sessions.set(id, {
			actions: [],
			control: "agent",
			viewport: {
				width: 1280,
				height: 720,
				deviceScaleFactor: 1,
				mobile: false,
			},
		});
		return id;
	}

	async execute(
		id: string,
		action: BrowserAction,
		signal?: AbortSignal,
	): Promise<unknown> {
		const session = this.sessions.get(id);
		if (!session) throw new Error("browser session not found");
		if (session.control !== "agent")
			throw new Error("browser is under user control");
		let requestedUrl: string | undefined;
		if (action.type === "navigate") {
			const url = new URL(action.url);
			if (!["http:", "https:"].includes(url.protocol))
				throw new Error("browser navigation requires HTTP(S)");
			if (!this.allowedHosts.includes(url.hostname))
				throw new Error("browser host is not allowed");
			if (
				url.username ||
				url.password ||
				hasSecret(url.toString(), this.secretPatterns)
			)
				throw new Error("browser navigation contains protected credentials");
			requestedUrl = url.toString();
		}
		if (action.type === "type") {
			if (sensitiveSelector(action.selector))
				throw new Error("browser cannot type into a secret field");
			if (hasSecret(action.text, this.secretPatterns))
				throw new Error("browser input contains a protected secret");
		}
		if (
			!["navigate", "set-viewport"].includes(action.type) &&
			!session.currentUrl
		)
			throw new Error("browser interaction requires an approved navigation");
		if (
			action.type !== "set-viewport" &&
			!(await this.approve(action, "browser interaction requires approval"))
		)
			throw new Error("browser interaction denied");
		const result = await this.adapter.execute(id, action, signal);
		const reportsDownload =
			result &&
			typeof result === "object" &&
			"download" in result &&
			result.download === true;
		if (
			reportsDownload &&
			!(await this.approve(action, "browser download requires approval"))
		)
			throw new Error("browser download denied");
		const observedUrl =
			result &&
			typeof result === "object" &&
			"currentUrl" in result &&
			typeof result.currentUrl === "string"
				? new URL(result.currentUrl)
				: undefined;
		if (
			observedUrl &&
			(!["http:", "https:"].includes(observedUrl.protocol) ||
				!this.allowedHosts.includes(observedUrl.hostname))
		)
			throw new Error("browser adapter redirected to a disallowed host");
		if (requestedUrl)
			session.currentUrl = observedUrl?.toString() ?? requestedUrl;
		if (action.type === "set-viewport") {
			if (
				action.width < 320 ||
				action.width > 7680 ||
				action.height < 200 ||
				action.height > 4320
			)
				throw new Error("browser viewport is out of range");
			session.viewport = {
				width: action.width,
				height: action.height,
				deviceScaleFactor: action.deviceScaleFactor ?? 1,
				mobile: action.mobile ?? false,
			};
		}
		const recordedAction =
			action.type === "type"
				? { ...action, text: `[redacted ${action.text.length} chars]` }
				: structuredClone(action);
		session.actions.push({
			action: recordedAction,
			at: new Date().toISOString(),
			result: redactBrowserValue(result, this.secretPatterns),
		});
		return result;
	}

	takeover(id: string): ReturnType<BrowserSessionManager["snapshot"]> {
		const session = this.sessions.get(id);
		if (!session) throw new Error("browser session not found");
		session.control = "user";
		return this.snapshot(id);
	}

	returnControl(id: string): ReturnType<BrowserSessionManager["snapshot"]> {
		const session = this.sessions.get(id);
		if (!session) throw new Error("browser session not found");
		session.control = "agent";
		return this.snapshot(id);
	}

	snapshot(id: string) {
		const session = this.sessions.get(id);
		if (!session) throw new Error("browser session not found");
		return structuredClone(session);
	}

	async close(id: string): Promise<void> {
		if (!this.sessions.delete(id)) return;
		await this.adapter.close(id);
	}
}

export type BrowserArtifactKind =
	| "screenshot"
	| "video"
	| "log"
	| "trace"
	| "accessibility";

export class BrowserArtifactStore {
	private readonly artifacts = new Map<string, RunArtifact>();

	constructor(private readonly root: string) {}

	async capture(input: {
		runId: string;
		browserId: string;
		kind: BrowserArtifactKind;
		data: Uint8Array | string;
		mediaType?: string;
		label?: string;
		retentionDays?: number;
		share?: "private" | "workspace" | "link";
		metadata?: Record<string, unknown>;
	}): Promise<RunArtifact> {
		const bytes =
			typeof input.data === "string"
				? Buffer.from(input.data, "utf8")
				: Buffer.from(input.data);
		const id = randomUUID();
		const extension = artifactExtension(input.kind, input.mediaType);
		const relative = join(input.runId, `${id}.${extension}`);
		await mkdir(this.root, { recursive: true, mode: 0o700 });
		const target = await safePath(this.root, relative);
		await mkdir(dirname(target), { recursive: true, mode: 0o700 });
		await writeFile(target, bytes, { mode: 0o600, flag: "wx" });
		const createdAt = new Date();
		const retentionDays = input.retentionDays ?? 30;
		const artifact: RunArtifact = {
			id,
			kind:
				input.kind === "accessibility" || input.kind === "trace"
					? "report"
					: input.kind,
			uri: `file://${target}`,
			label: input.label ?? `Browser ${input.kind}`,
			digest: createHash("sha256").update(bytes).digest("hex"),
			createdAt: createdAt.toISOString(),
			mediaType: input.mediaType ?? defaultArtifactMediaType(input.kind),
			sizeBytes: bytes.byteLength,
			retention: {
				expiresAt: new Date(
					createdAt.getTime() + retentionDays * 86_400_000,
				).toISOString(),
				policy: "run",
				share: input.share ?? "private",
			},
			metadata: { browserId: input.browserId, ...input.metadata },
		};
		this.artifacts.set(id, artifact);
		return structuredClone(artifact);
	}

	get(id: string): RunArtifact | undefined {
		const artifact = this.artifacts.get(id);
		return artifact ? structuredClone(artifact) : undefined;
	}

	compare(beforeId: string, afterId: string) {
		const before = this.artifacts.get(beforeId);
		const after = this.artifacts.get(afterId);
		if (!before || !after) throw new Error("browser artifact not found");
		return {
			before: structuredClone(before),
			after: structuredClone(after),
			changed: before.digest !== after.digest,
			sizeDelta: (after.sizeBytes ?? 0) - (before.sizeBytes ?? 0),
		};
	}
}

function sensitiveSelector(selector: string): boolean {
	return /password|passwd|secret|api[-_]?key|access[-_]?token|authorization/i.test(
		selector,
	);
}

function hasSecret(value: string, patterns: Array<string | RegExp>): boolean {
	return patterns.some((pattern) =>
		typeof pattern === "string"
			? pattern.length > 0 && value.includes(pattern)
			: new RegExp(pattern.source, pattern.flags.replace("g", "")).test(value),
	);
}

function redactBrowserValue(
	value: unknown,
	patterns: Array<string | RegExp>,
): unknown {
	if (typeof value === "string") {
		let redacted = value;
		for (const pattern of patterns) {
			redacted = redacted.replace(
				typeof pattern === "string" ? pattern : pattern,
				"[REDACTED]",
			);
		}
		return redacted;
	}
	if (Array.isArray(value))
		return value.map((item) => redactBrowserValue(item, patterns));
	if (value && typeof value === "object")
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [
				key,
				redactBrowserValue(item, patterns),
			]),
		);
	return value;
}

function artifactExtension(
	kind: BrowserArtifactKind,
	mediaType?: string,
): string {
	if (mediaType === "image/jpeg") return "jpg";
	if (mediaType === "video/quicktime") return "mov";
	if (mediaType === "video/mp4") return "mp4";
	if (kind === "screenshot") return "png";
	if (kind === "video") return "webm";
	return "json";
}

function defaultArtifactMediaType(kind: BrowserArtifactKind): string {
	if (kind === "screenshot") return "image/png";
	if (kind === "video") return "video/webm";
	return "application/json";
}

export type DesignSelection = {
	url: string;
	selector: string;
	bounds: { x: number; y: number; width: number; height: number };
	component?: string;
	source?: { path: string; line: number; column: number };
	computedStyles: Record<string, string>;
	screenshotDigest?: string;
};

export function validateDesignSelection(
	selection: DesignSelection,
	workspaceRoot: string,
): DesignSelection {
	if (selection.bounds.width < 0 || selection.bounds.height < 0)
		throw new Error("design selection bounds are invalid");
	if (
		selection.source &&
		!resolve(workspaceRoot, selection.source.path).startsWith(
			`${resolve(workspaceRoot)}/`,
		)
	)
		throw new Error("design source is outside workspace");
	return structuredClone(selection);
}

const FORBIDDEN_CANVAS = [
	/\beval\s*\(/,
	/\bnew\s+Function\b/,
	/\bchild_process\b/,
	/\bnode:/,
	/\bfetch\s*\(/,
	/\bXMLHttpRequest\b/,
	/\bWebSocket\b/,
	/\bEventSource\b/,
	/\bnavigator\s*\.\s*sendBeacon\b/,
	/\brequire\s*\(/,
	/\bimport\.meta\b/,
	/\bimport\s*\(\s*[^'"]/,
];

export async function saveCanvas(input: {
	workspaceRoot: string;
	path: string;
	source: string;
	allowedImports?: string[];
}): Promise<{ path: string; digest: string }> {
	validateCanvasSource(input.source, input.allowedImports);
	if (!input.path.endsWith(".canvas.tsx"))
		throw new Error("canvas path must end with .canvas.tsx");
	const target = await safePath(input.workspaceRoot, input.path);
	await mkdir(dirname(target), { recursive: true });
	await writeFile(target, input.source, { flag: "wx" });
	return {
		path: input.path,
		digest: createHash("sha256").update(input.source).digest("hex"),
	};
}

export async function updateCanvas(input: {
	workspaceRoot: string;
	path: string;
	source: string;
	expectedDigest: string;
	allowedImports?: string[];
}): Promise<{ path: string; digest: string }> {
	validateCanvasSource(input.source, input.allowedImports);
	if (!input.path.endsWith(".canvas.tsx"))
		throw new Error("canvas path must end with .canvas.tsx");
	const target = await safePath(input.workspaceRoot, input.path);
	const existing = await readFile(target, "utf8");
	const currentDigest = createHash("sha256").update(existing).digest("hex");
	if (currentDigest !== input.expectedDigest)
		throw new Error("canvas digest mismatch");
	await writeFile(target, input.source);
	return {
		path: input.path,
		digest: createHash("sha256").update(input.source).digest("hex"),
	};
}

function validateCanvasSource(
	source: string,
	allowedImports: string[] | undefined,
): void {
	for (const pattern of FORBIDDEN_CANVAS) {
		if (pattern.test(source))
			throw new Error(
				`canvas source violates sandbox policy: ${pattern.source}`,
			);
	}
	const imports = [
		...source.matchAll(
			/(?:import|export)\s+(?:[\s\S]*?\sfrom\s+)?["']([^"']+)["']/g,
		),
	].map((match) => match[1] ?? "");
	const allowed = new Set(
		allowedImports ?? ["react", "cursor/canvas", "hitchquill/canvas"],
	);
	if (imports.some((specifier) => !allowed.has(specifier)))
		throw new Error("canvas import is not allowlisted");
}

export type ImageAttachment = {
	id: string;
	mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
	data: Uint8Array;
	source: "paste" | "drop" | "screenshot" | "generated";
	digest: string;
};

export function createImageAttachment(input: {
	mimeType: ImageAttachment["mimeType"];
	data: Uint8Array;
	source: ImageAttachment["source"];
	maxBytes?: number;
}): ImageAttachment {
	if (input.data.byteLength > (input.maxBytes ?? 10 * 1024 * 1024))
		throw new Error("image exceeds configured size limit");
	return {
		id: randomUUID(),
		...input,
		data: new Uint8Array(input.data),
		digest: createHash("sha256").update(input.data).digest("hex"),
	};
}

export async function saveImageWorkflowArtifact(input: {
	workspaceRoot: string;
	outputPath: string;
	data: Uint8Array;
	mimeType: "image/png" | "image/jpeg" | "image/webp";
	operation: "generate" | "edit";
	provider: { id: string; kind: string; host: string };
	prompt: string;
	references: ImageWorkflowReference[];
	annotations: DesignAnnotation[];
	createdAt?: string;
	maxBytes?: number;
}): Promise<{ path: string; metadataPath: string; digest: string }> {
	if (input.data.byteLength === 0)
		throw new Error("provider returned an empty image");
	if (input.data.byteLength > (input.maxBytes ?? 25 * 1024 * 1024))
		throw new Error("provider image exceeds configured size limit");
	const expectedExtension = {
		"image/png": ".png",
		"image/jpeg": ".jpg",
		"image/webp": ".webp",
	}[input.mimeType];
	if (
		![
			expectedExtension,
			input.mimeType === "image/jpeg" ? ".jpeg" : "",
		].includes(extname(input.outputPath).toLowerCase())
	)
		throw new Error(`image output path must use ${expectedExtension}`);
	assertImageSignature(input.data, input.mimeType);
	for (const annotation of input.annotations) {
		if (annotation.source)
			await safePath(input.workspaceRoot, annotation.source.path);
	}
	for (const reference of input.references) {
		for (const annotation of reference.annotations) {
			if (annotation.source)
				await safePath(input.workspaceRoot, annotation.source.path);
		}
	}
	const target = await safePath(input.workspaceRoot, input.outputPath);
	const metadataPath = `${input.outputPath}.hitchquill.json`;
	const metadataTarget = await safePath(input.workspaceRoot, metadataPath);
	await mkdir(dirname(target), { recursive: true });
	const digest = createHash("sha256").update(input.data).digest("hex");
	const metadata = {
		schemaVersion: 1,
		operation: input.operation,
		createdAt: input.createdAt ?? new Date().toISOString(),
		path: input.outputPath,
		mimeType: input.mimeType,
		digest,
		provider: input.provider,
		promptDigest: createHash("sha256").update(input.prompt).digest("hex"),
		references: input.references.map((reference) => ({
			mimeType: reference.mimeType,
			label: reference.label,
			sourceUri: sanitizeSourceUri(reference.sourceUri),
			digest: createHash("sha256")
				.update(Buffer.from(reference.dataBase64, "base64"))
				.digest("hex"),
			annotations: reference.annotations,
		})),
		annotations: input.annotations,
	};
	await writeFile(target, input.data, { flag: "wx" });
	try {
		await writeFile(metadataTarget, `${JSON.stringify(metadata, null, 2)}\n`, {
			flag: "wx",
		});
	} catch (error) {
		await rm(target, { force: true });
		throw error;
	}
	return { path: input.outputPath, metadataPath, digest };
}

function assertImageSignature(
	data: Uint8Array,
	mimeType: "image/png" | "image/jpeg" | "image/webp",
): void {
	const matches =
		mimeType === "image/png"
			? data.length >= 8 &&
				Buffer.from(data.subarray(0, 8)).equals(
					Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
				)
			: mimeType === "image/jpeg"
				? data[0] === 0xff &&
					data[1] === 0xd8 &&
					data[data.length - 2] === 0xff &&
					data[data.length - 1] === 0xd9
				: data.length >= 12 &&
					Buffer.from(data.subarray(0, 4)).toString("ascii") === "RIFF" &&
					Buffer.from(data.subarray(8, 12)).toString("ascii") === "WEBP";
	if (!matches)
		throw new Error(`provider response is not a valid ${mimeType} image`);
}

function sanitizeSourceUri(value: string | undefined): string | undefined {
	if (!value) return undefined;
	try {
		const url = new URL(value);
		if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
		url.username = "";
		url.password = "";
		url.search = "";
		url.hash = "";
		return url.toString();
	} catch {
		return undefined;
	}
}

export type NotebookOutput =
	| { output_type: "stream"; name: "stdout" | "stderr"; text: string[] }
	| {
			output_type: "error";
			ename: string;
			evalue: string;
			traceback: string[];
	  }
	| {
			output_type: "display_data" | "execute_result";
			data: Record<string, unknown>;
			metadata: Record<string, unknown>;
			execution_count?: number | null;
	  };

export type NotebookCell = {
	id?: string;
	cell_type: "code" | "markdown" | "raw";
	source: string[];
	metadata: Record<string, unknown>;
	execution_count?: number | null;
	outputs?: NotebookOutput[];
};
export type Notebook = {
	nbformat: number;
	nbformat_minor: number;
	metadata: Record<string, unknown>;
	cells: NotebookCell[];
};

export type NotebookCellReference = { id: string } | { index: number };
export type NotebookCellEdit = NotebookCellReference & { source: string };
export type NotebookCellDiff = {
	cellId?: string;
	index: number;
	cellType: NotebookCell["cell_type"];
	before: string;
	after: string;
	outputsInvalidated: boolean;
};
export type NotebookEditPreview = {
	path: string;
	beforeDigest: string;
	afterDigest: string;
	cells: NotebookCellDiff[];
};

export type KernelEvent =
	| { type: "stdout" | "stderr"; text: string }
	| { type: "display"; data: Record<string, unknown> }
	| { type: "error"; name: string; message: string; traceback?: string[] };

export type KernelAdapter = {
	execute(input: {
		language: string;
		source: string;
		path: string;
		cellId?: string;
		signal?: AbortSignal;
	}): AsyncIterable<KernelEvent>;
};

/** A local, non-persistent Python kernel adapter. The daemon still owns policy
 * and sandbox approval; this adapter only translates a cell into bounded kernel
 * events and never receives credentials or an inherited environment. */
export class PythonKernelAdapter implements KernelAdapter {
	constructor(private readonly command = "python3") {}

	async *execute(input: {
		language: string;
		source: string;
		path: string;
		cellId?: string;
		signal?: AbortSignal;
	}): AsyncIterable<KernelEvent> {
		if (!/^python(?:3)?$/i.test(input.language))
			throw new Error(
				`unsupported notebook kernel language: ${input.language}`,
			);
		const child = spawn(this.command, ["-c", input.source], {
			cwd: dirname(input.path),
			env: { PATH: process.env.PATH ?? "" },
			stdio: ["ignore", "pipe", "pipe"],
		});
		const events: KernelEvent[] = [];
		let wake: (() => void) | undefined;
		let complete = false;
		let failure: Error | undefined;
		const push = (event: KernelEvent) => {
			events.push(event);
			wake?.();
			wake = undefined;
		};
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (text: string) => push({ type: "stdout", text }));
		child.stderr.on("data", (text: string) => push({ type: "stderr", text }));
		child.once("error", (error) => {
			failure = error;
			complete = true;
			wake?.();
		});
		child.once("close", (code, signal) => {
			if (code && code !== 0)
				push({
					type: "error",
					name: "KernelProcessError",
					message: `kernel exited with code ${code}${signal ? ` (${signal})` : ""}`,
				});
			complete = true;
			wake?.();
		});
		const abort = () => child.kill("SIGTERM");
		input.signal?.addEventListener("abort", abort, { once: true });
		try {
			while (!complete || events.length > 0) {
				const event = events.shift();
				if (event) yield event;
				else if (!complete)
					await new Promise<void>((resolve) => {
						wake = resolve;
					});
			}
			if (failure) throw failure;
			if (input.signal?.aborted)
				throw input.signal.reason ?? new Error("notebook execution cancelled");
		} finally {
			input.signal?.removeEventListener("abort", abort);
		}
	}
}

export class NotebookEditor {
	constructor(private readonly workspaceRoot: string) {}

	async read(path: string): Promise<Notebook> {
		if (extname(path) !== ".ipynb") throw new Error("notebook must be .ipynb");
		const notebook = JSON.parse(
			await readFile(await safePath(this.workspaceRoot, path), "utf8"),
		) as Notebook;
		if (!Array.isArray(notebook.cells) || notebook.nbformat < 4)
			throw new Error("unsupported notebook format");
		return structuredClone(notebook);
	}

	async snapshot(path: string): Promise<{
		path: string;
		digest: string;
		notebook: Notebook;
	}> {
		const target = await this.notebookPath(path);
		const source = await readFile(target, "utf8");
		return { path, digest: digest(source), notebook: parseNotebook(source) };
	}

	async previewEdits(
		path: string,
		edits: NotebookCellEdit[],
		expectedDigest?: string,
	): Promise<NotebookEditPreview> {
		if (edits.length === 0) throw new Error("notebook edit requires a cell");
		const target = await this.notebookPath(path);
		const before = await readFile(target, "utf8");
		const beforeDigest = digest(before);
		if (expectedDigest && expectedDigest !== beforeDigest)
			throw new Error("stale notebook edit");
		const notebook = parseNotebook(before);
		const cells = edits.map((edit) => {
			const index = findCell(notebook, edit);
			const cell = notebook.cells[index];
			if (!cell) throw new Error("notebook cell does not exist");
			const previous = cell.source.join("");
			const changed = previous !== edit.source;
			cell.source = splitCellSource(edit.source);
			if (changed && cell.cell_type === "code") {
				cell.execution_count = null;
				cell.outputs = [];
			}
			return {
				...(cell.id ? { cellId: cell.id } : {}),
				index,
				cellType: cell.cell_type,
				before: previous,
				after: edit.source,
				outputsInvalidated: changed && cell.cell_type === "code",
			};
		});
		return {
			path,
			beforeDigest,
			afterDigest: digest(serializeNotebook(notebook)),
			cells,
		};
	}

	async applyEdits(
		path: string,
		edits: NotebookCellEdit[],
		expectedDigest: string,
	): Promise<NotebookEditPreview> {
		const preview = await this.previewEdits(path, edits, expectedDigest);
		const target = await this.notebookPath(path);
		const notebook = parseNotebook(await readFile(target, "utf8"));
		for (const edit of edits) {
			const cell = notebook.cells[findCell(notebook, edit)];
			if (!cell) throw new Error("notebook cell does not exist");
			const changed = cell.source.join("") !== edit.source;
			cell.source = splitCellSource(edit.source);
			if (changed && cell.cell_type === "code") {
				cell.execution_count = null;
				cell.outputs = [];
			}
		}
		await atomicStaleWrite(target, serializeNotebook(notebook), expectedDigest);
		return preview;
	}

	async editCell(
		path: string,
		index: number,
		source: string,
		expectedDigest?: string,
	): Promise<{ beforeDigest: string; afterDigest: string }> {
		const snapshot = await this.snapshot(path);
		const beforeDigest = snapshot.digest;
		if (expectedDigest && expectedDigest !== beforeDigest)
			throw new Error("stale notebook edit");
		const result = await this.applyEdits(
			path,
			[{ index, source }],
			beforeDigest,
		);
		return {
			beforeDigest,
			afterDigest: result.afterDigest,
		};
	}

	async executeCell(input: {
		path: string;
		cell: NotebookCellReference;
		expectedDigest: string;
		adapter: KernelAdapter;
		language?: string;
		maxOutputBytes?: number;
		signal?: AbortSignal;
	}): Promise<{
		path: string;
		cellId?: string;
		index: number;
		beforeDigest: string;
		afterDigest: string;
		executionCount: number;
		outputs: NotebookOutput[];
		evidence: { criterion: string; artifact: string; digest: string };
	}> {
		const target = await this.notebookPath(input.path);
		const before = await readFile(target, "utf8");
		if (digest(before) !== input.expectedDigest)
			throw new Error("stale notebook execution");
		const notebook = parseNotebook(before);
		const index = findCell(notebook, input.cell);
		const cell = notebook.cells[index];
		if (!cell || cell.cell_type !== "code")
			throw new Error("notebook execution requires a code cell");
		const outputs: NotebookOutput[] = [];
		let capturedBytes = 0;
		const maxOutputBytes = input.maxOutputBytes ?? 1_000_000;
		for await (const event of input.adapter.execute({
			language: input.language ?? notebookLanguage(notebook),
			source: cell.source.join(""),
			path: target,
			...(cell.id ? { cellId: cell.id } : {}),
			signal: input.signal,
		})) {
			const eventBytes = Buffer.byteLength(JSON.stringify(event), "utf8");
			if (capturedBytes + eventBytes > maxOutputBytes)
				throw new Error("notebook output exceeds configured size limit");
			capturedBytes += eventBytes;
			appendKernelOutput(outputs, event);
		}
		const executionCount =
			Math.max(0, ...notebook.cells.map((item) => item.execution_count ?? 0)) +
			1;
		cell.execution_count = executionCount;
		cell.outputs = outputs;
		const after = serializeNotebook(notebook);
		await atomicStaleWrite(target, after, input.expectedDigest);
		const afterDigest = digest(after);
		const fragment = cell.id
			? `cell=${encodeURIComponent(cell.id)}`
			: `index=${index}`;
		return {
			path: input.path,
			...(cell.id ? { cellId: cell.id } : {}),
			index,
			beforeDigest: input.expectedDigest,
			afterDigest,
			executionCount,
			outputs: structuredClone(outputs),
			evidence: {
				criterion: `notebook:${input.path}:${fragment}`,
				artifact: `notebook://${encodeURIComponent(input.path)}#${fragment}`,
				digest: afterDigest,
			},
		};
	}

	private async notebookPath(path: string): Promise<string> {
		if (extname(path) !== ".ipynb") throw new Error("notebook must be .ipynb");
		return safePath(this.workspaceRoot, path);
	}
}

function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function parseNotebook(source: string): Notebook {
	const notebook = JSON.parse(source) as Notebook;
	if (!Array.isArray(notebook.cells) || notebook.nbformat < 4)
		throw new Error("unsupported notebook format");
	for (const cell of notebook.cells) {
		if (!cell || !["code", "markdown", "raw"].includes(cell.cell_type))
			throw new Error("unsupported notebook cell");
		if (!Array.isArray(cell.source))
			throw new Error("invalid notebook cell source");
	}
	return notebook;
}

function serializeNotebook(notebook: Notebook): string {
	return `${JSON.stringify(notebook, null, 1)}\n`;
}

function splitCellSource(source: string): string[] {
	return source.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function findCell(
	notebook: Notebook,
	reference: NotebookCellReference,
): number {
	const index =
		"id" in reference
			? notebook.cells.findIndex((cell) => cell.id === reference.id)
			: reference.index;
	if (!Number.isInteger(index) || index < 0 || index >= notebook.cells.length)
		throw new Error("notebook cell does not exist");
	return index;
}

function notebookLanguage(notebook: Notebook): string {
	const languageInfo = notebook.metadata.language_info;
	if (
		languageInfo &&
		typeof languageInfo === "object" &&
		"name" in languageInfo &&
		typeof languageInfo.name === "string"
	)
		return languageInfo.name;
	const kernelspec = notebook.metadata.kernelspec;
	if (
		kernelspec &&
		typeof kernelspec === "object" &&
		"language" in kernelspec &&
		typeof kernelspec.language === "string"
	)
		return kernelspec.language;
	return "python";
}

function appendKernelOutput(
	outputs: NotebookOutput[],
	event: KernelEvent,
): void {
	if (event.type === "stdout" || event.type === "stderr") {
		const prior = outputs.at(-1);
		if (prior?.output_type === "stream" && prior.name === event.type) {
			prior.text.push(event.text);
			return;
		}
		outputs.push({
			output_type: "stream",
			name: event.type,
			text: [event.text],
		});
		return;
	}
	if (event.type === "display") {
		outputs.push({
			output_type: "display_data",
			data: event.data,
			metadata: {},
		});
		return;
	}
	if (event.type !== "error") return;
	outputs.push({
		output_type: "error",
		ename: event.name,
		evalue: event.message,
		traceback: event.traceback ?? [],
	});
}

async function atomicStaleWrite(
	target: string,
	content: string,
	expectedDigest: string,
): Promise<void> {
	const temporary = `${target}.hitchquill-${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
		const current = await readFile(target, "utf8");
		if (digest(current) !== expectedDigest)
			throw new Error("stale notebook edit");
		await rename(temporary, target);
	} finally {
		await rm(temporary, { force: true });
	}
}

async function safePath(workspaceRoot: string, path: string): Promise<string> {
	const root = await realpath(resolve(workspaceRoot));
	const target = resolve(root, path);
	if (target !== root && !target.startsWith(`${root}${sep}`))
		throw new Error("path is outside workspace");
	let cursor = target;
	while (cursor !== root) {
		try {
			if ((await lstat(cursor)).isSymbolicLink()) {
				const linked = await realpath(cursor);
				if (linked !== root && !linked.startsWith(`${root}${sep}`))
					throw new Error("path escapes workspace through a symlink");
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		cursor = dirname(cursor);
	}
	return target;
}
