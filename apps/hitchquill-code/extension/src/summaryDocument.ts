import * as vscode from "vscode";

/**
 * A chat's summary, opened as a document that cannot be edited or saved. It used
 * to be an untitled markdown file, so closing its tab asked "save your
 * changes?" about text nobody wrote.
 */
class SummaryDocuments implements vscode.TextDocumentContentProvider {
	static readonly scheme = "hitchquill-summary";
	private readonly texts = new Map<string, string>();
	private registered = false;
	private sequence = 0;

	/** Registers the document scheme once, on first use. */
	private register(context: vscode.ExtensionContext): void {
		if (this.registered) return;
		this.registered = true;
		context.subscriptions.push(
			vscode.workspace.registerTextDocumentContentProvider(
				SummaryDocuments.scheme,
				this,
			),
		);
	}

	provideTextDocumentContent(uri: vscode.Uri): string {
		return this.texts.get(uri.query) ?? "";
	}

	/** Opens `content` in a read-only editor tab named after the chat. */
	async show(
		context: vscode.ExtensionContext,
		title: string,
		content: string,
	): Promise<void> {
		this.register(context);
		const id = String(++this.sequence);
		this.texts.set(id, content);
		const name = title.replace(/[\\/:*?"<>|]+/g, " ").trim() || "Chat";
		const uri = vscode.Uri.from({
			scheme: SummaryDocuments.scheme,
			path: `/Summary - ${name}.md`,
			query: id,
		});
		const document = await vscode.workspace.openTextDocument(uri);
		await vscode.languages.setTextDocumentLanguage(document, "markdown");
		await vscode.window.showTextDocument(document, { preview: true });
	}
}

export const summaryDocuments = new SummaryDocuments();
