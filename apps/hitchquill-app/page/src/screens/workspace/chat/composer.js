// The message box: typing, Enter to send (or steer / queue during a run),
// slash commands and skills, files and images (pick, drop, paste), model
// and effort, permission mode, prompt history, the suggested next prompt,
// and the context ring.

import {
	chatCostLines,
	detectSlashTrigger,
	filterSuggestions,
	groupModels,
	modelDisplayName,
	plainContextRingText,
	SLASH_COMMANDS,
} from "@media/chat-ui.mjs";
import { iconSvg } from "@media/icons.mjs";
import { inBrowserTab } from "../../../here.js";
import { el } from "./transcript.js";

/** @typedef {import("./view.js").ChatView} ChatView */

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_FILE_CHARS = 400_000;
const MAX_IMAGES = 10;
const MAX_FILES = 20;
const BUSINESS_HIDDEN = ["/plan", "/review", "/init", "/cloud"];
/** What this app runs itself; the rest of the shell's list needs the editor. */
const APP_COMMANDS = new Set([
	"/plan",
	"/model",
	"/attach",
	"/fork",
	"/export",
	"/cancel",
	"/new",
	"/clear",
	"/compact",
	"/review",
	"/init",
	"/undo",
	"/rewind",
	"/todo",
]);

/** @param {File} file @returns {Promise<string>} */
function readBase64(file) {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () =>
			resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(file);
	});
}

/** @param {number} tokens */
const compactTokens = (tokens) =>
	tokens >= 1_000_000
		? `${(tokens / 1_000_000).toFixed(1)}M`
		: tokens >= 1000
			? `${Math.round(tokens / 1000)}K`
			: String(tokens);

export class Composer {
	/** @param {ChatView} view */
	constructor(view) {
		this.view = view;
		const $ = (/** @type {string} */ id) => view.$(id);
		this.form = /** @type {HTMLFormElement} */ ($("composer"));
		this.prompt = /** @type {HTMLTextAreaElement} */ ($("prompt"));
		this.send = /** @type {HTMLButtonElement} */ ($("send"));
		this.sendLabel = $("send-label");
		this.cancel = /** @type {HTMLButtonElement} */ ($("cancel"));
		this.attachments = $("attachments");
		this.images = $("pending-images");
		this.popup = $("suggest-popup");
		this.fileInput = /** @type {HTMLInputElement} */ ($("file-input"));
		this.permission = /** @type {HTMLSelectElement} */ ($("permission-mode"));
		this.permissionChip = $("permission-chip");
		this.effort = /** @type {HTMLSelectElement} */ ($("effort"));
		this.effortRow = $("effort-row");
		/** Whether someone picked the effort, rather than it being the default. */
		this.effortChosen = false;
		this.effortChoices = $("effort-choices");
		this.makeDefault = /** @type {HTMLButtonElement} */ (
			$("model-make-default")
		);
		this.modelLabel = $("model-label");
		this.modelCurrent = $("model-current");
		this.modelFilter = /** @type {HTMLInputElement} */ ($("model-filter"));
		this.modelList = $("model-list");
		this.modelMenu = /** @type {HTMLDetailsElement} */ (
			view.root.querySelector("details.model-menu")
		);
		this.cityChip = $("city-chip");
		this.ring = $("context-ring");
		this.ringLabel = $("context-ring-label");
		this.popover = $("context-popover");
		this.dropZone = $("drop-zone");
		/** @type {any[]} */
		this.pendingImages = [];
		/** @type {any[]} */
		this.pendingFiles = [];
		/** @type {any[] | undefined} */
		this.models = undefined;
		/** @type {any[]} */
		this.skills = [];
		this.model = "auto";
		this.planNext = false;
		this.nextPrompt = "";
		this.history = /** @type {string[]} */ ([]);
		this.historyIndex = -1;
		/** @type {any} */
		this.suggest = undefined;
		/** @type {any} */
		this.usage = undefined;
		this.contextDetail = false;
		this.wire();
	}

	wire() {
		const prompt = this.prompt;
		prompt.addEventListener("input", () => {
			this.historyIndex = -1;
			this.grow();
			this.updateSuggest();
			this.refresh();
			this.view.saveDraft(prompt.value);
		});
		prompt.addEventListener("keydown", (event) => this.keydown(event));
		prompt.addEventListener("blur", () =>
			setTimeout(() => this.closeSuggest(), 120),
		);
		prompt.addEventListener("paste", (event) => {
			const files = [...(event.clipboardData?.files ?? [])];
			if (!files.length) return;
			event.preventDefault();
			void this.addFiles(files);
		});
		this.send.addEventListener("click", () => void this.submit(false));
		this.cancel.addEventListener("click", () => void this.view.stop());
		this.form.addEventListener("submit", (event) => {
			event.preventDefault();
			void this.submit(false);
		});
		this.view
			.$("attach-plus")
			.addEventListener("click", () => this.fileInput.click());
		this.fileInput.addEventListener("change", () => {
			const files = [...(this.fileInput.files ?? [])];
			this.fileInput.value = "";
			void this.addFiles(files);
		});
		const area = this.form;
		let depth = 0;
		area.addEventListener("dragenter", (event) => {
			if (!event.dataTransfer?.types.includes("Files")) return;
			depth += 1;
			this.form.classList.add("drag-over");
			this.dropZone.classList.add("visible");
		});
		area.addEventListener("dragover", (event) => {
			if (!event.dataTransfer?.types.includes("Files")) return;
			event.preventDefault();
		});
		const leave = () => {
			depth = 0;
			this.form.classList.remove("drag-over");
			this.dropZone.classList.remove("visible");
		};
		area.addEventListener("dragleave", () => {
			depth -= 1;
			if (depth <= 0) leave();
		});
		area.addEventListener("drop", (event) => {
			const files = [...(event.dataTransfer?.files ?? [])];
			leave();
			if (!files.length) return;
			event.preventDefault();
			void this.addFiles(files);
		});
		this.permission.addEventListener("change", () => {
			this.permissionChip.dataset.mode = this.permission.value;
			this.permissionChip.classList.toggle(
				"t-attn",
				this.permission.value === "unrestricted",
			);
			void this.view.setPermission(this.permission.value);
		});
		this.effort.addEventListener("change", () => {
			this.showModel();
			void this.view.savePreferences();
		});
		this.makeDefault.addEventListener("click", () => void this.saveDefault());
		this.modelMenu?.addEventListener("toggle", () => {
			if (!this.modelMenu.open) return;
			this.modelFilter.value = "";
			void this.loadModels().then(() => {
				this.renderModels();
				requestAnimationFrame(() => this.modelFilter.focus());
			});
		});
		this.modelFilter.addEventListener("input", () => this.renderModels());
		this.modelFilter.addEventListener("keydown", (event) => {
			if (event.key === "Enter") {
				event.preventDefault();
				/** @type {HTMLElement | null} */ (
					this.modelList.querySelector(".model-option")
				)?.click();
			} else if (event.key === "Escape") {
				this.modelMenu.open = false;
				this.prompt.focus();
			}
		});
		// A new chat's chip chooses where it works (Personal or a project);
		// once the chat exists, it shows the folder.
		this.cityChip.addEventListener("click", () => {
			if (!this.view.sessionId && this.view.hooks?.pickProject)
				this.view.hooks.pickProject(this.cityChip);
			else void this.view.revealFolder();
		});
		this.ring.addEventListener("click", () =>
			this.setPopover(this.popover.hidden),
		);
		this.view.root.addEventListener("click", (event) => {
			const target = /** @type {Node} */ (event.target);
			if (
				!this.popover.hidden &&
				!this.popover.contains(target) &&
				!this.ring.contains(target)
			)
				this.setPopover(false);
			const tasks = this.view.tasks;
			if (
				tasks &&
				!tasks.popover.hidden &&
				!tasks.popover.contains(target) &&
				!tasks.indicator.contains(target)
			)
				tasks.setOpen(false);
			if (this.modelMenu?.open && !this.modelMenu.contains(target))
				this.modelMenu.open = false;
		});
	}

	focus() {
		this.prompt.focus();
	}

	grow() {
		this.prompt.style.height = "auto";
		this.prompt.style.height = `${Math.min(this.prompt.scrollHeight, 240)}px`;
	}

	/** Words in the box, and the pictures with them. @param {string} text @param {any[]} [images] */
	fill(text, images = []) {
		this.prompt.value = text;
		this.pendingImages = [...this.pendingImages, ...images].slice(
			0,
			MAX_IMAGES,
		);
		this.renderAttachments();
		this.grow();
		this.refresh();
		this.prompt.focus();
		this.prompt.setSelectionRange(text.length, text.length);
	}

	clear() {
		this.prompt.value = "";
		this.pendingImages = [];
		this.pendingFiles = [];
		this.planNext = false;
		this.renderAttachments();
		this.grow();
		this.refresh();
		this.view.saveDraft("");
	}

	/** Send, steer or queue what is typed. @param {boolean} queueAfter */
	async submit(queueAfter) {
		const text = this.prompt.value.trim();
		if (!text && !this.pendingImages.length && !this.pendingFiles.length)
			return;
		this.closeSuggest();
		if (
			!this.pendingImages.length &&
			!this.pendingFiles.length &&
			(await this.slash(text))
		)
			return;
		if (
			this.view.running &&
			!queueAfter &&
			!this.pendingImages.length &&
			this.view.plans.reply(text)
		) {
			this.clear();
			return;
		}
		const images = this.pendingImages;
		const files = this.pendingFiles;
		const plan = this.planNext;
		this.history = [
			text,
			...this.history.filter((entry) => entry !== text),
		].slice(0, 50);
		this.clear();
		const sent = await this.view.sendText(text, {
			images,
			files,
			plan,
			delivery: this.view.running
				? queueAfter
					? "after_run"
					: "auto"
				: undefined,
		});
		if (!sent) this.fill(text, images);
	}

	/** A slash command the app runs itself. @param {string} text */
	async slash(text) {
		const command = text.trim();
		if (!command.startsWith("/") || /\s/.test(command)) return false;
		const known = SLASH_COMMANDS.find((item) => item.command === command);
		if (!known || !APP_COMMANDS.has(command)) return false;
		this.clear();
		await this.view.command(command);
		return true;
	}

	/** @param {KeyboardEvent} event */
	keydown(event) {
		if (event.isComposing || event.keyCode === 229) return;
		if (this.suggest && !this.popup.hidden) {
			if (event.key === "ArrowDown" || event.key === "ArrowUp") {
				event.preventDefault();
				const count = this.suggest.items.length;
				if (count)
					this.suggest.active =
						(this.suggest.active +
							(event.key === "ArrowDown" ? 1 : -1) +
							count) %
						count;
				this.renderSuggest();
				return;
			}
			if (
				(event.key === "Enter" || event.key === "Tab") &&
				this.suggest.items.length
			) {
				event.preventDefault();
				this.applySuggest(this.suggest.items[this.suggest.active]);
				return;
			}
			if (event.key === "Escape") {
				event.preventDefault();
				this.closeSuggest();
				return;
			}
		}
		if (
			event.key === "Tab" &&
			!event.shiftKey &&
			!this.view.running &&
			this.nextPrompt &&
			!this.prompt.value
		) {
			event.preventDefault();
			this.prompt.value = this.nextPrompt;
			this.nextPrompt = "";
			this.grow();
			this.refresh();
			return;
		}
		if (event.key === "Enter" && !event.shiftKey) {
			event.preventDefault();
			void this.submit(event.altKey || event.metaKey || event.ctrlKey);
			return;
		}
		if (event.key === "Escape" && this.view.running) {
			event.preventDefault();
			void this.view.stop();
			return;
		}
		if (event.key === "ArrowUp" && !this.prompt.value && this.history.length) {
			event.preventDefault();
			this.historyIndex = Math.min(
				this.history.length - 1,
				this.historyIndex + 1,
			);
			this.prompt.value = this.history[this.historyIndex];
			this.grow();
			this.refresh();
			return;
		}
		if (event.key === "ArrowDown" && this.historyIndex >= 0) {
			event.preventDefault();
			this.historyIndex -= 1;
			this.prompt.value =
				this.historyIndex >= 0 ? this.history[this.historyIndex] : "";
			this.grow();
			this.refresh();
		}
	}

	// ---------- suggestions ----------

	updateSuggest() {
		const caret = this.prompt.selectionStart ?? this.prompt.value.length;
		const slash = detectSlashTrigger(this.prompt.value, caret);
		if (!slash) return this.closeSuggest();
		const business = this.view.business;
		const commands = SLASH_COMMANDS.filter(
			(item) =>
				APP_COMMANDS.has(item.command) &&
				!(business && BUSINESS_HIDDEN.includes(item.command)) &&
				!(business && item.command === "/model"),
		).map((item) =>
			// The app attaches files and images; @-mentions belong to the editor.
			item.command === "/attach"
				? { ...item, description: "Attach files or images" }
				: item,
		);
		const skills = this.skills.map((skill) => ({
			label: `/${skill.name || skill.id}`,
			description: skill.description || "Skill",
			skill,
			icon: "skill",
		}));
		this.suggest = {
			start: slash.start,
			end: slash.end,
			items: [
				...filterSuggestions(commands, slash.query),
				...filterSuggestions(skills, slash.query),
			],
			active: 0,
		};
		this.renderSuggest();
	}

	renderSuggest() {
		const state = this.suggest;
		this.popup.replaceChildren();
		if (!state) return;
		if (!state.items.length) {
			this.popup.append(el("div", "suggest-empty", "No matching commands"));
		}
		state.items.forEach(
			(/** @type {any} */ item, /** @type {number} */ index) => {
				const row = el(
					"div",
					`suggest-item${index === state.active ? " active" : ""}`,
				);
				row.id = `suggest-item-${index}`;
				row.setAttribute("role", "option");
				row.setAttribute("aria-selected", String(index === state.active));
				if (item.icon) {
					const glyph = el("span", "suggest-icon");
					glyph.innerHTML = iconSvg(item.icon, { size: "sm" });
					glyph.setAttribute("aria-hidden", "true");
					row.append(glyph);
				}
				row.append(
					el("span", "suggest-label", item.label),
					el("span", "suggest-description", item.description),
				);
				row.addEventListener("mousedown", (event) => {
					event.preventDefault();
					this.applySuggest(item);
				});
				this.popup.append(row);
			},
		);
		this.popup.hidden = false;
		this.prompt.setAttribute("aria-expanded", "true");
		this.prompt.setAttribute(
			"aria-activedescendant",
			`suggest-item-${Math.max(0, state.active)}`,
		);
	}

	closeSuggest() {
		this.suggest = undefined;
		this.popup.hidden = true;
		this.popup.replaceChildren();
		this.prompt.setAttribute("aria-expanded", "false");
		this.prompt.removeAttribute("aria-activedescendant");
	}

	/** @param {any} item */
	applySuggest(item) {
		const state = this.suggest;
		if (!state || !item) return;
		const value = this.prompt.value;
		this.prompt.value = value.slice(0, state.start) + value.slice(state.end);
		this.closeSuggest();
		if (item.skill) {
			this.prompt.value =
				`Use the ${item.skill.name || item.skill.id} skill. ${this.prompt.value}`.trimEnd() +
				" ";
		} else if (item.command === "/plan") {
			this.planNext = true;
			this.view.setStatus("The next message is planned first");
		} else if (item.command === "/model") {
			if (this.modelMenu) this.modelMenu.open = true;
		} else if (item.command === "/attach") {
			this.fileInput.click();
		} else void this.view.command(item.command);
		this.grow();
		this.refresh();
		this.prompt.focus();
	}

	// ---------- attachments ----------

	/** @param {File[]} files */
	async addFiles(files) {
		for (const file of files) {
			if (IMAGE_TYPES.includes(file.type)) {
				if (this.pendingImages.length >= MAX_IMAGES) {
					this.view.setBanner(
						`Up to ${MAX_IMAGES} images per message.`,
						"warning",
					);
					continue;
				}
				if (file.size > MAX_IMAGE_BYTES) {
					this.view.setBanner(`${file.name} is larger than 10 MB.`, "warning");
					continue;
				}
				this.pendingImages.push({
					id: `img-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
					name: file.name || "image",
					mimeType: file.type,
					dataBase64: await readBase64(file),
					sizeBytes: file.size,
				});
			} else {
				if (this.pendingFiles.length >= MAX_FILES) {
					this.view.setBanner(
						`Up to ${MAX_FILES} files per message.`,
						"warning",
					);
					continue;
				}
				const content = await file.text().catch(() => "");
				if (!content || content.includes("\u0000")) {
					this.view.setBanner(
						`${file.name} is not a text file, so it can't be attached.`,
						"warning",
					);
					continue;
				}
				if (content.length > MAX_FILE_CHARS) {
					this.view.setBanner(
						`${file.name} is too large to attach (over 400,000 characters).`,
						"warning",
					);
					continue;
				}
				this.pendingFiles.push({
					name: file.name.replace(/[\\/]/g, "_").replace(/^\.+/, "") || "file",
					content,
				});
			}
		}
		this.renderAttachments();
		this.refresh();
		this.prompt.focus();
	}

	renderAttachments() {
		this.images.replaceChildren();
		for (const item of this.pendingImages) {
			const chip = el("span", "image-chip");
			chip.title = item.name;
			const thumb = /** @type {HTMLImageElement} */ (
				el("img", "image-chip-thumb")
			);
			thumb.alt = item.name;
			thumb.src = `data:${item.mimeType};base64,${item.dataBase64}`;
			thumb.addEventListener("click", () =>
				this.view.lightbox.open(thumb.src, item.name),
			);
			chip.append(
				thumb,
				this.removeButton(item.name, () => {
					this.pendingImages = this.pendingImages.filter(
						(entry) => entry !== item,
					);
					this.renderAttachments();
					this.refresh();
				}),
			);
			this.images.append(chip);
		}
		this.images.hidden = this.pendingImages.length === 0;
		this.attachments.replaceChildren();
		for (const file of this.pendingFiles) {
			const chip = el("span", "attachment-chip");
			chip.title = `${file.name} · ${file.content.length.toLocaleString("en-US")} characters`;
			const name = el("span", "attachment-label");
			name.innerHTML = iconSvg("file", { size: "sm" });
			name.append(file.name);
			chip.append(
				name,
				this.removeButton(file.name, () => {
					this.pendingFiles = this.pendingFiles.filter(
						(entry) => entry !== file,
					);
					this.renderAttachments();
					this.refresh();
				}),
			);
			this.attachments.append(chip);
		}
		this.attachments.hidden = this.pendingFiles.length === 0;
	}

	/** @param {string} name @param {() => void} run */
	removeButton(name, run) {
		const remove = /** @type {HTMLButtonElement} */ (
			el("button", "attachment-remove")
		);
		remove.type = "button";
		remove.setAttribute("aria-label", `Remove ${name}`);
		remove.title = "Remove";
		remove.innerHTML = iconSvg("close", { size: "sm" });
		remove.addEventListener("click", run);
		return remove;
	}

	// ---------- models ----------

	async loadModels() {
		if (this.models) return;
		this.modelList.replaceChildren(
			el("div", "model-menu-empty", "Loading models…"),
		);
		try {
			this.models = await this.view.context.request("chat.models", {
				folder: this.view.folder,
			});
		} catch {
			this.models = [{ id: "auto", label: "Auto" }];
		}
	}

	renderModels() {
		const query = this.modelFilter.value.trim().toLowerCase();
		const matches = (this.models ?? []).filter(
			(item) =>
				!query ||
				[item.id, item.label, item.description]
					.filter(Boolean)
					.some((value) => String(value).toLowerCase().includes(query)),
		);
		if (!matches.length) {
			this.modelList.replaceChildren(
				el("div", "model-menu-empty", "No matching models"),
			);
			return;
		}
		const option = (/** @type {any} */ item) => {
			const node = el("button", "model-option");
			node.setAttribute("type", "button");
			node.setAttribute("role", "option");
			node.setAttribute("aria-selected", String(item.id === this.model));
			const nice = modelDisplayName(item.id);
			// One line a model: its name. The endpoint's id is on hover.
			node.append(
				el(
					"span",
					"model-option-name",
					item.id === "auto"
						? "Auto"
						: nice && nice !== item.id
							? nice
							: item.label || item.id,
				),
			);
			if (item.id === "auto")
				node.append(
					el("span", "model-option-detail", "Picks a model per request"),
				);
			else node.title = item.id;
			if (item.id === this.view.defaults?.model)
				node.append(el("span", "model-option-default", "Default"));
			node.addEventListener("click", () => {
				this.setModel(item.id);
				this.modelMenu.open = false;
				void this.view.savePreferences();
				this.prompt.focus();
			});
			return node;
		};
		const { top, groups } = groupModels(matches, this.model);
		const children = top.map(option);
		for (const entry of groups) {
			const section = /** @type {HTMLDetailsElement} */ (
				el("details", "model-group")
			);
			section.open = true;
			const heading = el("summary", "model-group-heading");
			heading.append(
				el("span", undefined, entry.group),
				el("span", "model-group-count", String(entry.items.length)),
			);
			section.append(heading, ...entry.items.map(option));
			children.push(section);
		}
		this.modelList.replaceChildren(...children);
	}

	/** @param {string} id */
	setModel(id) {
		this.model = id || "auto";
		const item = this.models?.find((entry) => entry.id === this.model);
		const shown = modelDisplayName(this.model);
		const label =
			this.model === "auto"
				? "Auto"
				: shown && shown !== this.model
					? shown
					: item?.label || this.model;
		this.modelName = label;
		this.modelCurrent.textContent = label;
		// The levels the provider lists for this model, then the ones it
		// reports when asked about this model alone.
		this.showEfforts(this.model === "auto" ? [] : (item?.efforts ?? []));
		if (this.model !== "auto") void this.askEfforts(this.model);
	}

	/** @param {string[]} levels */
	showEfforts(levels) {
		this.effortRow.hidden = !levels.length;
		this.renderEfforts(levels);
		this.showModel();
	}

	/** Ask the provider which effort levels a model takes. @param {string} model */
	async askEfforts(model) {
		/** @type {{ efforts?: string[] | null } | undefined} */
		let answer;
		try {
			answer = await this.view.context.request("chat.modelEfforts", { model });
		} catch {
			return;
		}
		if (this.model !== model || !Array.isArray(answer?.efforts)) return;
		const item = this.models?.find((entry) => entry.id === model);
		if (item) item.efforts = answer.efforts;
		this.showEfforts(answer.efforts);
	}

	/** The effort buttons, for the levels this model has. @param {string[]} levels */
	renderEfforts(levels) {
		const names = Object.fromEntries(
			[...this.effort.options].map((option) => [option.value, option.text]),
		);
		// Until someone picks a level (here, or saved for the chat or as the
		// default), a model starts at Medium where it takes it: the select's
		// first option, None, is no choice of theirs.
		if (
			levels.length &&
			(!this.effortChosen || !levels.includes(this.effort.value))
		)
			this.effort.value = levels.includes("medium")
				? "medium"
				: (levels[levels.length - 1] ?? this.effort.value);
		this.effortChoices.replaceChildren(
			...levels
				.filter((level) => names[level])
				.map((level) => {
					const button = /** @type {HTMLButtonElement} */ (
						el("button", "model-effort-choice", names[level])
					);
					button.type = "button";
					button.setAttribute("role", "radio");
					button.setAttribute(
						"aria-checked",
						String(level === this.effort.value),
					);
					button.addEventListener("click", () => {
						this.effortChosen = true;
						this.effort.value = level;
						for (const other of this.effortChoices.children)
							other.setAttribute("aria-checked", String(other === button));
						this.effort.dispatchEvent(new Event("change"));
					});
					return button;
				}),
		);
	}

	/** The chip (model · effort) and the Make default button. */
	showModel() {
		const effort = this.effortRow.hidden
			? ""
			: (this.effort.selectedOptions[0]?.text ?? "");
		const name = this.modelName ?? "Auto";
		this.modelLabel.textContent = effort ? `${name} · ${effort}` : name;
		const defaults = this.view.defaults ?? {};
		const same =
			(defaults.model || "auto") === this.model &&
			(this.effortRow.hidden || !defaults.effort
				? true
				: defaults.effort === this.effort.value);
		this.makeDefault.disabled = same;
		this.makeDefault.textContent = same
			? "Default for new chats"
			: "Make default";
	}

	/** This model and effort for every new chat. */
	async saveDefault() {
		const values = this.values();
		try {
			this.view.defaults = await this.view.context.request("chat.setDefaults", {
				model: values.model,
				...(values.effort ? { effort: values.effort } : {}),
			});
		} catch (error) {
			this.view.context.toast?.(
				`Couldn't make it the default: ${error instanceof Error ? error.message : String(error)}`,
			);
			return;
		}
		this.showModel();
		this.view.context.toast?.(
			`New chats start on ${this.modelLabel.textContent}.`,
		);
	}

	/** Unrestricted is decided at the computer for a chat on a computer
	 * reached from a browser tab (remote.ts): it is offered only where it can
	 * be chosen. @param {boolean} atComputer */
	limitPermissions(atComputer) {
		const option = [...this.permission.options].find(
			(item) => item.value === "unrestricted",
		);
		if (!option) return;
		option.disabled = atComputer;
		option.title = atComputer
			? "Set unrestricted in HitchQuill on the computer"
			: "";
		if (!option.dataset.label) option.dataset.label = option.textContent ?? "";
		option.textContent = atComputer
			? `${option.dataset.label} (on the computer)`
			: option.dataset.label;
	}

	/** @param {string} mode */
	setPermission(mode) {
		if (![...this.permission.options].some((option) => option.value === mode))
			return;
		this.permission.value = mode;
		this.permissionChip.dataset.mode = mode;
		// Unrestricted is the risky mode, so it always looks risky (amber).
		this.permissionChip.classList.toggle("t-attn", mode === "unrestricted");
	}

	/** @param {{ model?: string, effort?: string, permissionMode?: string }} preferences */
	applyPreferences(preferences = {}) {
		const defaults = this.view.defaults ?? {};
		const model = preferences.model || defaults.model || "auto";
		const effort =
			preferences.effort ||
			(model === defaults.model ? defaults.effort : undefined);
		this.effortChosen = Boolean(effort);
		if (effort) this.effort.value = effort;
		this.setModel(model);
		this.setPermission(
			preferences.permissionMode || this.view.defaultPermission,
		);
	}

	values() {
		return {
			model: this.model,
			...(this.model !== "auto" && !this.effortRow.hidden
				? { effort: this.effort.value }
				: {}),
			permissionMode: this.permission.value,
		};
	}

	/** The folder chip. @param {string} name */
	setFolderName(name) {
		this.cityChip.hidden = !name;
		this.cityChip.innerHTML = `${iconSvg("folder", { size: "sm" })}`;
		this.cityChip.append(name);
		if (!this.view.sessionId && this.view.hooks?.pickProject) {
			this.cityChip.insertAdjacentHTML(
				"beforeend",
				iconSvg("caret-down", { size: "sm" }),
			);
			this.cityChip.title = "Choose where this chat works";
			this.cityChip.setAttribute("aria-haspopup", "menu");
			return;
		}
		this.cityChip.removeAttribute("aria-haspopup");
		this.cityChip.title = inBrowserTab()
			? `Working in ${name}. Click to copy its path.`
			: `Working in ${name}. Click to show it in Finder.`;
	}

	// ---------- send / stop state ----------

	refresh() {
		const running = this.view.running;
		const has =
			Boolean(this.prompt.value.trim()) ||
			this.pendingImages.length > 0 ||
			this.pendingFiles.length > 0;
		this.prompt.placeholder = running
			? "Add to this run…"
			: this.planNext
				? "Describe what to plan first…"
				: this.nextPrompt && !this.prompt.value
					? this.nextPrompt
					: this.view.business
						? "Ask HitchQuill anything, or ask it to draft something…"
						: "Ask HitchQuill to change, explain, or investigate…";
		this.prompt.title =
			!running && this.nextPrompt && !this.prompt.value
				? "Press Tab to use this suggestion"
				: "";
		this.send.hidden = !has;
		this.sendLabel.hidden = !running;
		this.sendLabel.textContent = running ? "Send" : "";
		this.send.classList.toggle("has-label", running);
		this.send.title = running
			? `↵ Send · ${this.view.mac ? "⌥↵" : "Alt+↵"} Queue for after this turn`
			: "Send (Enter)";
		this.cancel.hidden = !running;
		this.cancel.disabled = !running;
		this.cancel.title = "Stop this chat and its background work (Escape)";
		this.view.plans?.render();
	}

	/** @param {string} text */
	setNextPrompt(text) {
		this.nextPrompt = text;
		this.refresh();
	}

	// ---------- context ring ----------

	/** @param {any} usage */
	setUsage(usage) {
		if (!usage) return;
		if (usage.chatCost) this.chatCost = usage.chatCost;
		const limit = Number(usage.availableInputTokens);
		if (!Number.isFinite(limit) || limit <= 0) return;
		this.usage = usage.overhead
			? usage
			: { ...usage, overhead: this.usage?.overhead };
		const overhead = this.usage.overhead || {};
		const used =
			(usage.historyTokens || 0) +
			(usage.attachmentTokens || 0) +
			Object.values(overhead).reduce(
				(sum, value) => sum + (Number(value) || 0),
				0,
			);
		const percent = Math.max(0, Math.min(100, (used / limit) * 100));
		this.ring.hidden = false;
		this.ring.dataset.level =
			percent >= 90 ? "high" : percent >= 70 ? "warn" : "ok";
		this.ring.style.setProperty("--ring-percent", String(percent));
		const business = this.view.business && !this.contextDetail;
		this.ringLabel.textContent = business
			? `${Math.round(percent)}% full`
			: `${percent < 10 ? percent.toFixed(1) : Math.round(percent)}%`;
		const text = business
			? plainContextRingText(percent)
			: `Context ${Math.round(percent)}% · ${compactTokens(used)} of ${compactTokens(limit)} tokens`;
		this.ring.title = `${text}${business ? " Click for details." : ". Click for the breakdown."}`;
		this.ring.setAttribute("aria-label", text);
		this.usageNumbers = {
			used,
			limit,
			percent,
			threshold: Math.min(limit, Number(usage.thresholdTokens) || limit),
		};
		if (!this.popover.hidden) this.renderPopover();
	}

	/** @param {boolean} open */
	setPopover(open) {
		this.popover.hidden = !open;
		this.ring.setAttribute("aria-expanded", String(open));
		if (open) {
			this.renderPopover();
			this.keepInside(this.popover);
		}
	}

	/**
	 * Slides a popover back inside the chat when the chat is narrow (side by
	 * side with others), so no part of it is cut off.
	 * @param {HTMLElement} popover
	 */
	keepInside(popover) {
		popover.style.removeProperty("right");
		const host = this.view.host.getBoundingClientRect();
		const box = popover.getBoundingClientRect();
		const over = host.left + 8 - box.left;
		if (over > 0) popover.style.right = `${-over}px`;
	}

	renderPopover() {
		const numbers = this.usageNumbers;
		this.popover.replaceChildren();
		if (!numbers) return;
		const usage = this.usage;
		const business = this.view.business && !this.contextDetail;
		const head = el("div", "ctx-head");
		head.append(
			el(
				"strong",
				undefined,
				business ? "How full this chat is" : "Context window",
			),
			el(
				"span",
				"ctx-total",
				business
					? `${Math.round(numbers.percent)}% full`
					: `${compactTokens(numbers.used)} / ${compactTokens(numbers.limit)} · ${Math.round(numbers.percent)}%`,
			),
		);
		this.popover.append(head);
		const limit = Math.max(1, numbers.limit);
		const overhead = usage.overhead || {};
		/** @type {Array<[string, string, number]>} */
		const parts = /** @type {Array<[string, string, number]>} */ (
			[
				["messages", "Messages", usage.historyTokens],
				["attachments", "Attachments", usage.attachmentTokens],
				["tools", "System tools", overhead.toolTokens],
				["mcp", "MCP tools", overhead.mcpTokens],
				["skills", "Skills & agents", overhead.skillTokens],
				[
					"instructions",
					"Project instructions",
					(overhead.instructionTokens || 0) + (overhead.knowledgeTokens || 0),
				],
				["prompt", "System prompt", overhead.systemPromptTokens],
			]
				.map(([key, label, value]) => [key, label, Number(value) || 0])
				.filter(([, , value]) => Number(value) > 0)
		);
		// The bar fills as the chat does, a colour a part, as Claude's does.
		const bar = el("div", "ctx-bar");
		bar.setAttribute("role", "meter");
		bar.setAttribute("aria-label", "Context used");
		bar.setAttribute("aria-valuemin", "0");
		bar.setAttribute("aria-valuemax", "100");
		bar.setAttribute("aria-valuenow", String(Math.round(numbers.percent)));
		const segments = business
			? [["messages", numbers.used]]
			: parts.length
				? parts.map(([key, , value]) => [key, value])
				: [["messages", numbers.used]];
		for (const [key, value] of segments) {
			const segment = el("span");
			segment.dataset.part = String(key);
			segment.style.flexBasis = `${Math.max(0.4, (Number(value) / limit) * 100)}%`;
			bar.append(segment);
		}
		this.popover.append(bar);
		if (business)
			this.popover.append(
				el("p", "ctx-note", plainContextRingText(numbers.percent)),
			);
		else {
			const list = el("div", "ctx-rows");
			const row = (
				/** @type {string} */ key,
				/** @type {string} */ label,
				/** @type {number} */ value,
				child = false,
			) => {
				const item = el("div", child ? "ctx-row ctx-child" : "ctx-row");
				const swatch = el("i");
				swatch.dataset.part = key;
				item.append(
					swatch,
					el("span", undefined, label),
					el("span", "ctx-num", compactTokens(value)),
					el("span", "ctx-pct", `${((value / limit) * 100).toFixed(1)}%`),
				);
				list.append(item);
			};
			for (const [key, label, value] of parts) {
				row(key, label, value);
				if (key !== "messages") continue;
				// What the messages are: the person's, the model's, tool output.
				for (const [name, tokens] of [
					["You", usage.historyUserTokens],
					["Assistant", usage.historyAssistantTokens],
					["Tool results", usage.historyToolTokens],
				])
					if (Number(tokens) > 0) row(key, String(name), Number(tokens), true);
			}
			row("free", "Free space", Math.max(0, limit - numbers.used));
			this.popover.append(list);
			this.popover.append(
				el(
					"p",
					"ctx-note",
					`Compacts at ${compactTokens(numbers.threshold)} of messages.`,
				),
			);
		}
		const actions = el("div", "card-actions");
		const compact = el(
			"button",
			"t-btn",
			business ? "Make room" : "Compact now",
		);
		compact.setAttribute("type", "button");
		compact.addEventListener("click", () => {
			this.setPopover(false);
			void this.view.command("/compact");
		});
		const toggle = el(
			"button",
			"t-btn t-ghost ctx-detail-toggle",
			this.contextDetail ? "Hide detail" : "Show detail",
		);
		toggle.setAttribute("type", "button");
		toggle.addEventListener("click", () => {
			this.contextDetail = !this.contextDetail;
			this.setUsage(this.usage);
			this.renderPopover();
		});
		actions.append(compact);
		if (this.view.business) actions.append(toggle);
		this.popover.append(actions);
		this.popover.append(this.costSection());
	}

	/** What this chat has cost, as the daemon adds it up (chat-cost.ts). */
	costSection() {
		const section = el("div", "ctx-cost");
		section.append(el("strong", undefined, "This chat's cost"));
		const lines = chatCostLines(this.chatCost);
		if (!lines) {
			section.append(el("div", "ctx-cost-line", "Nothing spent yet."));
			return section;
		}
		section.dataset.level = lines.level;
		section.append(el("div", "ctx-cost-spend", lines.spend));
		if (lines.percent !== null) {
			const meter = el("div", "ctx-cost-meter");
			meter.setAttribute("aria-hidden", "true");
			const fill = el("span");
			fill.style.width = `${lines.percent}%`;
			meter.append(fill);
			section.append(meter);
		}
		const detail = this.view.business
			? []
			: [lines.cache, lines.subagents, lines.orchestration, lines.breaks];
		for (const text of detail)
			if (text) section.append(el("div", "ctx-cost-line", text));
		return section;
	}
}
