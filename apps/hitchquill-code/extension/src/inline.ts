import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import type { DaemonClient } from "./rpc";

export class HitchQuillInlineCompletionProvider
	implements vscode.InlineCompletionItemProvider, vscode.Disposable
{
	private active?: AbortController;

	constructor(private readonly daemon: DaemonClient) {}

	async provideInlineCompletionItems(
		document: vscode.TextDocument,
		position: vscode.Position,
		_context: vscode.InlineCompletionContext,
		token: vscode.CancellationToken,
	): Promise<vscode.InlineCompletionList | undefined> {
		const configuration = vscode.workspace.getConfiguration(
			"hitchquill.inlineCompletion",
		);
		if (
			!configuration.get("enabled", false) ||
			!vscode.workspace.isTrusted ||
			document.uri.scheme !== "file"
		) {
			return undefined;
		}
		this.active?.abort(new Error("superseded completion"));
		const controller = new AbortController();
		this.active = controller;
		const cancellation = token.onCancellationRequested(() =>
			controller.abort(new Error("completion cancelled")),
		);
		try {
			await cancellableDelay(
				configuration.get("debounceMs", 180),
				controller.signal,
			);
			const prefixCharacters = configuration.get("prefixCharacters", 16_000);
			const suffixCharacters = configuration.get("suffixCharacters", 8_000);
			const offset = document.offsetAt(position);
			const text = document.getText();
			const prefix = text.slice(Math.max(0, offset - prefixCharacters), offset);
			const suffix = text.slice(offset, offset + suffixCharacters);
			const requestId = randomUUID();
			const result = await this.daemon.completeInline(
				{
					requestId,
					path: vscode.workspace.asRelativePath(document.uri),
					language: document.languageId,
					prefix,
					suffix,
					model: configuration.get<string>("model", "").trim() || undefined,
					maxTokens: configuration.get("maxTokens", 128),
					multiline: configuration.get("multiline", true),
				},
				controller.signal,
			);
			const insertion = sanitizeCompletion(result.text);
			if (!insertion || controller.signal.aborted) return undefined;
			const item = new vscode.InlineCompletionItem(
				insertion,
				new vscode.Range(position, position),
				{
					command: "hitchquill.inlineCompletionAccepted",
					title: "Record HitchQuill completion acceptance",
					arguments: [requestId, insertion.length],
				},
			);
			return new vscode.InlineCompletionList([item]);
		} catch (error) {
			if (!controller.signal.aborted) {
				console.debug("HitchQuill inline completion failed", String(error));
			}
			return undefined;
		} finally {
			cancellation.dispose();
			if (this.active === controller) this.active = undefined;
		}
	}

	dispose(): void {
		this.active?.abort(new Error("completion provider disposed"));
		this.active = undefined;
	}
}

function sanitizeCompletion(value: string): string {
	return value
		.replace(/^```[^\n]*\n?/, "")
		.replace(/\n?```\s*$/, "")
		.split("")
		.filter((character) => character.charCodeAt(0) !== 0)
		.join("");
}

function cancellableDelay(
	milliseconds: number,
	signal: AbortSignal,
): Promise<void> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(resolve, Math.max(0, milliseconds));
		const abort = () => {
			clearTimeout(timer);
			reject(signal.reason ?? new Error("cancelled"));
		};
		if (signal.aborted) return abort();
		signal.addEventListener("abort", abort, { once: true });
	});
}
