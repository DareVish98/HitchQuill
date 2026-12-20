import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import type { Question } from "./inlineConfirm";
import { trackPanel } from "./uiViews";
import { showInWindow, type WindowSpec } from "./windows";

/**
 * Prompts as their own window. The editor's own `showInputBox` and `showQuickPick`
 * open one small box at the top of the screen, whatever the question is, and
 * closing it by accident loses the answer. These keep the same signatures but
 * open a titled, themed dialog tab with a label, a hint, validation shown next
 * to the field and explicit Cancel / OK buttons.
 *
 * If the dialog cannot open (no webview support, for instance) the call falls
 * back to the native prompt, so a flow is never blocked by this layer.
 */

let extensionUri: vscode.Uri | undefined;

/** Called once from `activate`. Until then the native prompts are used. */
export function installDialogs(context: vscode.ExtensionContext): void {
	extensionUri = context.extensionUri;
	context.subscriptions.push(
		vscode.commands.registerCommand(FORM_ATTACH, (call: FormAttachCall) =>
			answerFormAttach(call),
		),
	);
}

type DialogItem = {
	label: string;
	description?: string;
	detail?: string;
	separator?: boolean;
	picked?: boolean;
	/** CSS colours drawn as dots, so a colour is seen, not read as a hex. */
	swatches?: string[];
	/** A small tag beside the label, such as "Current". */
	badge?: string;
};

type ToDialog =
	| {
			kind: "input";
			title: string;
			prompt: string;
			value: string;
			placeholder: string;
			password: boolean;
			accept: string;
	  }
	| {
			kind: "pick";
			title: string;
			prompt: string;
			placeholder: string;
			items: DialogItem[];
			accept: string;
	  }
	| {
			kind: "choice";
			title: string;
			prompt: string;
			tone: "info" | "warning" | "error";
			buttons: string[];
	  }
	| {
			kind: "form";
			title: string;
			prompt: string;
			fields: FormField[];
			accept: string;
	  }
	| {
			kind: "weights";
			title: string;
			prompt: string;
			rows: Array<{ family: string; weight: number }>;
			accept: string;
	  };

type FromDialog =
	| { type: "ready" }
	| { type: "validate"; id: number; value: string }
	| { type: "validateForm"; id: number; values: Record<string, string> }
	| { type: "pickAttachments" }
	| { type: "removeAttachment"; id: string }
	| { type: "attachFileBytes"; name: string; dataBase64: string }
	| {
			type: "attachPastedImage";
			name?: string;
			mimeType: string;
			dataBase64: string;
	  }
	| { type: "attachUris"; uris: string[] }
	| {
			type: "submit";
			value?: string;
			index?: number;
			values?: Record<string, string>;
			rows?: Array<{ family: string; weight: number }>;
	  }
	| { type: "cancel" };

type Validation =
	| string
	| vscode.InputBoxValidationMessage
	| undefined
	| null
	| Thenable<string | vscode.InputBoxValidationMessage | undefined | null>;

export function showInputBox(
	options: vscode.InputBoxOptions = {},
	token?: vscode.CancellationToken,
): Thenable<string | undefined> {
	const native = () => vscode.window.showInputBox(options, token);
	const title =
		options.title ?? firstSentence(options.prompt) ?? "Enter a value";
	const check = async (value: string) => {
		const result = (await (options.validateInput?.(value) as
			| Validation
			| undefined)) as
			| string
			| vscode.InputBoxValidationMessage
			| undefined
			| null;
		const text = typeof result === "string" ? result : result?.message;
		const severity =
			result && typeof result === "object" ? result.severity : undefined;
		return {
			text: text ?? "",
			error:
				Boolean(text) &&
				(severity === undefined ||
					severity === vscode.InputBoxValidationSeverity.Error),
		};
	};
	const asTab = () => {
		if (!extensionUri) return native();
		return openDialog<string>(
			{
				kind: "input",
				title,
				// The title is a short form of the prompt; keep the full prompt as the
				// line under it when they differ.
				prompt: options.prompt ?? "",
				value: options.value ?? "",
				placeholder: options.placeHolder ?? "",
				password: options.password === true,
				accept: "OK",
			},
			title,
			async (message, reply) => {
				if (message.type !== "validate") return;
				const result = await check(message.value);
				reply({
					type: "validation",
					id: message.id,
					message: result.text,
					error: result.error,
				});
			},
			(message) => (message.type === "submit" ? message.value : undefined),
			token,
		).catch(native);
	};
	// Over the window first: the screen it asks about stays in view. An answer
	// the caller refuses comes back with the reason under the field.
	return (async () => {
		let value = options.value ?? "";
		let error: string | undefined;
		for (;;) {
			if (token?.isCancellationRequested) return undefined;
			const prompt = await inWindowPrompt(
				{
					kind: "input",
					title,
					...(options.prompt && options.prompt !== title
						? { prompt: options.prompt }
						: {}),
					value,
					...(options.placeHolder ? { placeholder: options.placeHolder } : {}),
					...(options.password ? { password: true } : {}),
					...(error ? { error } : {}),
				},
				token,
			);
			if (!prompt.shown) return asTab();
			const answer = prompt.value;
			if (!answer || !("value" in answer)) return undefined;
			value = answer.value;
			const result = await check(value);
			if (!result.error) return value;
			error = result.text;
		}
	})();
}

export function showQuickPick<T extends vscode.QuickPickItem>(
	items: readonly T[] | Thenable<readonly T[]>,
	options: vscode.QuickPickOptions & { canPickMany: true },
	token?: vscode.CancellationToken,
): Thenable<T[] | undefined>;
export function showQuickPick<T extends vscode.QuickPickItem>(
	items: readonly T[] | Thenable<readonly T[]>,
	options?: vscode.QuickPickOptions,
	token?: vscode.CancellationToken,
): Thenable<T | undefined>;
export function showQuickPick(
	items: readonly string[] | Thenable<readonly string[]>,
	options?: vscode.QuickPickOptions,
	token?: vscode.CancellationToken,
): Thenable<string | undefined>;
export function showQuickPick(
	items: readonly unknown[] | Thenable<readonly unknown[]>,
	options: vscode.QuickPickOptions & { canPickMany?: boolean } = {},
	token?: vscode.CancellationToken,
): Thenable<unknown> {
	const native = () =>
		(
			vscode.window.showQuickPick as unknown as (
				...args: unknown[]
			) => Thenable<unknown>
		)(items, options, token);
	return Promise.resolve(items).then(async (resolved) => {
		const list = [...resolved];
		// A menu over the window first; the dialog tab only where it cannot open.
		const menu = await inWindowMenu(list, options, token);
		if (menu.shown) return menu.value;
		if (!extensionUri) return native();
		if (options.canPickMany) return native();
		const title = options.title ?? options.placeHolder ?? "Choose an option";
		const view: DialogItem[] = list.map((item) =>
			typeof item === "string"
				? { label: withoutIcons(item) }
				: {
						label: withoutIcons(
							String((item as vscode.QuickPickItem).label ?? ""),
						),
						description: withoutIcons(
							(item as vscode.QuickPickItem).description,
						),
						detail: withoutIcons((item as vscode.QuickPickItem).detail),
						separator:
							(item as vscode.QuickPickItem).kind ===
							vscode.QuickPickItemKind.Separator,
						picked: (item as vscode.QuickPickItem).picked,
						...extras(item),
					},
		);
		try {
			const index = await openDialog<number>(
				{
					kind: "pick",
					title,
					prompt: options.title ? (options.placeHolder ?? "") : "",
					placeholder: "Filter…",
					items: view,
					accept: "Select",
				},
				title,
				async () => undefined,
				(message) =>
					message.type === "submit" && typeof message.index === "number"
						? message.index
						: undefined,
				token,
			);
			return index === undefined ? undefined : list[index];
		} catch {
			return native();
		}
	});
}

/** Items may carry `swatches` and `badge` beyond the editor's own fields. */
function extras(item: unknown): Pick<DialogItem, "swatches" | "badge"> {
	const { swatches, badge } = item as {
		swatches?: unknown;
		badge?: unknown;
	};
	return {
		...(Array.isArray(swatches) && swatches.every((c) => typeof c === "string")
			? { swatches: swatches as string[] }
			: {}),
		...(typeof badge === "string" && badge ? { badge } : {}),
	};
}

/** Quick-pick labels may carry icon markup like `$(plug) Name`; the dialog
 * draws plain text, so it would show the markup itself. */
function withoutIcons(text: string): string;
function withoutIcons(text: string | undefined): string | undefined;
function withoutIcons(text: string | undefined): string | undefined {
	return text?.replace(/\$\([\w~-]+\)\s*/g, "").trim();
}

function firstSentence(text: string | undefined): string | undefined {
	if (!text) return undefined;
	// A full stop inside a quoted name ("Delete “Worth choosing. Built to be
	// ours.”?") does not end the sentence.
	let quoted = false;
	let end = text.length;
	for (let index = 0; index < text.length; index++) {
		const char = text[index] as string;
		if (char === "“") quoted = true;
		else if (char === "”") quoted = false;
		else if (
			!quoted &&
			/[.!?:]/.test(char) &&
			/\s/.test(text[index + 1] ?? "")
		) {
			end = index + 1;
			break;
		}
	}
	const sentence = text.slice(0, end);
	return sentence.length > 70
		? `${sentence.slice(0, 69).trimEnd()}…`
		: sentence;
}

/** What a window of its own (the Library, a popped-out chat, the Grid) gives
 * the dialogs its actions raise. */
export type OwnWindowHooks = {
	/** Asks a yes/no question inside the window's page, so a confirmation
	 * opens no window and moves no focus. Absent, or when it fails, the
	 * question opens in a small window of its own. */
	confirm?: (question: Question) => Promise<number | undefined>;
	/** A dialog that needs a window (a form, a list to pick from) closes into
	 * the main window; this brings the asking window back to the front. */
	afterDialog?: () => void;
};

const fromOwnWindow = new AsyncLocalStorage<OwnWindowHooks>();

/** Runs `work`, and any dialog it asks for stays out of the main window:
 * questions are asked in the page that raised them, and the dialogs that need
 * a window open one beside it, not a tab in the main window behind it. */
export function inOwnWindow<T>(
	work: () => Promise<T>,
	hooks: OwnWindowHooks = {},
): Promise<T> {
	return fromOwnWindow.run(hooks, work);
}

const DIALOG_WINDOW: WindowSpec = {
	key: "dialog",
	title: "HitchQuill",
	viewType: "hitchquill.dialog",
	persist: false,
	bounds: { width: 640, height: 520 },
};

/** Forms with a Markdown editor and preview side by side need the room. */
const WIDE_DIALOG_WINDOW: WindowSpec = {
	...DIALOG_WINDOW,
	bounds: { width: 1100, height: 680 },
};

function openDialog<T>(
	init: ToDialog,
	title: string,
	onMessage: (
		message: FromDialog,
		reply: (message: unknown) => void,
	) => Promise<void>,
	result: (message: FromDialog) => T | undefined,
	token?: vscode.CancellationToken,
	// Called before a submit finishes the dialog; false keeps it open.
	allowSubmit?: (
		message: FromDialog,
		reply: (message: unknown) => void,
	) => Promise<boolean>,
): Promise<T | undefined> {
	const own = fromOwnWindow.getStore();
	const ownWindow = own !== undefined;
	return new Promise((resolve, reject) => {
		const root = extensionUri;
		if (!root) return reject(new Error("dialogs are not installed"));
		const create = (column: vscode.ViewColumn) =>
			vscode.window.createWebviewPanel(
				"hitchquill.dialog",
				title,
				{ viewColumn: column, preserveFocus: false },
				{
					enableScripts: true,
					localResourceRoots: [vscode.Uri.joinPath(root, "media")],
				},
			);
		const show = (panel: vscode.WebviewPanel) => {
			let done = false;
			const finish = (value: T | undefined) => {
				if (done) return;
				done = true;
				resolve(value);
				panel.dispose();
				own?.afterDialog?.();
			};
			trackPanel(panel, "dialog");
			panel.webview.html = dialogHtml(panel.webview, root);
			panel.onDidDispose(() => finish(undefined));
			token?.onCancellationRequested(() => finish(undefined));
			panel.webview.onDidReceiveMessage(async (message: FromDialog) => {
				if (message.type === "ready")
					return void panel.webview.postMessage({ type: "init", ...init });
				if ((message as { type?: string }).type === "hitchquillUiSnapshot")
					return;
				if (message.type === "cancel") return finish(undefined);
				if (message.type === "submit") {
					const reply = (value: unknown) => panel.webview.postMessage(value);
					if (allowSubmit && !(await allowSubmit(message, reply))) return;
					return finish(result(message));
				}
				await onMessage(message, (reply) => panel.webview.postMessage(reply));
			});
		};
		const wide = init.kind === "form" && init.fields.some((f) => f.editor);
		if (ownWindow)
			(wide
				? showInWindow({ ...WIDE_DIALOG_WINDOW, title }, undefined, create)
				: showInWindow({ ...DIALOG_WINDOW, title }, undefined, create)
			)
				.then(({ panel }) => show(panel))
				.catch(reject);
		else {
			try {
				show(create(vscode.ViewColumn.Active));
			} catch (error) {
				reject(error);
			}
		}
	});
}

function dialogHtml(webview: vscode.Webview, root: vscode.Uri): string {
	const nonce = randomUUID().replaceAll("-", "");
	const asset = (...parts: string[]) =>
		webview.asWebviewUri(vscode.Uri.joinPath(root, "media", ...parts));
	return `<!doctype html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}' ${webview.cspSource}; font-src ${webview.cspSource}; img-src data:;">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="${asset("tokens.css")}">
<link rel="stylesheet" href="${asset("dialog.css")}">
<title>HitchQuill</title></head>
<body data-markdown="${asset("chat-ui.mjs")}">
<main class="dlg" role="dialog" aria-modal="true" aria-labelledby="dlg-title">
<h1 id="dlg-title">HitchQuill</h1>
<p id="dlg-prompt" class="dlg-prompt" hidden></p>
<form id="dlg-form" novalidate>
<div id="dlg-field" class="dlg-field"></div>
<p id="dlg-message" class="dlg-message" role="status" aria-live="polite"></p>
<div class="dlg-actions"><button type="button" id="dlg-cancel" class="t-btn t-ghost">Cancel</button><button type="submit" id="dlg-ok" class="t-btn t-primary">OK</button></div>
</form>
</main>
<script nonce="${nonce}" src="${asset("dialog.js")}"></script>
</body></html>`;
}

type MessageOptions = { modal?: boolean; detail?: string };
type MessageButton = string | vscode.MessageItem;

type MessageArg = MessageOptions | MessageButton | undefined;

function messageDialog(tone: "info" | "warning" | "error") {
	// Buttons come back as the same string or MessageItem the caller passed in.
	// biome-ignore lint/suspicious/noExplicitAny: mirrors the editor's loosely typed overloads
	return (message: string, ...args: MessageArg[]): Thenable<any> => {
		const [first, ...others] = args;
		const hasOptions =
			typeof first === "object" && first !== null && !("title" in first);
		const options: MessageOptions = hasOptions ? (first as MessageOptions) : {};
		const buttons = (hasOptions ? others : args).filter(
			(button): button is MessageButton => button !== undefined,
		);
		const labels = buttons.map((button) =>
			typeof button === "string" ? button : button.title,
		);
		const nativeCall = (): Thenable<unknown> =>
			(
				({
					info: vscode.window.showInformationMessage,
					warning: vscode.window.showWarningMessage,
					error: vscode.window.showErrorMessage,
				})[tone] as unknown as (...call: unknown[]) => Thenable<unknown>
			)(message, options, ...buttons);
		if (!extensionUri) return nativeCall();
		const title = firstSentence(message) ?? message;
		// The body carries only what the title leaves out, not the question again.
		const remainder = title.endsWith("…")
			? message
			: message.slice(title.length).trim();
		const prompt = [remainder, options.detail].filter(Boolean).join("\n\n");
		const chosen = (index: number | undefined) =>
			index === undefined ? undefined : buttons[index];
		const inWindow = () =>
			openDialog<number>(
				{ kind: "choice", title, prompt, tone, buttons: labels },
				title,
				async () => undefined,
				(reply) =>
					reply.type === "submit" && typeof reply.index === "number"
						? reply.index
						: undefined,
			).then(chosen, () => nativeCall());
		// Asked from a window of its own: in that window's page, so no window
		// opens and no focus has to be given back. If the page cannot take it,
		// the question opens in a small window as before.
		const inline = fromOwnWindow.getStore()?.confirm;
		// Over the window: the screen behind the question stays in view.
		const overWindow = () =>
			inWindowPrompt({
				kind: "choice",
				title,
				...(prompt ? { prompt } : {}),
				tone,
				buttons: labels,
			}).then((answer) =>
				answer.shown
					? chosen(
							answer.value && "index" in answer.value
								? answer.value.index
								: undefined,
						)
					: inWindow(),
			);
		if (!inline) return overWindow();
		return inline({
			title,
			...(prompt ? { detail: prompt } : {}),
			buttons: labels,
			tone,
		}).then(chosen, () => inWindow());
	};
}

/** A question with buttons, as its own dialog. Same arguments and result as the
 * editor's modal message boxes; Cancel, Escape or closing the tab give
 * `undefined`. */
export const showModalInformation = messageDialog("info");
export const showModalWarning = messageDialog("warning");
export const showModalError = messageDialog("error");

/** The editable family-and-weight table used for sub-agent model routing. */
export function showWeightsDialog(
	rows: Array<{ family: string; weight: number }>,
): Promise<Array<{ family: string; weight: number }> | undefined> {
	return openDialog<Array<{ family: string; weight: number }>>(
		{
			kind: "weights",
			title: "Sub-agent model weights",
			prompt:
				"Sub-agents are spread across these model families. A family is a short name the model routing matches (opus, sonnet, gpt…), not a full model id. A higher weight is picked more often.",
			rows,
			accept: "Save",
		},
		"Sub-agent model weights",
		async () => undefined,
		(reply) => (reply.type === "submit" ? reply.rows : undefined),
	);
}

export type FormField = {
	id: string;
	label: string;
	hint?: string;
	type: "text" | "password" | "select" | "textarea" | "attachments";
	value?: string;
	placeholder?: string;
	options?: Array<{ value: string; label: string; description?: string }>;
	/** Optional fields may be left empty. */
	optional?: boolean;
	/** Text area height in rows (default 4). */
	rows?: number;
	/** Monospace text, for JSON and similar. */
	code?: boolean;
	/** A raw-text editor beside a rendered Markdown preview, with a live
	 * character count; text past `limit` is shown in red as "not read". */
	editor?: { limit: number };
	/** Shown only while another field has this value. */
	showWhen?: { field: string; equals?: string; notEquals?: string };
};

type FormErrors = Record<string, string>;

/** A file or image attached from inside a dialog; "failed" explains why not. */
export type AttachmentChip = {
	id: string;
	label: string;
	kind: "file" | "image" | "failed";
	note?: string;
	/** An image's full data URL: the thumbnail and the larger view both use it. */
	dataUrl?: string;
};

/** What a form's "attachments" field calls on the host. */
export type FormAttachments = {
	pick(): Promise<AttachmentChip[]>;
	remove(id: string): AttachmentChip[];
	/** A file pasted or dropped from outside the editor (name and bytes only). */
	addBytes(name: string, dataBase64: string): Promise<AttachmentChip[]>;
	addImage(
		name: string | undefined,
		mimeType: string,
		dataBase64: string,
	): AttachmentChip[];
	/** Files or folders dragged in from the Explorer. */
	addUris(uris: string[]): Promise<AttachmentChip[]>;
};

/**
 * Several related questions in one dialog, with a label, hint and error under
 * each field and one button that stays disabled until every shown field is
 * valid. `validate` sees the values of the shown fields and returns an error
 * per field id (or nothing).
 */
export async function showForm(options: {
	title: string;
	prompt?: string;
	accept?: string;
	fields: FormField[];
	validate?: (
		values: Record<string, string>,
	) => FormErrors | undefined | Promise<FormErrors | undefined>;
	/** Backs a field of type "attachments". */
	attachments?: FormAttachments;
}): Promise<Record<string, string> | undefined> {
	const check = async (values: Record<string, string>) =>
		(await options.validate?.(values)) ?? {};
	// Over the window first, so the screen it asks about stays in view. The
	// dialog tab is for an editor without HitchQuill's workbench.
	const inline = await inWindowForm(options, check);
	if (inline.shown) return inline.value;
	return openDialog<Record<string, string>>(
		{
			kind: "form",
			title: options.title,
			prompt: options.prompt ?? "",
			fields: options.fields,
			accept: options.accept ?? "Save",
		},
		options.title,
		async (message, reply) => {
			if (message.type === "pickAttachments" && options.attachments)
				return reply({
					type: "attachments",
					items: await options.attachments.pick(),
				});
			if (message.type === "attachFileBytes" && options.attachments)
				return reply({
					type: "attachments",
					items: await options.attachments.addBytes(
						message.name,
						message.dataBase64,
					),
				});
			if (message.type === "attachPastedImage" && options.attachments)
				return reply({
					type: "attachments",
					items: options.attachments.addImage(
						message.name,
						message.mimeType,
						message.dataBase64,
					),
				});
			if (message.type === "attachUris" && options.attachments)
				return reply({
					type: "attachments",
					items: await options.attachments.addUris(message.uris),
				});
			if (message.type === "removeAttachment" && options.attachments)
				return reply({
					type: "attachments",
					items: options.attachments.remove(message.id),
				});
			if (message.type !== "validateForm") return;
			reply({
				type: "formValidation",
				id: message.id,
				errors: await check(message.values),
			});
		},
		(message) => (message.type === "submit" ? message.values : undefined),
		undefined,
		async (message, reply) => {
			if (message.type !== "submit" || !message.values) return false;
			const errors = await check(message.values);
			if (Object.keys(errors).length === 0) return true;
			reply({ type: "formValidation", id: -1, errors });
			return false;
		},
	);
}

export const FORM_SHOW = "_hitchquill.form.show";
/** The window's form asks this about its attachments field (vendor hitchquillShell.ts). */
export const FORM_ATTACH = "hitchquill._formAttach";

type FormAttachCall = {
	formId?: string;
	op?: "pick" | "remove" | "bytes" | "image" | "uris";
	id?: string;
	name?: string;
	mimeType?: string;
	dataBase64?: string;
	uris?: string[];
};

/** The attachments of each form open over the window, and the list last shown. */
const openForms = new Map<
	string,
	{ attachments: FormAttachments; items: AttachmentChip[] }
>();

/** One change to an open form's attachments; answers with the list as it is
 * now, or undefined for a form that is no longer open. */
export async function answerFormAttach(
	call: FormAttachCall,
): Promise<AttachmentChip[] | undefined> {
	const form = call?.formId ? openForms.get(call.formId) : undefined;
	if (!form) return undefined;
	const { attachments } = form;
	let items: AttachmentChip[];
	if (call.op === "pick") items = await attachments.pick();
	else if (call.op === "remove" && call.id) items = attachments.remove(call.id);
	else if (call.op === "bytes" && call.name && call.dataBase64)
		items = await attachments.addBytes(call.name, call.dataBase64);
	else if (call.op === "image" && call.mimeType && call.dataBase64)
		items = attachments.addImage(call.name, call.mimeType, call.dataBase64);
	else if (call.op === "uris" && Array.isArray(call.uris))
		items = await attachments.addUris(
			call.uris.filter((uri): uri is string => typeof uri === "string"),
		);
	else return form.items;
	form.items = items;
	return items;
}

/** Shows the form over the window until its answers pass `check`, each
 * refusal shown under its field. `shown` is false when this window cannot
 * (an editor without HitchQuill's workbench). */
async function inWindowForm(
	options: {
		title: string;
		prompt?: string;
		accept?: string;
		fields: FormField[];
		attachments?: FormAttachments;
	},
	check: (values: Record<string, string>) => Promise<FormErrors>,
): Promise<{ shown: boolean; value?: Record<string, string> }> {
	const formId = options.attachments ? randomUUID() : undefined;
	if (formId && options.attachments)
		openForms.set(formId, { attachments: options.attachments, items: [] });
	try {
		return await askInWindow(options, check, formId);
	} finally {
		if (formId) openForms.delete(formId);
	}
}

async function askInWindow(
	options: {
		title: string;
		prompt?: string;
		accept?: string;
		fields: FormField[];
	},
	check: (values: Record<string, string>) => Promise<FormErrors>,
	formId: string | undefined,
): Promise<{ shown: boolean; value?: Record<string, string> }> {
	let fields = options.fields;
	let errors: FormErrors | undefined;
	for (;;) {
		let answer: { values: Record<string, string> } | null | undefined;
		try {
			answer = await vscode.commands.executeCommand<{
				values: Record<string, string>;
			} | null>(FORM_SHOW, {
				title: options.title,
				...(options.prompt ? { prompt: options.prompt } : {}),
				accept: options.accept ?? "Save",
				fields,
				...(errors ? { errors } : {}),
				...(formId
					? { formId, attached: openForms.get(formId)?.items ?? [] }
					: {}),
			});
		} catch {
			return { shown: false };
		}
		if (!answer) return { shown: true, value: undefined };
		const result = await check(answer.values);
		if (Object.keys(result).length === 0)
			return { shown: true, value: answer.values };
		// Ask again with what was typed and why it was refused.
		fields = fields.map((field) =>
			field.id in answer.values
				? { ...field, value: answer.values[field.id] }
				: field,
		);
		errors = result;
	}
}

/**
 * A menu of places and actions (⌘K, the account menu, a chat's ⋯): the
 * editor's floating picker, not a dialog tab. Nothing typed can be lost, and
 * the screen behind it (the chat an action applies to) stays in view and in
 * front.
 */
export function showMenuPick<T extends vscode.QuickPickItem>(
	items: readonly T[],
	options: vscode.QuickPickOptions & { search?: boolean },
): Thenable<T | undefined> {
	return inWindowMenu(items, options).then((menu) =>
		menu.shown
			? (menu.value as T | undefined)
			: vscode.window.showQuickPick(items, options),
	);
}

/** The editor's own menu over the window (vendor titlebar/hitchquillMenuView.ts). */
const MENU_SHOW = "_hitchquill.menu.show";
const MENU_CLOSE = "_hitchquill.menu.close";
const PROMPT_SHOW = "_hitchquill.prompt.show";

type PromptRequest = {
	kind: "input" | "choice";
	title: string;
	prompt?: string;
	value?: string;
	placeholder?: string;
	password?: boolean;
	buttons?: string[];
	tone?: "info" | "warning" | "error";
	error?: string;
};
type PromptAnswer = { value: string } | { index: number } | undefined;

/** A question over the window (vendor titlebar/hitchquillMenuView.ts); not
 * shown when the editor has no such question (then the dialog tab is used). */
async function inWindowPrompt(
	request: PromptRequest,
	token?: vscode.CancellationToken,
): Promise<{ shown: boolean; value?: PromptAnswer }> {
	const cancel = token?.onCancellationRequested(() => {
		void vscode.commands.executeCommand(MENU_CLOSE).then(undefined, () => {});
	});
	try {
		const answer = await vscode.commands.executeCommand<PromptAnswer | null>(
			PROMPT_SHOW,
			request,
		);
		return { shown: true, value: answer ?? undefined };
	} catch {
		return { shown: false };
	} finally {
		cancel?.dispose();
	}
}

/**
 * Asks the window to draw the choice as a menu: rows to click, a search box
 * for long lists, ticks and Done for several. `shown` is false when this
 * window cannot (an editor without HitchQuill's workbench).
 */
async function inWindowMenu(
	list: readonly unknown[],
	options: vscode.QuickPickOptions & {
		canPickMany?: boolean;
		search?: boolean;
	},
	token?: vscode.CancellationToken,
): Promise<{ shown: boolean; value?: unknown }> {
	const items = list.map((item) => {
		if (typeof item === "string") return { label: withoutIcons(item) };
		const pick = item as vscode.QuickPickItem;
		const label = String(pick.label ?? "");
		const glyph = /^\$\(([\w~-]+)\)/.exec(label)?.[1];
		const view = extras(item);
		return {
			label: withoutIcons(label),
			...(pick.description
				? { description: withoutIcons(pick.description) }
				: {}),
			...(pick.detail ? { detail: withoutIcons(pick.detail) } : {}),
			...(pick.kind === vscode.QuickPickItemKind.Separator
				? { separator: true }
				: {}),
			...(pick.picked ? { picked: true } : {}),
			...(glyph ? { icon: glyph.replace(/~.*$/, "") } : {}),
			...view,
		};
	});
	const request = {
		...(options.title ? { title: options.title } : {}),
		...(options.placeHolder ? { placeholder: options.placeHolder } : {}),
		items,
		...(options.canPickMany ? { multi: true } : {}),
		...(options.search ? { search: true } : {}),
	};
	const cancel = token?.onCancellationRequested(() => {
		void vscode.commands.executeCommand(MENU_CLOSE).then(undefined, () => {});
	});
	try {
		const result = await vscode.commands.executeCommand<
			number | number[] | undefined | null
		>(MENU_SHOW, request);
		if (Array.isArray(result))
			return {
				shown: true,
				value: result
					.filter((index) => Number.isInteger(index))
					.map((index) => list[index])
					.filter((value) => value !== undefined),
			};
		return {
			shown: true,
			value: typeof result === "number" ? list[result] : undefined,
		};
	} catch {
		return { shown: false };
	} finally {
		cancel?.dispose();
	}
}
