// A scheduled task's form, in a dialog over the screen: what it does, where
// it runs, when, where its results go and more options. HitchQuill Code's
// own form (media/library.js, renderScheduledEditor), with its logic shared
// from media/scheduled-ui.mjs and media/cloud-access-ui.mjs.

import { modelDisplayName } from "@media/chat-ui.mjs";
import {
	accessFromTask,
	accessPayload,
	accessProblems,
	addImported,
	emptyAccess,
	MAX_SIGNINS_PER_TASK,
	parseDotenv,
	SECRETS_HINT,
	SIGNIN_CONSENT_FALLBACK,
} from "@media/cloud-access-ui.mjs";
import {
	chatOptions,
	effectiveChatMode,
	effortChoices,
	effortForModel,
	emptyForm,
	filesChats,
	filingPlan,
	formFromTask,
	formFromTemplate,
	formToPayload,
	INTERVAL_PICKS,
	intervalPick,
	NOTIFY_WORDS,
	PERMISSION_WORDS,
	REPEAT_CHOICES,
	reconcileFiling,
	STARTERS,
	schedulePreview,
	suggestName,
	timezoneOptions,
	validateForm,
	WEBHOOK_FILTERS,
	WEEK_DAYS,
} from "@media/scheduled-ui.mjs";
import { DESKTOP_ONLY, inBrowserTab, policyFor } from "../../here.js";
import { button, h, icon } from "./parts.js";

/**
 * @typedef {{
 *   sched: any,
 *   data: () => any,
 *   redraw: () => void,
 *   focusKey: (key: string) => void,
 *   byId: (id: string) => HTMLElement | null,
 *   request: (kind: string, fields?: Record<string, unknown>) => Promise<any>,
 *   reload: () => Promise<void>,
 *   chatsFor: (folder: string) => Array<{ id: string, title: string }>,
 *   openSignins: () => void,
 *   pasteTemplate: () => void,
 *   ask: (question: { title: string, prompt: string, button: string }) => Promise<boolean>,
 * }} EditorUi
 */

/** The editor's state: kept here, not in the DOM, so the screen can redraw
 * (a run finishing, a refresh) without losing what someone has typed. */
export function newEditorState() {
	return {
		form: null,
		previous: undefined,
		errors: {},
		saving: false,
		saveError: "",
		returnKey: "sched-new",
		access: emptyAccess(),
		dotenv: null,
		nameEdited: false,
		moreOpen: false,
		zoneOpen: false,
		keptFilesText: undefined,
		lastTemplate: undefined,
	};
}

/** What the form needs from the screen's data. @param {any} data */
export function editorContext(data = {}) {
	// From a browser tab on a computer, what keeps running with nobody there
	// (cloud tasks, changes, posting) is set up at the computer (remote.ts).
	const atComputer = policyFor() === "computer";
	return {
		folders: data.folders ?? [],
		atComputer,
		canCloud: data.canCloud !== false && !atComputer,
		cloudUnavailable: atComputer
			? "Set up cloud tasks in HitchQuill on the computer."
			: data.cloudUnavailable,
		canChooseFiles: !inBrowserTab(),
		timezone: data.timezone || "UTC",
		sandboxAvailable: data.sandboxAvailable !== false,
		models: data.models ?? [],
		modelEfforts: data.modelEfforts ?? {},
		chats: data.chats ?? [],
		chatFolders: data.chatFolders ?? [],
		draftFiles: data.draftFiles,
	};
}

/** @param {EditorUi} ui */
export function openEditor(ui, task, template) {
	const { sched } = ui;
	const context = editorContext(ui.data());
	const defaults = { timezone: context.timezone, folders: context.folders };
	sched.form = task
		? formFromTask(task, context)
		: template
			? formFromTemplate(template, defaults)
			: withPreferred(emptyForm(defaults), ui.data().defaults, context);
	sched.previous = task?.schedule;
	sched.access = accessFromTask(task);
	sched.dotenv = null;
	sched.keptFilesText = task?.filesText;
	sched.errors = {};
	sched.saving = false;
	sched.saveError = "";
	sched.returnKey = task ? `sched-edit:${task.id}` : "sched-new";
	sched.nameEdited = Boolean(task || template);
	sched.moreOpen = false;
	sched.zoneOpen = false;
	ui.redraw();
	ui.focusKey(task ? "sched-name" : "sched-prompt");
}

/** A new task as Library → Scheduled settings says new tasks start:
 * where it runs, its model and when it tells the person. */
export function withPreferred(form, preferred, context) {
	if (!preferred) return form;
	return {
		...form,
		...(preferred.place === "cloud" && context.canCloud
			? { place: "cloud" }
			: {}),
		...(preferred.model && context.models.includes(preferred.model)
			? { model: preferred.model }
			: {}),
		...(preferred.notify ? { notify: preferred.notify } : {}),
	};
}

/** @param {EditorUi} ui */
export function closeEditor(ui) {
	const { sched } = ui;
	if (editorContext(ui.data()).draftFiles)
		void ui.request("scheduled.clearFiles").catch(() => {});
	sched.form = null;
	sched.errors = {};
	sched.saving = false;
	sched.saveError = "";
	ui.redraw();
	ui.focusKey(sched.returnKey);
}

const ASKS = {
	changes: (name) => ({
		title: `Let "${name}" make changes?`,
		prompt:
			"A trusted task can edit files and run commands in your project with nobody there to approve them. A read-only task can only look. Only choose this for a task you have checked.",
		button: "Allow changes",
		refused: "Not saved: the task stays read-only until you allow changes.",
	}),
	posting: (name) => ({
		title: `Let "${name}" post messages as you?`,
		prompt:
			"Each time this task runs it can send Slack messages as you, in any channel you can post to, with nobody there to approve them. Messages cannot be taken back. Without this, the task waits for your approval before every post.",
		button: "Approve message posting",
		refused: "Not saved: the task cannot post messages until you approve it.",
	}),
};

/** @param {EditorUi} ui */
export async function saveEditor(ui, runAfter = false) {
	const { sched } = ui;
	if (!sched.form || sched.saving) return;
	sched.form.runAfterSave = runAfter;
	const context = editorContext(ui.data());
	sched.errors = validateForm(sched.form, context);
	if (sched.form.place === "cloud") {
		const access = accessProblems(sched.access);
		if (access.set || access.signins || Object.keys(access.rows).length)
			sched.errors.access =
				access.set ||
				access.signins ||
				"Fix the secrets marked below, or remove those rows.";
	}
	sched.saveError = "";
	const first = Object.keys(sched.errors)[0];
	if (first) {
		ui.redraw();
		ui.focusKey(
			{
				interval:
					intervalPick(sched.form) === "custom"
						? "sched-interval-count"
						: "sched-every:30",
				window: "sched-window-from",
				days: "sched-day:1",
				place: "sched-place:computer",
				access: "sched-access",
			}[first] ?? `sched-${first}`,
		);
		return;
	}
	sched.saving = true;
	const payload = formToPayload(sched.form, new Date(), sched.previous);
	const change =
		sched.form.place === "cloud" ? accessPayload(sched.access) : undefined;
	if (change) payload.access = change;
	const picked = context.draftFiles;
	if (
		payload.place === "cloud" &&
		picked &&
		picked.key === (sched.form.id || "new")
	)
		payload.files = "chosen";
	ui.redraw();
	const consent = { allowChanges: false, allowPosting: false };
	let answer;
	try {
		for (;;) {
			answer = await ui.request("scheduled.save", {
				form: payload,
				...consent,
			});
			if (!answer?.ask) break;
			const question = ASKS[answer.ask]?.(payload.name);
			if (!question || !(await ui.ask(question))) {
				answer = { error: question?.refused ?? "Not saved." };
				break;
			}
			if (answer.ask === "changes") consent.allowChanges = true;
			else consent.allowPosting = true;
		}
	} catch (error) {
		answer = { error: String(error?.message ?? error) };
	}
	sched.saving = false;
	if (answer?.error) sched.saveError = answer.error;
	else {
		sched.form = null;
		// The values were in this page only until the host had them.
		sched.access = emptyAccess();
		ui.focusKey(sched.returnKey);
	}
	await ui.reload();
}

function fieldError(error, id) {
	return h("p", {
		class: "lib-field-error",
		id: `${id}-error`,
		role: "alert",
		text: error ?? "",
	});
}

function field(label, control, { id, hint, error } = {}) {
	return h(
		"div",
		{ class: "lib-field" },
		h("label", { class: "lib-field-label", for: id, text: label }),
		control,
		hint
			? h("p", { class: "lib-field-hint", id: `${id}-hint`, text: hint })
			: null,
		fieldError(error, id),
	);
}

function choice(
	name,
	value,
	checked,
	title,
	detail,
	onPick,
	{ disabled, key } = {},
) {
	return h(
		"label",
		{ class: `lib-choice${disabled ? " is-disabled" : ""}` },
		h("input", {
			type: "radio",
			name,
			value,
			checked,
			disabled,
			"data-key": key,
			onchange: () => onPick(value),
		}),
		h(
			"span",
			{ class: "lib-choice-text" },
			h("span", { class: "lib-choice-title", text: title }),
			h("span", { class: "lib-choice-detail", text: detail }),
		),
	);
}

/** @param {EditorUi} ui */
function accessGroup(ui) {
	const { sched } = ui;
	const access = sched.access;
	const data = ui.data() ?? {};
	const problems = accessProblems(access);
	const redraw = () => ui.redraw();
	const kept = access.kept.map((name) => {
		const removed = access.removed.includes(name);
		return h(
			"div",
			{ class: "lib-secret-row" },
			h("code", { class: "lib-secret-name", text: name }),
			h("span", {
				class: "lib-secret-set",
				text: removed ? "will be removed" : "set",
			}),
			button(
				"Replace",
				() => {
					access.removed = access.removed.filter((item) => item !== name);
					if (!access.rows.some((item) => item.name === name))
						access.rows.push({ name, value: "" });
					redraw();
					ui.focusKey(`secret-value:${access.rows.length - 1}`);
				},
				{ kind: "t-ghost", key: `secret-replace:${name}` },
			),
			button(
				removed ? "Keep" : "Remove",
				() => {
					access.removed = removed
						? access.removed.filter((item) => item !== name)
						: [...access.removed, name];
					access.rows = access.rows.filter((item) => item.name !== name);
					redraw();
				},
				{ kind: "t-ghost", key: `secret-remove:${name}` },
			),
		);
	});
	const rows = access.rows.map((entry, index) =>
		h(
			"div",
			{ class: "lib-secret-edit" },
			h(
				"div",
				{ class: "lib-inline" },
				h("input", {
					class: "lib-input",
					"data-key": `secret-name:${index}`,
					"aria-label": "Secret name",
					placeholder: "SLACK_TOKEN",
					autocomplete: "off",
					spellcheck: "false",
					value: entry.name,
					readonly: access.kept.includes(entry.name) ? "" : undefined,
					oninput: (event) => {
						entry.name = event.target.value.toUpperCase();
						event.target.value = entry.name;
					},
				}),
				h("input", {
					class: "lib-input",
					type: "password",
					"data-key": `secret-value:${index}`,
					"aria-label": "Secret value",
					placeholder: "value",
					autocomplete: "new-password",
					spellcheck: "false",
					value: entry.value,
					oninput: (event) => {
						entry.value = event.target.value;
					},
				}),
				button(
					"Remove",
					() => {
						access.rows.splice(index, 1);
						redraw();
					},
					{ kind: "t-ghost", key: `secret-drop:${index}` },
				),
			),
			problems.rows[index]
				? h("p", {
						class: "lib-field-error",
						role: "alert",
						text: problems.rows[index],
					})
				: null,
		),
	);
	const fileInput = h("input", {
		type: "file",
		accept: ".env,text/plain",
		hidden: "",
		"data-key": "secret-file",
		onchange: async (event) => {
			const file = event.target.files?.[0];
			event.target.value = "";
			if (!file) return;
			// Read here, in the page, and show names only. Nothing is sent
			// until the person confirms and then saves the task.
			const contents = await file.text();
			sched.dotenv = { ...parseDotenv(contents), fileName: file.name };
			redraw();
		},
	});
	const dotenv = sched.dotenv
		? h(
				"div",
				{
					class: "lib-dotenv",
					role: "group",
					"aria-label": "Confirm .env import",
				},
				h("p", {
					class: "lib-field-hint",
					text: sched.dotenv.entries.length
						? `${sched.dotenv.fileName} has ${sched.dotenv.entries.length} value${sched.dotenv.entries.length === 1 ? "" : "s"}: ${sched.dotenv.entries.map((entry) => entry.name).join(", ")}. Their values are not shown and are sent only when you save the task.`
						: `${sched.dotenv.fileName} has no usable NAME=value lines.`,
				}),
				sched.dotenv.skipped.length
					? h("p", {
							class: "lib-field-hint",
							text: `Skipped: ${sched.dotenv.skipped
								.map(
									(item) =>
										`${item.name ?? `line ${item.line}`} (${item.reason})`,
								)
								.join("; ")}`,
						})
					: null,
				h(
					"div",
					{ class: "lib-inline" },
					sched.dotenv.entries.length
						? button(
								"Add these",
								() => {
									sched.access = addImported(access, sched.dotenv.entries);
									sched.access.removed = sched.access.removed.filter(
										(name) =>
											!sched.dotenv.entries.some(
												(entry) => entry.name === name,
											),
									);
									sched.dotenv = null;
									redraw();
								},
								{ kind: "t-primary", key: "dotenv-confirm" },
							)
						: null,
					button(
						"Cancel",
						() => {
							sched.dotenv = null;
							redraw();
						},
						{ kind: "t-ghost", key: "dotenv-cancel" },
					),
				),
			)
		: null;
	const secrets = h(
		"fieldset",
		{ class: "lib-fieldset", id: "sched-access", tabindex: "-1" },
		h("legend", { class: "lib-field-label", text: "Secrets (optional)" }),
		h("p", { class: "lib-field-hint", text: SECRETS_HINT }),
		...kept,
		...rows,
		dotenv,
		fileInput,
		h(
			"div",
			{ class: "lib-inline" },
			button(
				"Add a secret",
				() => {
					access.rows.push({ name: "", value: "" });
					redraw();
					ui.focusKey(`secret-name:${access.rows.length - 1}`);
				},
				{ kind: "t-ghost", iconName: "plus", key: "secret-add" },
			),
			button("Import a .env file…", () => fileInput.click(), {
				kind: "t-ghost",
				key: "secret-import",
			}),
		),
		problems.set
			? h("p", { class: "lib-field-error", role: "alert", text: problems.set })
			: null,
	);

	const signins = data.signins?.connections ?? [];
	const consent = data.signins?.consent || SIGNIN_CONSENT_FALLBACK;
	const chosen = access.signins;
	const toggleSignin = (signinId, on) => {
		access.signins = on
			? [...chosen, signinId]
			: chosen.filter((item) => item !== signinId);
		if (!access.signins.includes(access.defaultSignin))
			access.defaultSignin = access.signins[0] ?? "";
		access.postSignins = (access.postSignins ?? []).filter((item) =>
			access.signins.includes(item),
		);
		access.consented = false;
		redraw();
	};
	const togglePost = (signinId, on) => {
		const rest = (access.postSignins ?? []).filter((item) => item !== signinId);
		access.postSignins = on ? [...rest, signinId] : rest;
		access.consented = false;
		redraw();
	};
	const signinGroup = h(
		"fieldset",
		{ class: "lib-fieldset" },
		h("legend", {
			class: "lib-field-label",
			text: "Sign-ins this task uses (optional)",
		}),
		signins.length
			? h(
					"div",
					{ class: "lib-choices" },
					...signins.map((item) =>
						h(
							"div",
							{ class: "lib-choice-group" },
							h(
								"label",
								{ class: "lib-choice" },
								h("input", {
									type: "checkbox",
									checked: chosen.includes(item.id),
									disabled:
										!chosen.includes(item.id) &&
										chosen.length >= MAX_SIGNINS_PER_TASK,
									"data-key": `signin-use:${item.id}`,
									onchange: (event) =>
										toggleSignin(item.id, event.target.checked),
								}),
								h(
									"span",
									{ class: "lib-choice-text" },
									h("span", { class: "lib-choice-title", text: item.name }),
									h("span", {
										class: "lib-choice-detail",
										text:
											item.status === "needs_sign_in"
												? `${item.kind === "slack" ? "Slack" : item.host} — needs you to sign in again`
												: item.kind === "slack"
													? "Slack — reads channels; can post only if you allow it below"
													: item.host,
									}),
								),
							),
							item.kind === "slack" && chosen.includes(item.id)
								? h(
										"label",
										{ class: "lib-choice lib-choice-nested" },
										h("input", {
											type: "checkbox",
											checked: (access.postSignins ?? []).includes(item.id),
											"data-key": `signin-post:${item.id}`,
											onchange: (event) =>
												togglePost(item.id, event.target.checked),
										}),
										h(
											"span",
											{ class: "lib-choice-text" },
											h("span", {
												class: "lib-choice-title",
												text: "Allow this task to post messages as me",
											}),
											h("span", {
												class: "lib-choice-detail",
												text: "It can then post to Slack on every run without asking. Leave off to keep this task read-only.",
											}),
										),
									)
								: null,
						),
					),
				)
			: h("p", {
					class: "lib-field-hint",
					text: "None yet. Sign in once under Sign-ins and a task can use it without asking you again.",
				}),
		!signins.length
			? button("Open Sign-ins", () => ui.openSignins(), {
					kind: "t-ghost",
					key: "signins-open",
				})
			: null,
		chosen.length
			? h(
					"label",
					{ class: "lib-choice" },
					h("input", {
						type: "checkbox",
						checked: access.consented,
						"data-key": "signin-consent",
						onchange: (event) => {
							access.consented = event.target.checked;
						},
					}),
					h(
						"span",
						{ class: "lib-choice-text" },
						h("span", { class: "lib-choice-title", text: consent }),
					),
				)
			: null,
		problems.signins
			? h("p", {
					class: "lib-field-error",
					role: "alert",
					text: problems.signins,
				})
			: null,
	);
	return [secrets, signinGroup];
}

/** @param {EditorUi} ui */
function renderEditor(ui) {
	const { sched } = ui;
	const form = sched.form;
	const context = editorContext(ui.data());
	const editing = Boolean(form.id);
	const err = sched.errors;
	const redraw = () => ui.redraw();

	/** Records a change to the form and drops that field's old complaint. */
	const set = (name, value, errorFields = [name]) => {
		sched.form[name] = value;
		for (const fieldName of errorFields) {
			if (!sched.errors[fieldName]) continue;
			delete sched.errors[fieldName];
			const message = ui.byId(`sched-${fieldName}-error`);
			if (message) message.textContent = "";
			ui.byId(`sched-${fieldName}`)?.removeAttribute("aria-invalid");
			ui.byId(`sched-${fieldName}-count`)?.removeAttribute("aria-invalid");
		}
	};
	const input = (name, id, props = {}) =>
		h("input", {
			id,
			class: "lib-input",
			"data-key": id,
			value: sched.form[name],
			"aria-invalid": sched.errors[name] ? "true" : undefined,
			"aria-describedby": `${id}-error`,
			oninput: (event) => set(name, event.target.value),
			...props,
		});
	/** Rewrites the When sentence in place, so typing keeps its focus. */
	const updatePreview = () => {
		const preview = ui.byId("sched-preview");
		if (preview && sched.form)
			preview.textContent = schedulePreview(sched.form);
	};
	/** Says at once when a custom interval is too short, without redrawing. */
	const checkInterval = (settled) => {
		if (!sched.form) return;
		const box = ui.byId("sched-interval-count");
		if (box) box.min = sched.form.intervalUnit === "hours" ? "1" : "15";
		const typed = String(sched.form.intervalCount ?? "").trim();
		const error = validateForm(sched.form).interval;
		if (
			!error ||
			(!settled && typed.length < 2 && sched.form.intervalUnit !== "hours")
		)
			return;
		sched.errors.interval = error;
		const message = ui.byId("sched-interval-error");
		if (message) message.textContent = error;
		box?.setAttribute("aria-invalid", "true");
	};

	const folderOptions = [...context.folders];
	if (form.folder && !folderOptions.some((item) => item.path === form.folder))
		folderOptions.push({
			path: form.folder,
			name: form.folder.split(/[\\/]/).filter(Boolean).pop() ?? form.folder,
		});

	const select = (name, id, options, props = {}) =>
		h(
			"select",
			{
				id,
				class: "lib-input",
				"data-key": id,
				"aria-describedby": `${id}-error`,
				"aria-invalid": err[name] ? "true" : undefined,
				onchange: (event) => set(name, event.target.value),
				...props,
			},
			options.map((option) =>
				h("option", {
					value: option.id,
					text: option.label,
					selected: option.id === form[name],
				}),
			),
		);

	const pill = (label, pressed, onClick, key, extra = {}) =>
		h(
			"button",
			{
				type: "button",
				class: "t-chip lib-sched-chip",
				"aria-pressed": pressed ? "true" : "false",
				"data-key": key,
				onclick: onClick,
				...extra,
			},
			label,
		);

	// ---- 3. When ------------------------------------------------------------
	const repeatChips = h(
		"div",
		{ class: "lib-sched-chips", role: "group", "aria-label": "How often" },
		REPEAT_CHOICES.map((entry) =>
			pill(
				entry.short,
				form.repeat === entry.id,
				() => {
					set("repeat", entry.id, [
						"interval",
						"window",
						"time",
						"days",
						"dayOfMonth",
					]);
					redraw();
				},
				`sched-repeat:${entry.id}`,
				{ title: entry.label },
			),
		),
	);

	const timeField = field(
		"At what time?",
		input("time", "sched-time", {
			type: "time",
			step: "60",
			oninput: (event) => {
				set("time", event.target.value);
				updatePreview();
			},
		}),
		{ id: "sched-time", error: err.time },
	);
	const repeatControls = [];
	if (form.repeat === "interval") {
		const pick = intervalPick(form);
		repeatControls.push(
			h(
				"div",
				{ class: "lib-field" },
				h(
					"div",
					{
						class: "lib-sched-chips",
						role: "group",
						"aria-label": "Run every",
					},
					h("span", { class: "lib-field-hint", text: "Run every" }),
					INTERVAL_PICKS.map((item) =>
						pill(
							item.label,
							pick === item.minutes,
							() => {
								sched.form.intervalCustom = false;
								sched.form.intervalUnit = "minutes";
								set("intervalCount", String(item.minutes), ["interval"]);
								redraw();
							},
							`sched-every:${item.minutes}`,
						),
					),
					pill(
						"Custom",
						pick === "custom",
						() => {
							sched.form.intervalCustom = true;
							redraw();
							ui.focusKey("sched-interval-count");
						},
						"sched-every:custom",
					),
					pick === "custom"
						? h(
								"span",
								{ class: "lib-inline" },
								input("intervalCount", "sched-interval-count", {
									type: "number",
									min: form.intervalUnit === "hours" ? "1" : "15",
									step: "1",
									inputmode: "numeric",
									class: "lib-input lib-sched-num-input",
									"aria-label": "How many",
									"aria-invalid": err.interval ? "true" : undefined,
									"aria-describedby": "sched-interval-error",
									oninput: (event) => {
										set("intervalCount", event.target.value, ["interval"]);
										updatePreview();
										checkInterval(false);
									},
									onchange: () => checkInterval(true),
								}),
								h(
									"select",
									{
										class: "lib-input",
										"aria-label": "Minutes or hours",
										"data-key": "sched-interval-unit",
										onchange: (event) => {
											set("intervalUnit", event.target.value, ["interval"]);
											updatePreview();
											checkInterval(true);
										},
									},
									[
										["minutes", "minutes"],
										["hours", "hours"],
									].map(([value, label]) =>
										h("option", {
											value,
											text: label,
											selected: value === form.intervalUnit,
										}),
									),
								),
							)
						: null,
				),
				pick === "custom"
					? h("p", {
							class: "lib-field-hint",
							text: "At least every 15 minutes.",
						})
					: null,
				fieldError(err.interval, "sched-interval"),
			),
			// Keeping to working hours stops a frequent task running all night.
			h(
				"div",
				{ class: "lib-field" },
				h(
					"label",
					{ class: "lib-inline lib-sched-weekdays lib-sched-window" },
					h("input", {
						type: "checkbox",
						checked: form.windowOn === true,
						"data-key": "sched-window",
						onchange: (event) => {
							set("windowOn", event.target.checked === true, ["window"]);
							redraw();
						},
					}),
					h("span", { text: "Only during certain hours" }),
				),
				form.windowOn
					? h(
							"div",
							{ class: "lib-inline lib-sched-window-times" },
							h("span", { class: "lib-field-hint", text: "Between" }),
							input("windowFrom", "sched-window-from", {
								type: "time",
								step: "60",
								"aria-label": "From",
								"aria-describedby": "sched-window-error",
								oninput: (event) => {
									set("windowFrom", event.target.value, ["window"]);
									updatePreview();
								},
							}),
							h("span", { class: "lib-field-hint", text: "and" }),
							input("windowTo", "sched-window-to", {
								type: "time",
								step: "60",
								"aria-label": "Until",
								"aria-describedby": "sched-window-error",
								oninput: (event) => {
									set("windowTo", event.target.value, ["window"]);
									updatePreview();
								},
							}),
							h(
								"label",
								{ class: "lib-inline lib-sched-weekdays" },
								h("input", {
									type: "checkbox",
									checked: form.windowWeekdays === true,
									"data-key": "sched-window-weekdays",
									onchange: (event) => {
										set("windowWeekdays", event.target.checked === true);
										updatePreview();
									},
								}),
								h("span", { text: "Weekdays only" }),
							),
						)
					: null,
				fieldError(err.window, "sched-window"),
			),
		);
	} else {
		if (form.repeat === "weekly")
			repeatControls.push(
				h(
					"fieldset",
					{ class: "lib-fieldset", "aria-describedby": "sched-days-error" },
					h("legend", { class: "lib-field-label", text: "On which days?" }),
					h(
						"div",
						{ class: "lib-days" },
						WEEK_DAYS.map((day) =>
							h(
								"label",
								{ class: "lib-day" },
								h("input", {
									type: "checkbox",
									checked: form.days.includes(day.value),
									"data-key": `sched-day:${day.value}`,
									"aria-label": day.long,
									onchange: (event) => {
										const next = new Set(form.days);
										if (event.target.checked) next.add(day.value);
										else next.delete(day.value);
										set(
											"days",
											[...next].sort((a, b) => a - b),
										);
										updatePreview();
									},
								}),
								h("span", { text: day.short, "aria-hidden": "true" }),
							),
						),
					),
					fieldError(err.days, "sched-days"),
				),
			);
		if (form.repeat === "monthly")
			repeatControls.push(
				field(
					"On which day of the month?",
					input("dayOfMonth", "sched-dayOfMonth", {
						type: "number",
						min: "1",
						max: "31",
						step: "1",
						inputmode: "numeric",
						"aria-describedby": "sched-dayOfMonth-error",
						oninput: (event) => {
							set("dayOfMonth", event.target.value);
							updatePreview();
						},
					}),
					{ id: "sched-dayOfMonth", error: err.dayOfMonth },
				),
			);
		repeatControls.push(timeField);
	}

	// The time zone is this computer's unless changed; most people never do.
	const zones = timezoneOptions(form.timezone, context.timezone);
	const zoneOpen = sched.zoneOpen || form.timezone !== context.timezone;
	const whenNote = h(
		"p",
		{ class: "lib-field-hint lib-sched-preview" },
		h("span", { id: "sched-preview", text: schedulePreview(form) }),
		zoneOpen
			? null
			: h("button", {
					type: "button",
					class: "lib-link",
					"data-key": "sched-zone-open",
					text: "Change time zone",
					onclick: () => {
						sched.zoneOpen = true;
						redraw();
						ui.focusKey("sched-timezone");
					},
				}),
	);
	const zoneField = zoneOpen
		? field(
				"Time zone",
				select("timezone", "sched-timezone", zones, {
					onchange: (event) => {
						set("timezone", event.target.value);
						updatePreview();
					},
				}),
				{ id: "sched-timezone" },
			)
		: null;

	// ---- 2. Where -----------------------------------------------------------
	const placeGroup = h(
		"div",
		{
			class: "lib-choices",
			role: "radiogroup",
			"aria-label": "Where it runs",
			"aria-describedby": "sched-place-error",
		},
		choice(
			"sched-place",
			"computer",
			form.place === "computer",
			"This computer",
			"Runs while HitchQuill is open.",
			(value) => {
				set("place", value);
				redraw();
			},
			{ key: "sched-place:computer" },
		),
		choice(
			"sched-place",
			"cloud",
			form.place === "cloud",
			"Cloud",
			context.canCloud
				? "Runs even when your computer is off."
				: (context.cloudUnavailable ?? "Not available right now."),
			(value) => {
				set("place", value);
				redraw();
			},
			{ disabled: !context.canCloud, key: "sched-place:cloud" },
		),
	);

	const permissionsGroup = h(
		"fieldset",
		{ class: "lib-fieldset" },
		h("legend", { class: "lib-field-label", text: "Can it change things?" }),
		h(
			"div",
			{ class: "lib-choices" },
			choice(
				"sched-permissions",
				"read-only",
				form.permissions === "read-only",
				"Look only",
				PERMISSION_WORDS["read-only"].title,
				(value) => {
					set("permissions", value);
					redraw();
				},
				{ key: "sched-permissions:read-only" },
			),
			choice(
				"sched-permissions",
				"trusted",
				form.permissions === "trusted",
				"Make changes",
				context.atComputer
					? "Set this in HitchQuill on the computer."
					: PERMISSION_WORDS.trusted.title,
				(value) => {
					set("permissions", value);
					redraw();
				},
				{
					key: "sched-permissions:trusted",
					disabled: context.atComputer && form.permissions !== "trusted",
				},
			),
		),
		form.permissions === "trusted"
			? h("p", {
					class: "lib-warn",
					text: "It can change your files with nobody watching. Only choose this for a task you trust.",
				})
			: null,
		form.place !== "cloud" && !context.sandboxAvailable
			? h("p", {
					class: "lib-note",
					text:
						form.permissions === "trusted"
							? "This computer has no sandbox, so a trusted task runs its commands without one."
							: "This computer has no sandbox, so a look-only task cannot run commands (it can read files and use connectors). To run scripts, choose Make changes.",
				})
			: null,
	);

	// A task on this computer needs no project: it works in a folder of its
	// own. A cloud task with none starts empty.
	const folderChoices = [
		{
			id: "",
			label:
				form.place === "cloud"
					? "No project (it starts empty)"
					: "No project (it works in a folder of its own)",
		},
		...folderOptions.map((item) => ({ id: item.path, label: item.name })),
	];
	const folderField = field(
		"Project",
		select("folder", "sched-folder", folderChoices, {
			onchange: (event) => {
				set("folder", event.target.value);
				sched.form = reconcileFiling(sched.form, context.chatFolders);
				redraw();
			},
		}),
		{ id: "sched-folder", error: err.folder },
	);

	// A cloud task's files: optional, and explicit, sent only when saved.
	const filesKey = form.id || "new";
	const draft =
		context.draftFiles && context.draftFiles.key === filesKey
			? context.draftFiles
			: undefined;
	const chosenFiles = Boolean(draft);
	const filesState = chosenFiles
		? draft.problem || draft.text
		: form.files === "keep"
			? (sched.keptFilesText ?? "The files it has now are kept")
			: "No files: it starts with only the project.";
	const filesField =
		form.place === "cloud"
			? field(
					"Files the task needs",
					h(
						"div",
						{ class: "lib-inline" },
						h("span", {
							class: "lib-field-hint",
							id: "sched-files",
							text: filesState,
						}),
						button(
							chosenFiles || form.files === "keep"
								? "Choose other files…"
								: "Choose files…",
							() => {
								ui.request("scheduled.chooseFiles", {
									key: filesKey,
									folder: form.folder,
								})
									.then(() => ui.reload())
									.catch((error) => {
										sched.saveError = String(error?.message ?? error);
										redraw();
									});
							},
							{
								key: "sched-files-choose",
								kind: "t-ghost",
								iconName: "attach",
								// The file picker is the computer's own window.
								...(context.canChooseFiles
									? {}
									: { disabled: true, title: DESKTOP_ONLY }),
							},
						),
						chosenFiles || form.files === "keep"
							? button(
									"Remove",
									() => {
										void ui.request("scheduled.clearFiles").catch(() => {});
										set("files", "none");
										redraw();
									},
									{ key: "sched-files-clear", kind: "t-ghost" },
								)
							: null,
					),
					{
						id: "sched-files",
						hint: "Nothing is sent until you save and have seen the list.",
					},
				)
			: null;

	// ---- 4. Results ---------------------------------------------------------
	const cloud = form.place === "cloud";
	const mode = effectiveChatMode(form);
	const plan = filesChats(form) ? filingPlan(form, context.chatFolders) : null;
	// The chats of the task's own project, where its runs go.
	const chats =
		form.folder && !cloud ? ui.chatsFor(form.folder) : context.chats;
	const resultsGroup = h(
		"div",
		{ class: "lib-sched-results", "aria-describedby": "sched-chatId-error" },
		h(
			"div",
			{
				class: "lib-choices lib-sched-choices-3",
				role: "radiogroup",
				"aria-label": cloud ? "Where results go" : "Where each run happens",
			},
			choice(
				"sched-chat",
				"new",
				mode === "new",
				"A new chat each run",
				cloud ? "Each result comes in as its own chat." : "Runs don't mix.",
				(value) => {
					set("chatMode", value, ["chatId"]);
					redraw();
				},
				{ key: "sched-chat:new" },
			),
			choice(
				"sched-chat",
				"existing",
				mode === "existing",
				"Always one chat",
				"Keeps the whole history in one place.",
				(value) => {
					set("chatMode", value);
					redraw();
				},
				{ key: "sched-chat:existing" },
			),
			cloud
				? choice(
						"sched-chat",
						"none",
						mode === "none",
						"Library only",
						"Results show on this task's card.",
						(value) => {
							set("chatMode", value, ["chatId"]);
							redraw();
						},
						{ key: "sched-chat:none" },
					)
				: null,
		),
		plan
			? field(
					mode === "existing" ? "File the chat in" : "File the chats in",
					h(
						"select",
						{
							id: "sched-filingFolderId",
							class: "lib-input",
							"data-key": "sched-filingFolderId",
							onchange: (event) => {
								set("filingFolderId", event.target.value);
								redraw();
							},
						},
						plan.options.map((option) =>
							h("option", {
								value: option.id,
								text: option.label,
								selected: option.id === plan.selected,
							}),
						),
					),
					{ id: "sched-filingFolderId", hint: plan.hint },
				)
			: filesChats(form) && form.folder
				? h("p", {
						class: "lib-field-hint",
						text: "Open this project in HitchQuill to file its chats in a folder.",
					})
				: null,
		mode === "existing"
			? field(
					"Chat",
					select(
						"chatId",
						"sched-chatId",
						[
							{ id: "", label: "A new chat, started by its first run" },
							...chatOptions(chats, form),
						],
						{
							onchange: (event) => {
								set("chatId", event.target.value);
								const picked = chatOptions(chats, form).find(
									(item) => item.id === event.target.value,
								);
								sched.form.chatTitle = picked?.label ?? "";
								redraw();
							},
						},
					),
					{
						id: "sched-chatId",
						error: err.chatId,
						hint: form.chatId ? undefined : "Later runs go to that same chat.",
					},
				)
			: null,
		h("p", {
			class: "lib-field-hint",
			text: cloud
				? "The agent decides what to leave: a merge request for changes to merge, files to download, or a private page. Results come into chats while HitchQuill is open."
				: "The agent decides what to leave: changes in the project, files, or a private page.",
		}),
	);

	// ---- Tell me, the link, the cap -----------------------------------------
	const notifyField = field(
		"Tell me",
		select("notify", "sched-notify", NOTIFY_WORDS),
		{
			id: "sched-notify",
			hint: "A note in HitchQuill when a run ends. A task always tells you when it pauses itself after 3 failed runs in a row.",
		},
	);
	const trigger = !form.webhook
		? "schedule"
		: form.webhookFilter === "gitlab-merge-request-opened"
			? "gitlab-merge-request-opened"
			: "any";
	const triggerHint = {
		schedule: "Runs only at the times above.",
		"gitlab-merge-request-opened": form.id
			? "Runs each time someone opens a merge request in the GitLab project that has this task's link. To get a new link, use New link on the task; the old one stops working."
			: "Runs each time someone opens a merge request. When you save, HitchQuill copies a link: in GitLab, open the project's Settings → Webhooks, paste it, and tick Merge request events.",
		any: form.id
			? "Runs whenever another tool contacts this task's private link. To get a new link, use New link on the task; the old one stops working."
			: "For setups like a Slack workflow or a script. When you save, HitchQuill copies a private link; whatever contacts it starts a run. Keep the link private, like a password.",
	}[trigger];
	const webhookField = field(
		"Also run when…",
		h(
			"select",
			{
				id: "sched-trigger",
				class: "lib-input",
				"data-key": "sched-trigger",
				onchange: (event) => {
					const value = event.target.value;
					set("webhook", value !== "schedule");
					if (value !== "schedule") set("webhookFilter", value);
					redraw();
				},
			},
			WEBHOOK_FILTERS.map((option) =>
				h("option", {
					value: option.id,
					text: option.label,
					selected: option.id === trigger,
				}),
			),
		),
		{ id: "sched-trigger", hint: triggerHint },
	);
	// ---- When asked: no timetable; Slack may ask for it ----------------------
	const asked = form.place === "cloud" && form.onDemand === true;
	const checkRow = (key, checked, title, detail, onChange) =>
		h(
			"label",
			{ class: "lib-choice" },
			h("input", {
				type: "checkbox",
				id: `sched-${key}`,
				"data-key": `sched-${key}`,
				checked,
				onchange: (event) => onChange(event.target.checked === true),
			}),
			h(
				"span",
				{ class: "lib-choice-text" },
				h("span", { class: "lib-choice-title", text: title }),
				h("span", { class: "lib-choice-detail", text: detail }),
			),
		);
	const onDemandField = checkRow(
		"onDemand",
		asked,
		"Only when asked",
		"No timetable. It runs when you press Run now, or when someone asks for it in Slack.",
		(on) => {
			set("onDemand", on, ["interval", "window", "time", "days", "dayOfMonth"]);
			redraw();
		},
	);
	const slackFields = !asked
		? []
		: [
				checkRow(
					"slackEnabled",
					form.slackEnabled === true,
					"Anyone in Slack can ask for this",
					"People tag the HitchQuill app in a thread and say what they want in their own words, like “review this MR again”. A model works out it means this task, and which merge request.",
					(on) => {
						set("slackEnabled", on, ["slackDescription"]);
						redraw();
					},
				),
				...(form.slackEnabled
					? [
							field(
								"What it does, for people asking",
								h("textarea", {
									id: "sched-slackDescription",
									class: "lib-input",
									"data-key": "sched-slackDescription",
									rows: 3,
									maxlength: 500,
									value: form.slackDescription ?? "",
									placeholder:
										"Reviews a merge request for bugs and security problems, and lists what to fix.",
									"aria-invalid": err.slackDescription ? "true" : undefined,
									oninput: (event) =>
										set("slackDescription", event.target.value),
								}),
								{
									id: "sched-slackDescription",
									error: err.slackDescription,
									hint: "The model picks a task by this. Write {mr} in the instructions where the merge request goes; without it, the link is added at the end.",
								},
							),
							checkRow(
								"slackMayComment",
								form.slackMayComment === true,
								"It may comment on the merge request",
								"Off: it only answers in the Slack thread. Its comments are posted with this task's sign-ins, so as you.",
								(on) => set("slackMayComment", on),
							),
							field(
								"Only in these channels (optional)",
								input("slackChannels", "sched-slackChannels", {
									placeholder: "C0123ABCD, C0456EFGH",
									spellcheck: "false",
								}),
								{
									id: "sched-slackChannels",
									hint: "Channel IDs, from the channel's details in Slack. Empty: any channel, and direct messages.",
								},
							),
						]
					: []),
			];

	const capField =
		form.place === "cloud"
			? field(
					"Stop a run if it costs more than ($)",
					input("spendCapUsd", "sched-spendCapUsd", {
						type: "number",
						min: "0.01",
						max: "1000",
						step: "0.01",
						inputmode: "decimal",
						placeholder: "No limit",
						class: "lib-input lib-sched-num-input",
						"aria-invalid": err.spendCapUsd ? "true" : undefined,
						oninput: (event) => set("spendCapUsd", event.target.value),
					}),
					{ id: "sched-spendCapUsd", error: err.spendCapUsd },
				)
			: null;

	// ---- More options -------------------------------------------------------
	const modelField = context.models.length
		? field(
				"Model",
				select(
					"model",
					"sched-model",
					[
						{ id: "", label: "HitchQuill's choice" },
						...context.models.map((modelId) => ({
							id: modelId,
							label: modelDisplayName(modelId),
						})),
					],
					{
						onchange: (event) => {
							set("model", event.target.value);
							sched.form.effort = effortForModel(
								sched.form.effort,
								event.target.value,
								context.modelEfforts,
							);
							redraw();
						},
					},
				),
				{ id: "sched-model" },
			)
		: null;
	const efforts = effortChoices(form, context.modelEfforts);
	const effortField = efforts
		? field("Thinking effort", select("effort", "sched-effort", efforts), {
				id: "sched-effort",
			})
		: null;
	const atComputerOnly =
		context.atComputer &&
		(form.place === "cloud" ||
			form.permissions === "trusted" ||
			form.postMessages === true);
	const postingField =
		form.place !== "cloud" && !context.atComputer
			? h(
					"label",
					{ class: "lib-choice" },
					h("input", {
						type: "checkbox",
						id: "sched-postMessages",
						"data-key": "sched-postMessages",
						checked: form.postMessages === true,
						onchange: (event) =>
							set("postMessages", event.target.checked === true),
					}),
					h(
						"span",
						{ class: "lib-choice-text" },
						h("span", {
							class: "lib-choice-title",
							text: "Approve message posting",
						}),
						h("span", {
							class: "lib-choice-detail",
							text: "It may send Slack messages as me with nobody there to approve them. Without this, it waits for my approval before every post.",
						}),
					),
				)
			: null;
	const moreOpen = sched.moreOpen || Boolean(err.access);
	const moreSummary = [
		context.models.length ? "model" : "",
		context.models.length ? "thinking effort" : "",
		form.place === "cloud" ? "files, secrets and sign-ins" : "Slack posting",
	]
		.filter(Boolean)
		.join(", ");
	const more = h(
		"div",
		{ class: "lib-sched-step lib-sched-more" },
		h(
			"button",
			{
				type: "button",
				class: "lib-sched-more-btn",
				"aria-expanded": moreOpen ? "true" : "false",
				"aria-controls": "sched-more",
				"data-key": "sched-more",
				onclick: () => {
					sched.moreOpen = !moreOpen;
					redraw();
				},
			},
			icon(moreOpen ? "chevron-down" : "chevron-right", { size: "sm" }),
			h("span", { text: "More options" }),
			moreOpen
				? null
				: h("span", { class: "lib-sched-more-what", text: moreSummary }),
		),
		moreOpen
			? h(
					"div",
					{ id: "sched-more", class: "lib-sched-more-body" },
					filesField,
					h("div", { class: "lib-sched-two" }, modelField, effortField),
					capField,
					postingField,
					...(form.place === "cloud" ? accessGroup(ui) : []),
				)
			: null,
	);

	const step = (number, title, ...body) =>
		h(
			"section",
			{ class: "lib-sched-step", "aria-label": title },
			h(
				"h3",
				{ class: "lib-sched-step-title" },
				h("span", { class: "lib-sched-num", text: String(number) }),
				h("span", { text: title }),
			),
			...body,
		);

	const error = sched.saveError;
	const promptEmpty = !String(form.prompt ?? "").trim();
	return h(
		"form",
		{
			class: "lib-sched-editor",
			novalidate: "",
			"aria-label": editing ? "Edit scheduled task" : "New scheduled task",
			onsubmit: (event) => {
				event.preventDefault();
				void saveEditor(ui);
			},
			onkeydown: (event) => {
				if (event.key === "Escape" && !sched.saving) {
					event.preventDefault();
					closeEditor(ui);
				}
			},
		},
		h(
			"div",
			{ class: "lib-sched-dialog-head" },
			h("h2", {
				id: "sched-dialog-title",
				class: "lib-section-title",
				text: editing ? "Edit scheduled task" : "New scheduled task",
			}),
			h(
				"button",
				{
					type: "button",
					class: "t-icon-btn",
					"aria-label": "Close",
					title: "Close (Esc)",
					"data-key": "sched-close",
					disabled: sched.saving,
					onclick: () => closeEditor(ui),
				},
				icon("close", { size: "sm" }),
			),
		),
		h(
			"div",
			{ class: "lib-live", role: "alert" },
			error
				? h(
						"div",
						{ class: "lib-error" },
						icon("error", { size: "sm" }),
						h("span", { text: error }),
					)
				: null,
		),
		step(
			1,
			"What should it do?",
			h(
				"div",
				{ class: "lib-field" },
				h("textarea", {
					id: "sched-prompt",
					class: "lib-input lib-sched-prompt",
					rows: "14",
					"data-key": "sched-prompt",
					"aria-label": "What should it do?",
					placeholder:
						"Summarise what changed in the project last week and list anything that needs attention.",
					"aria-describedby": "sched-prompt-error",
					"aria-invalid": err.prompt ? "true" : undefined,
					text: form.prompt,
					oninput: (event) => {
						set("prompt", event.target.value);
						// The name follows what it does until the person names it.
						if (!sched.nameEdited) {
							sched.form.name = suggestName(event.target.value);
							const name = ui.byId("sched-name");
							if (name) name.value = sched.form.name;
						}
					},
				}),
				fieldError(err.prompt, "sched-prompt"),
			),
			promptEmpty && !editing
				? h(
						"div",
						{
							class: "lib-sched-chips",
							role: "group",
							"aria-label": "Start from",
						},
						h("span", { class: "lib-field-hint", text: "Start from" }),
						STARTERS.map((starter) =>
							pill(
								starter.label,
								false,
								() => {
									set("prompt", starter.prompt, ["prompt", "name"]);
									if (!sched.nameEdited)
										sched.form.name = suggestName(starter.prompt);
									redraw();
									ui.focusKey("sched-prompt");
								},
								`sched-starter:${starter.label}`,
							),
						),
						// A task someone copied as a template, from the clipboard.
						pill(
							"Paste a template",
							false,
							() => ui.pasteTemplate(),
							"sched-paste-template",
						),
					)
				: null,
			field(
				"Name",
				input("name", "sched-name", {
					maxlength: "120",
					placeholder: "Monday summary",
					autocomplete: "off",
					oninput: (event) => {
						sched.nameEdited = true;
						set("name", event.target.value);
					},
				}),
				{
					id: "sched-name",
					error: err.name,
					...(sched.nameEdited || editing
						? {}
						: { hint: "Filled in from what it does. Change it if you like." }),
				},
			),
		),
		step(
			2,
			"Where should it run?",
			placeGroup,
			fieldError(err.place, "sched-place"),
			folderField,
			permissionsGroup,
		),
		step(
			3,
			"When?",
			cloud ? onDemandField : null,
			...(asked
				? slackFields
				: [
						repeatChips,
						...repeatControls,
						whenNote,
						zoneField,
						cloud ? webhookField : null,
					]),
		),
		step(
			4,
			cloud ? "Where should results go?" : "Where should each run go?",
			resultsGroup,
			notifyField,
		),
		more,
		// From a browser tab on a computer, a cloud task or one that makes
		// changes or posts is edited at the computer: say so, rather than
		// letting Save fail.
		atComputerOnly
			? h("p", {
					class: "lib-note",
					text: "This task runs with nobody there to approve it, so it is changed in HitchQuill on the computer.",
				})
			: null,
		h(
			"div",
			{ class: "lib-sched-actions" },
			button("Cancel", () => closeEditor(ui), {
				kind: "t-ghost",
				key: "sched-cancel",
				disabled: sched.saving,
			}),
			button(
				sched.saving && sched.form.runAfterSave
					? "Starting…"
					: "Save and run now",
				() => void saveEditor(ui, true),
				{
					kind: "t-ghost",
					iconName: "play",
					key: "sched-save-run",
					disabled: sched.saving || atComputerOnly,
				},
			),
			button(
				sched.saving && !sched.form.runAfterSave ? "Saving…" : "Save",
				() => void saveEditor(ui),
				{
					kind: "t-primary",
					key: "sched-save",
					disabled: sched.saving || atComputerOnly,
				},
			),
		),
	);
}

/**
 * The task form, in a dialog over the list. Tab stays inside it, Escape
 * closes it, and focus goes back to the button that opened it. A click
 * outside does nothing: it would lose what was typed. Each redraw keeps the
 * dialog where it was scrolled to.
 * @param {EditorUi} ui @param {number} scrolled
 */
export function editorDialog(ui, scrolled) {
	const dialog = h(
		"div",
		{
			class: "lib-sched-dialog",
			role: "dialog",
			"aria-modal": "true",
			"aria-labelledby": "sched-dialog-title",
			onkeydown: (event) => {
				if (event.key !== "Tab") return;
				const stops = [
					...dialog.querySelectorAll(
						"button, input, select, textarea, a[href], [tabindex]:not([tabindex='-1'])",
					),
				].filter((element) => !element.disabled && element.offsetParent);
				if (!stops.length) return;
				const first = stops[0];
				const last = stops[stops.length - 1];
				const active = dialog.getRootNode().activeElement;
				if (event.shiftKey && active === first) {
					event.preventDefault();
					last.focus();
				} else if (!event.shiftKey && active === last) {
					event.preventDefault();
					first.focus();
				}
			},
		},
		renderEditor(ui),
	);
	if (scrolled)
		queueMicrotask(() => {
			dialog.scrollTop = scrolled;
		});
	return h("div", { class: "lib-sched-backdrop" }, dialog);
}
