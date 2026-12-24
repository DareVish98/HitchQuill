// Starting an orchestration: HitchQuill Code's "New orchestration" form
// (multiChat.ts `startOrchestration`) and "New orchestration from template"
// (its saved plans), drawn with the shell's own form and menu.
import { renderMarkdown } from "@media/chat-ui.mjs";
import { policyFor } from "../../here.js";

/** @typedef {import("../../context.js").ScreenContext} ScreenContext */

const PERMISSIONS = [
	{ value: "review", label: "Review each action" },
	{ value: "acceptEdits", label: "Accept edits" },
	{ value: "sandbox", label: "Auto-review / sandbox" },
	{ value: "allowlist", label: "Allowlist" },
	{ value: "unrestricted", label: "Unrestricted" },
];
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const MAX_TEXT_FILE = 400_000;

/** A spend limit typed in the form: dollars above zero, or empty. */
export function spendLimitProblem(value) {
	const text = String(value ?? "")
		.trim()
		.replace(/^\$/, "");
	if (!text) return undefined;
	const amount = Number(text);
	return Number.isFinite(amount) && amount > 0 && amount <= 10_000
		? undefined
		: "Enter an amount in dollars between 1 and 10,000, or leave it empty for no limit.";
}

/** The form's fields, as HitchQuill Code asks them. */
export function startFields({
	business,
	models,
	folders,
	prefill,
	values,
	atComputer = false,
	defaults,
}) {
	const parentDefault = models[0]?.id ?? "";
	// Library → Scheduled & Orchestrations: what a new orchestration starts with.
	const preferred = defaults?.orchestrations;
	const modelOptions = models.map((model) => ({
		value: model.id,
		label: model.displayName || model.id,
	}));
	const given = (key, fallback) => values?.[key] ?? fallback;
	return [
		...(!business && folders.length > 1
			? [
					{
						id: "folder",
						label: "Repository",
						hint: "Where the orchestration and its steps work.",
						type: "select",
						value: given(
							"folder",
							folders.find((folder) => !folder.home)?.path ?? folders[0].path,
						),
						options: folders.map((folder) => ({
							value: folder.path,
							label: folder.name,
							description: folder.path,
						})),
					},
				]
			: []),
		{
			id: "objective",
			label: business ? "What do you want done?" : "Outcome to coordinate",
			hint: "Include what done looks like and anything the chats must not touch.",
			type: "textarea",
			rows: 8,
			value: given("objective", prefill?.objective),
			placeholder: business
				? "e.g. Pull last quarter's campaign results into one summary, then draft the update email"
				: "e.g. Check every service still builds, then summarise what broke",
		},
		{
			id: "permissionMode",
			label: "Permissions",
			hint: atComputer
				? "Applies to the parent and every child. Unrestricted is set in HitchQuill on the computer."
				: "Applies to the parent and every child. Unrestricted never asks before running commands or editing files.",
			type: "select",
			value: given(
				"permissionMode",
				preferred?.approvals ?? (business ? "acceptEdits" : "review"),
			),
			// From a browser tab on a computer, unrestricted is decided there.
			options: atComputer
				? PERMISSIONS.filter((item) => item.value !== "unrestricted")
				: PERMISSIONS,
		},
		{
			id: "attachments",
			label: "Attachments",
			hint: business
				? "Add files or images HitchQuill should use."
				: "Files, folders or images the parent and its children should use.",
			type: "attachments",
			optional: true,
		},
		...(business
			? []
			: [
					{
						id: "budgetUsd",
						label: "Spend limit ($)",
						hint: "Optional. When the parent and its children together reach it, no new child starts and the parent wraps up; steps already running finish.",
						type: "text",
						optional: true,
						placeholder: "No limit",
						value: given("budgetUsd", undefined),
					},
				]),
		...(modelOptions.length && !business
			? [
					{
						id: "parentModel",
						label: "Parent model",
						hint: "Plans the work, watches the children, and steers them.",
						type: "select",
						value: given("parentModel", parentDefault),
						options: modelOptions,
					},
					{
						id: "childMode",
						label: "Child models",
						hint: "Which model each child chat runs on.",
						type: "select",
						value: given("childMode", preferred?.stepModels ?? "parent-picks"),
						options: [
							{
								value: "parent-picks",
								label: "Parent picks per task (recommended)",
							},
							{ value: "same", label: "Same as the parent" },
							{ value: "fixed", label: "One model for all children" },
						],
					},
					{
						id: "childModel",
						label: "Model for every child",
						type: "select",
						value: given(
							"childModel",
							models.some((model) => model.id === preferred?.stepModel)
								? preferred.stepModel
								: parentDefault,
						),
						options: modelOptions,
						showWhen: { field: "childMode", equals: "fixed" },
					},
				]
			: []),
	];
}

function base64(buffer) {
	let binary = "";
	const bytes = new Uint8Array(buffer);
	for (let index = 0; index < bytes.length; index += 0x8000)
		binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
	return btoa(binary);
}

/**
 * The form's attachments, kept in the page: images go to the orchestrator as
 * images, text files as their text. Files are picked with the system file
 * chooser, dropped or pasted; nothing is read from disk by path.
 */
export class Attachments {
	constructor() {
		/** @type {Array<{ id: string, label: string, kind: "file" | "image" | "failed", note?: string, dataUrl?: string, image?: any, file?: any }>} */
		this.items = [];
	}

	chips() {
		return this.items.map(({ id, label, kind, note, dataUrl }) => ({
			id,
			label,
			kind,
			...(note ? { note } : {}),
			...(dataUrl ? { dataUrl } : {}),
		}));
	}

	/** The form's attach calls. */
	async attach(op, args = {}) {
		if (op === "remove")
			this.items = this.items.filter((item) => item.id !== args.id);
		else if (op === "pick") {
			for (const file of await pickFiles()) await this.add(file);
		} else if (op === "image" || op === "bytes")
			this.addData(args.name || "Attachment", args.mimeType, args.dataBase64);
		else if (op === "uris")
			this.items.push({
				id: crypto.randomUUID(),
				label: "Dropped from the editor",
				kind: "failed",
				note: "Drop the files themselves, or attach them here",
			});
		return this.chips();
	}

	/** @param {File} file */
	async add(file) {
		this.addData(
			file.name,
			file.type,
			base64(await file.arrayBuffer()),
			file.size,
		);
	}

	addData(name, mimeType, dataBase64, size = (dataBase64.length * 3) / 4) {
		const id = crypto.randomUUID();
		if (IMAGE_TYPES.includes(mimeType)) {
			this.items.push({
				id,
				label: name,
				kind: "image",
				dataUrl: `data:${mimeType};base64,${dataBase64}`,
				image: { id, name, mimeType, dataBase64 },
			});
			return;
		}
		let content;
		try {
			content = new TextDecoder("utf-8", { fatal: true }).decode(
				Uint8Array.from(atob(dataBase64), (char) => char.charCodeAt(0)),
			);
		} catch {
			content = undefined;
		}
		if (content === undefined || content.includes("\u0000"))
			this.items.push({
				id,
				label: name,
				kind: "failed",
				note: "Not a text file or image",
			});
		else if (size > MAX_TEXT_FILE)
			this.items.push({
				id,
				label: name,
				kind: "failed",
				note: "Larger than 400 KB",
			});
		else
			this.items.push({
				id,
				label: name,
				kind: "file",
				file: { name, content },
			});
	}

	images() {
		return this.items.flatMap((item) => (item.image ? [item.image] : []));
	}

	files() {
		return this.items.flatMap((item) => (item.file ? [item.file] : []));
	}
}

/** The system file chooser, for the form's "Attach files or images…". */
function pickFiles() {
	return new Promise((resolve) => {
		const input = document.createElement("input");
		input.type = "file";
		input.multiple = true;
		input.style.display = "none";
		input.addEventListener("change", () => {
			resolve([...(input.files ?? [])]);
			input.remove();
		});
		input.addEventListener("cancel", () => {
			resolve([]);
			input.remove();
		});
		document.body.append(input);
		input.click();
	});
}

/**
 * Asks with the form, again with the reasons while an answer is refused, and
 * starts the orchestration. Resolves to what was started, or nothing.
 * @param {ScreenContext} context
 * @param {{ business: boolean, prefill?: { objective?: string, stages?: any[] } }} options
 */
export async function startOrchestration(context, { business, prefill }) {
	const [models, folders, defaults] = await Promise.all([
		context.request("orchestrations.models").catch(() => []),
		context.request("app.folders").catch(() => context.info.folders),
		context.request("automation.defaults").catch(() => undefined),
	]);
	const attachments = new Attachments();
	let values;
	let errors;
	for (;;) {
		const answer = await context.form(
			{
				title: "New orchestration",
				prompt: business
					? "HitchQuill will split the work into steps and keep track of them."
					: "The parent splits this into child chats, watches them, and steers when they drift.",
				accept: "Start",
				fields: startFields({
					business,
					models,
					folders,
					prefill,
					values,
					atComputer: policyFor() === "computer",
					defaults,
				}),
				...(errors ? { errors } : {}),
				attached: attachments.chips(),
			},
			{
				attach: (op, args) => attachments.attach(op, args),
				renderMarkdown: (text, target) => {
					target.innerHTML = renderMarkdown(text);
				},
			},
		);
		if (!answer) return undefined;
		values = answer.values;
		errors = {};
		if (!values.objective?.trim())
			errors.objective = "Describe the work to be done.";
		const limit = spendLimitProblem(values.budgetUsd);
		if (limit) errors.budgetUsd = limit;
		if (Object.keys(errors).length) continue;
		try {
			const started = await context.request("orchestrations.start", {
				objective: values.objective,
				permissionMode: values.permissionMode,
				...(values.folder ? { folder: values.folder } : {}),
				...(values.budgetUsd?.trim() ? { budgetUsd: values.budgetUsd } : {}),
				...(values.parentModel ? { parentModel: values.parentModel } : {}),
				...(values.childMode ? { childMode: values.childMode } : {}),
				...(values.childMode === "fixed" && values.childModel
					? { childModel: values.childModel }
					: {}),
				...(prefill?.stages?.length ? { stages: prefill.stages } : {}),
				images: attachments.images(),
				files: attachments.files(),
			});
			return started;
		} catch (error) {
			context.toast(
				`Could not start orchestration: ${/** @type {Error} */ (error).message}`,
			);
			return undefined;
		}
	}
}

/**
 * The saved plans, picked from a dropdown; the picked one, or nothing.
 * @param {ScreenContext} context
 */
export async function pickTemplate(context) {
	const list = await context.request("orchestrations.templates");
	if (!list.length) {
		context.toast(
			"No saved plans yet. Save one from a finished orchestration's summary.",
		);
		return undefined;
	}
	const chosen = await context.menu({
		title: "New orchestration from a saved plan",
		items: list.map((item) => ({
			label: item.name,
			description: `${item.stages.length} step${item.stages.length === 1 ? "" : "s"}`,
			detail: item.stages.map((stage) => stage.title).join(" · "),
		})),
	});
	if (typeof chosen !== "number") return undefined;
	const picked = list[chosen];
	return picked
		? { objective: picked.objective, stages: picked.stages }
		: undefined;
}
