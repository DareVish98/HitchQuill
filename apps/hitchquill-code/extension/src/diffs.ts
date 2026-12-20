import { createHash } from "node:crypto";
import * as vscode from "vscode";
import { showModalWarning } from "./dialogs";
import type { AgentEvent, DaemonClient } from "./rpc";

type HunkDecision = "pending" | "accepted" | "rejected";

interface PreviewFile {
	path: string;
	beforeHash: string;
	afterHash: string;
	before: string;
	after: string;
	unified: string;
	hunks: Array<{
		index: number;
		oldStart: number;
		newStart: number;
		header: string;
		decision: HunkDecision;
	}>;
}

interface ProposedDiff {
	requestId: string;
	sessionId: string;
	runId: string;
	files: PreviewFile[];
}

interface ReviewTarget {
	requestId: string;
	path: string;
	hunkIndex?: number;
}

export class DiffManager
	implements
		vscode.TextDocumentContentProvider,
		vscode.CodeLensProvider,
		vscode.Disposable
{
	static readonly originalScheme = "hitchquill-diff-original";
	static readonly proposedScheme = "hitchquill-diff-proposed";
	private readonly changed = new vscode.EventEmitter<vscode.Uri>();
	readonly onDidChange = this.changed.event;
	private readonly codeLensesChanged = new vscode.EventEmitter<void>();
	readonly onDidChangeCodeLenses = this.codeLensesChanged.event;
	private readonly diffs = new Map<string, ProposedDiff>();
	private current: ProposedDiff | undefined;

	constructor(
		private readonly daemon: DaemonClient,
		// Explicit repo root for resolving relative diff paths. Defaults to
		// the first workspace folder, same as before -- but a window with
		// more than one folder mounted (the Agents window's
		// RepoWorkspaceRegistry constructs one DiffManager per mounted repo)
		// must pin each instance to its own repo, or a secondary repo's
		// diffs get checked against workspaceFolders[0]'s files instead of
		// its own.
		private readonly workspaceRootOverride?: string,
		private readonly options: { publishContext?: boolean } = {},
	) {}

	private publishContext(key: string, value: boolean): void {
		if (this.options.publishContext === false) return;
		void vscode.commands.executeCommand("setContext", key, value);
	}

	register(sessionId: string, runId: string, event: AgentEvent): void {
		if (event.type !== "edit_preview" || !event.preview) return;
		const preview = event.preview;
		const files = (preview.files ?? []).map((file) => ({
			...file,
			hunks: parseHunks(file.unified),
		}));
		if (files.length === 0) return;
		const diff = {
			requestId: preview.requestId,
			sessionId,
			runId,
			files,
		};
		this.diffs.set(preview.requestId, diff);
		this.current = diff;
		this.publishContext("hitchquill.hasPendingEdits", true);
	}

	async preview(id?: string, path?: string): Promise<void> {
		const diff = (id && this.diffs.get(id)) || this.current;
		if (!diff) {
			void vscode.window.showInformationMessage(
				"HitchQuill has no pending edits.",
			);
			return;
		}
		const file = diff.files.find((item) => item.path === path) ?? diff.files[0];
		const original = reviewUri(
			DiffManager.originalScheme,
			diff.requestId,
			file.path,
		);
		const proposed = reviewUri(
			DiffManager.proposedScheme,
			diff.requestId,
			file.path,
		);
		this.changed.fire(original);
		this.changed.fire(proposed);
		await vscode.commands.executeCommand(
			"vscode.diff",
			original,
			proposed,
			`HitchQuill Review · ${file.path}`,
			{ preview: true },
		);
	}

	async apply(id?: string): Promise<void> {
		const diff = (id && this.diffs.get(id)) || this.current;
		if (!diff) return;
		for (const file of diff.files)
			for (const hunk of file.hunks) hunk.decision = "accepted";
		await this.applySelected(diff.requestId);
	}

	async applySelected(id?: string): Promise<void> {
		const diff = (id && this.diffs.get(id)) || this.current;
		if (!diff) return;
		const acceptedHunks = diff.files
			.map((file) => ({
				path: file.path,
				hunkIndexes: file.hunks
					.filter((hunk) => hunk.decision === "accepted")
					.map((hunk) => hunk.index),
			}))
			.filter((selection) => selection.hunkIndexes.length > 0);
		if (acceptedHunks.length === 0) {
			const answer = await showModalWarning(
				"No hunks are accepted. Reject the entire HitchQuill edit?",
				{ modal: true },
				"Reject Edit",
			);
			if (answer === "Reject Edit") await this.reject(diff.requestId);
			return;
		}
		const pending = diff.files.reduce(
			(count, file) =>
				count + file.hunks.filter((hunk) => hunk.decision === "pending").length,
			0,
		);
		const answer = await showModalWarning(
			`Apply ${acceptedHunks.reduce((sum, file) => sum + file.hunkIndexes.length, 0)} accepted hunk(s)?${pending ? ` ${pending} undecided hunk(s) will be rejected.` : ""}`,
			{ modal: true },
			"Apply Accepted",
		);
		if (answer !== "Apply Accepted") return;
		const stale = await this.staleFiles(
			diff,
			acceptedHunks.map(({ path }) => path),
		);
		if (stale.length > 0) {
			void vscode.window.showErrorMessage(
				`HitchQuill did not apply the review because these files changed after preview: ${stale.join(", ")}. Request a fresh preview.`,
			);
			return;
		}
		await this.daemon.decideApproval(
			diff.sessionId,
			diff.runId,
			diff.requestId,
			true,
			"this-time",
			{ acceptedHunks },
		);
		this.complete(diff);
		void vscode.window.showInformationMessage(
			"Accepted HitchQuill hunks are being applied atomically. Rejected hunks remain unapplied.",
		);
	}

	async reject(id?: string): Promise<void> {
		const diff = (id && this.diffs.get(id)) || this.current;
		if (!diff) return;
		await this.daemon.decideApproval(
			diff.sessionId,
			diff.runId,
			diff.requestId,
			false,
		);
		this.complete(diff);
	}

	decideHunk(
		target: ReviewTarget,
		decision: Exclude<HunkDecision, "pending">,
	): void {
		const file = this.fileFor(target);
		const hunk = file?.hunks[target.hunkIndex ?? -1];
		if (!file || !hunk) return;
		hunk.decision = decision;
		this.refresh(target.requestId, target.path);
	}

	decideFile(
		target: ReviewTarget,
		decision: Exclude<HunkDecision, "pending">,
	): void {
		const file = this.fileFor(target);
		if (!file) return;
		for (const hunk of file.hunks) hunk.decision = decision;
		this.refresh(target.requestId, target.path);
	}

	provideTextDocumentContent(uri: vscode.Uri): string {
		const target = targetFromUri(uri);
		const file = target && this.fileFor(target);
		if (!file) return "";
		return uri.scheme === DiffManager.originalScheme ? file.before : file.after;
	}

	provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
		if (document.uri.scheme !== DiffManager.proposedScheme) return [];
		const target = targetFromUri(document.uri);
		const file = target && this.fileFor(target);
		if (!target || !file) return [];
		const top = new vscode.Range(0, 0, 0, 0);
		const lenses = [
			new vscode.CodeLens(top, {
				title: "Accept file",
				command: "hitchquill.acceptEditFile",
				arguments: [target],
			}),
			new vscode.CodeLens(top, {
				title: "Reject file",
				command: "hitchquill.rejectEditFile",
				arguments: [target],
			}),
			new vscode.CodeLens(top, {
				title: "Apply accepted hunks",
				command: "hitchquill.applySelectedEdits",
				arguments: [target.requestId],
			}),
			// The app layout has no editor title bar, where Reject used to be.
			new vscode.CodeLens(top, {
				title: "Reject every change",
				command: "hitchquill.rejectDiff",
				arguments: [target.requestId],
			}),
		];
		for (const hunk of file.hunks) {
			const range = new vscode.Range(
				Math.max(0, hunk.newStart - 1),
				0,
				Math.max(0, hunk.newStart - 1),
				0,
			);
			const hunkTarget = { ...target, hunkIndex: hunk.index };
			lenses.push(
				new vscode.CodeLens(range, {
					title:
						hunk.decision === "accepted" ? "✓ Accepted hunk" : "Accept hunk",
					command: "hitchquill.acceptEditHunk",
					arguments: [hunkTarget],
				}),
				new vscode.CodeLens(range, {
					title:
						hunk.decision === "rejected" ? "✕ Rejected hunk" : "Reject hunk",
					command: "hitchquill.rejectEditHunk",
					arguments: [hunkTarget],
				}),
			);
		}
		return lenses;
	}

	dispose(): void {
		this.changed.dispose();
		this.codeLensesChanged.dispose();
	}

	private fileFor(target: ReviewTarget): PreviewFile | undefined {
		return this.diffs
			.get(target.requestId)
			?.files.find((file) => file.path === target.path);
	}

	private refresh(requestId: string, path: string): void {
		this.changed.fire(reviewUri(DiffManager.proposedScheme, requestId, path));
		this.codeLensesChanged.fire();
	}

	private complete(diff: ProposedDiff): void {
		this.diffs.delete(diff.requestId);
		if (this.current?.requestId === diff.requestId) {
			this.current = [...this.diffs.values()].at(-1);
		}
		this.publishContext("hitchquill.hasPendingEdits", this.diffs.size > 0);
		this.codeLensesChanged.fire();
	}

	private async staleFiles(
		diff: ProposedDiff,
		paths: string[],
	): Promise<string[]> {
		const root = this.workspaceRootOverride
			? vscode.Uri.file(this.workspaceRootOverride)
			: vscode.workspace.workspaceFolders?.[0]?.uri;
		if (!root) return paths;
		const stale: string[] = [];
		for (const path of paths) {
			const file = diff.files.find((item) => item.path === path);
			if (!file) continue;
			let content: Uint8Array<ArrayBufferLike> = new Uint8Array();
			try {
				content = await vscode.workspace.fs.readFile(
					vscode.Uri.joinPath(root, path),
				);
			} catch (error) {
				if ((error as vscode.FileSystemError).code !== "FileNotFound")
					throw error;
			}
			const hash = createHash("sha256").update(content).digest("hex");
			if (hash !== file.beforeHash) stale.push(path);
		}
		return stale;
	}
}

function reviewUri(
	scheme: string,
	requestId: string,
	path: string,
): vscode.Uri {
	return vscode.Uri.from({
		scheme,
		path: `/${path}`,
		query: new URLSearchParams({ requestId, path }).toString(),
	});
}

function targetFromUri(uri: vscode.Uri): ReviewTarget | undefined {
	const params = new URLSearchParams(uri.query);
	const requestId = params.get("requestId");
	const path = params.get("path");
	return requestId && path ? { requestId, path } : undefined;
}

function parseHunks(unified: string): PreviewFile["hunks"] {
	const hunks: PreviewFile["hunks"] = [];
	for (const line of unified.split(/\r?\n/)) {
		const match = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(?:.*)$/);
		if (!match) continue;
		hunks.push({
			index: hunks.length,
			oldStart: Number(match[1]),
			newStart: Number(match[2]),
			header: line,
			decision: "pending",
		});
	}
	return hunks;
}
