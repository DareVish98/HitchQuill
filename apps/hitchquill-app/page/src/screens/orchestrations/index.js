// The Orchestrations screen, as the shell's (library.js, the Orchestrations
// section as a page of its own): every orchestration with its state; one open
// shows its progress, what needs you, the map of its steps round the
// coordination hub (or a grid of its chats) and the picked step with its
// report, steers and the tell box. Its parts are orchestration-ui.mjs, shared
// with HitchQuill Code; every button there posts the full tab's messages,
// which `route` turns into this screen's requests.
import "./orchestrations.css";
import {
	configureOrchestration,
	focusedDraft,
	restoreFocus,
} from "@media/orchestration-ui.mjs";
import { shown } from "../../shown.js";
import { cityReader, groupByCity, plainError } from "./cities.js";
import { orchestrationGrid } from "./grid.js";
import { orchestrationDetail } from "./map.js";
import {
	button,
	CHIP_TONE,
	chip,
	empty,
	errorBox,
	h,
	icon,
	row,
} from "./parts.js";
import { pickTemplate, startOrchestration } from "./start.js";
import { addStyles } from "./styles.js";

/** @typedef {import("../../context.js").ScreenContext} ScreenContext */

/** The list's chip for an orchestration's state. */
export const ORCHESTRATION_STATE = {
	running: ["running", "Running"],
	starting: ["running", "Running"],
	queued: ["", "Queued"],
	waiting_approval: ["waiting", "Needs you"],
	waiting_input: ["waiting", "Needs you"],
	needs_input: ["waiting", "Needs you"],
	completed: ["done", "Complete"],
	done: ["done", "Complete"],
	failed: ["failed", "Failed"],
	cancelled: ["", "Stopped"],
	interrupted: ["", "Stopped"],
};

/** The state the list shows: a step waiting on you puts the whole
 * orchestration at "Needs you", as the shell's list does. */
export function listState(item) {
	if (item.status === "completed" || item.status === "failed")
		return item.status;
	const waiting = (item.full?.children ?? item.children ?? []).some(
		(child) =>
			child.approval ||
			child.question ||
			child.status === "waiting_approval" ||
			child.status === "needs_input",
	);
	return waiting ? "needs_input" : item.status;
}

/** How often the screen reads the orchestrations again, while something
 * runs and while all is quiet. */
const BUSY_MS = 4_000;
const QUIET_MS = 15_000;

export default {
	/** Kept mounted while another screen shows (main.js): the list is there
	 * at once on the way back and is read again behind it. */
	keep: true,
	/** @param {HTMLElement} root @param {ScreenContext} context @param {any} arg */
	mount(root, context, arg) {
		const screen = new OrchestrationsScreen(root, context);
		this.screen = screen;
		screen.apply(arg);
		void screen.load();
		return () => screen.dispose();
	},
	/** @param {any} arg */
	update(arg) {
		this.screen?.apply(arg);
		this.screen?.draw();
	},
	hide() {
		const screen = this.screen;
		if (!screen) return;
		clearTimeout(screen.timer);
		clearTimeout(screen.soonTimer);
	},
	/** @param {any} arg */
	show(arg) {
		this.screen?.apply(arg);
		this.screen?.draw();
		void this.screen?.load();
	},
};

class OrchestrationsScreen {
	/** @param {HTMLElement} root @param {ScreenContext} context */
	constructor(root, context) {
		this.root = root;
		this.context = context;
		/** @type {{ business: boolean, items: any[], error?: string, now: number } | undefined} */
		this.data = undefined;
		/** @type {string | undefined} */
		this.error = undefined;
		this.query = "";
		/** @type {{ id: string, folder?: string } | undefined} */
		this.open = undefined;
		/** The picked step and map page of the open orchestration. */
		this.pick = { step: undefined, page: undefined };
		/** @type {"map" | "grid"} */
		this.view = "map";
		this.gridState = { focused: undefined };
		this.stopping = new Set();
		this.timer = 0;
		this.soonTimer = 0;
		this.disposed = false;
		// A screen mounted before may leave its own class on the shared root
		// (the workspace's grid would squeeze this page into one column).
		root.className = "screen orch-screen";
		this.removeStyles = addStyles();
		/** The chat list's cities, for the list's city groups. */
		this.cities = cityReader(context);
		this.head = h("header", { class: "lib-head" });
		this.panel = h("div", {
			class: "lib-panel",
			"aria-live": "polite",
			"data-tab": "orchestrations",
		});
		root.append(
			h(
				"div",
				{ class: "library" },
				h("div", { class: "lib-main" }, this.head, this.panel),
			),
		);
		configureOrchestration({
			postMessage: (message) => void this.route(message),
			render: () => this.draw(),
		});
		this.off = [
			context.on("orchestrations", () => this.soon()),
			context.on("run", (message) => {
				if (message.end) this.soon();
			}),
		];
		this.visible = () => {
			if (!document.hidden) this.soon();
		};
		document.addEventListener("visibilitychange", this.visible);
	}

	dispose() {
		this.disposed = true;
		clearTimeout(this.timer);
		clearTimeout(this.soonTimer);
		for (const off of this.off) off();
		document.removeEventListener("visibilitychange", this.visible);
		this.removeStyles();
		this.root.classList.remove("orch-screen", "lib-detail");
		configureOrchestration({ postMessage: () => {}, render: () => {} });
	}

	/** `arg`: `{ id, folder, step? }` opens one orchestration, `{ list: true }`
	 * the list, `{ newOrchestration: true }` the form. */
	apply(arg) {
		if (arg?.id) {
			this.open = { id: arg.id, folder: arg.folder };
			this.pick = { step: arg.step, page: undefined };
		} else if (arg?.list) this.open = undefined;
		if (arg?.newOrchestration) void this.create();
	}

	/** Reads again shortly, once, however many events arrive. */
	soon() {
		clearTimeout(this.soonTimer);
		// Hidden, it reads again when it shows (show()).
		if (!shown(this.root)) return;
		this.soonTimer = window.setTimeout(() => void this.load(), 250);
	}

	async load(fresh = false) {
		clearTimeout(this.timer);
		try {
			const [data] = await Promise.all([
				this.context.request(
					"orchestrations.list",
					fresh ? { fresh: true } : {},
				),
				this.cities.read(),
			]);
			this.data = data;
			this.error = undefined;
		} catch (error) {
			// Never a raw code: a store that cannot be read says nothing, and
			// anything else is one plain sentence.
			this.error = plainError(/** @type {Error} */ (error).message);
			if (!this.error && !this.data)
				this.data = { business: false, items: [], now: Date.now() };
		}
		if (this.disposed) return;
		for (const id of [...this.stopping]) {
			const item = this.data?.items.find((entry) => entry.id === id);
			if (!item || item.stopped) this.stopping.delete(id);
		}
		this.draw();
		const busy = this.data?.items.some((item) =>
			["running", "starting", "queued"].includes(item.status),
		);
		this.timer = window.setTimeout(
			() => {
				if (shown(this.root)) void this.load();
			},
			busy ? BUSY_MS : QUIET_MS,
		);
	}

	current() {
		const open = this.open;
		if (!open) return undefined;
		return this.data?.items.find(
			(item) =>
				item.id === open.id && (!open.folder || item.folder === open.folder),
		);
	}

	// ------------------------------------------------------------ drawing

	draw() {
		if (this.disposed) return;
		const focused = focusedDraft();
		const key = /** @type {HTMLElement | null} */ (document.activeElement)
			?.dataset?.key;
		const item = this.current();
		this.root.classList.toggle("lib-detail", Boolean(item));
		this.head.replaceChildren(...(item ? [] : [this.pageHead()]));
		const listError = plainError(this.data?.error);
		let content;
		if (this.error && !this.data)
			content = [errorBox(this.error, () => void this.load(true))];
		else if (!this.data)
			content = [h("p", { class: "lib-loading", text: "Loading…" })];
		else if (item) content = this.detail(item);
		else if (this.open && this.data)
			content = [
				empty(
					"This orchestration is no longer available.",
					button("All orchestrations", () => {
						this.open = undefined;
						this.draw();
					}),
				),
			];
		else content = this.list();
		this.panel.replaceChildren(
			...(listError && !item ? [errorBox(listError)] : []),
			...content.filter(Boolean),
		);
		restoreFocus(focused);
		if (key && !focused)
			/** @type {HTMLElement | undefined} */ (
				[...this.root.querySelectorAll("[data-key]")].find(
					(node) => /** @type {HTMLElement} */ (node).dataset.key === key,
				)
			)?.focus({
				preventScroll: true,
			});
	}

	pageHead() {
		const search = h("input", {
			class: "lib-search-input",
			type: "search",
			placeholder: "Filter orchestrations…",
			"aria-label": "Filter orchestrations",
			value: this.query,
			spellcheck: "false",
			autocomplete: "off",
			"data-key": "orch-filter",
			oninput: (event) => {
				this.query = event.target.value;
				this.draw();
			},
			onkeydown: (event) => {
				if (event.key === "Escape" && event.target.value) {
					event.preventDefault();
					this.query = "";
					this.draw();
				}
			},
		});
		return h(
			"div",
			{ class: "lib-page-head" },
			h(
				"div",
				{ class: "lib-page-heading" },
				h("div", { class: "lib-eyebrow", text: "WORKSPACE" }),
				h("h1", { class: "lib-page-title" }, "Orchestrations"),
				h(
					"p",
					{ class: "lib-page-about" },
					"Follow agent handoffs and see which steps need your input.",
				),
			),
			h(
				"div",
				{ class: "lib-toolbar-actions" },
				(this.data?.items.length ?? 0) > 5 || this.query
					? h(
							"label",
							{ class: "lib-search orch-search" },
							icon("search", { size: "sm" }),
							search,
						)
					: null,
				button("Start from template", () => void this.fromTemplate(), {
					iconName: "board",
					key: "template",
				}),
				button("New orchestration", () => void this.create(), {
					kind: "t-primary",
					iconName: "plus",
					key: "new",
				}),
				button(
					"Subagent runs",
					() => this.context.navigate("library", { tab: "agents" }),
					{ iconName: "agent", key: "subagents" },
				),
			),
		);
	}

	list() {
		const all = this.data?.items ?? [];
		if (!all.length)
			return [
				empty(
					"No orchestrations yet. Start one when the work needs several agents, each on its own step.",
					button("New orchestration", () => void this.create(), {
						kind: "t-primary",
						iconName: "plus",
						key: "empty-new",
					}),
				),
			];
		const needle = this.query.trim().toLowerCase();
		const items = all.filter(
			(item) =>
				!needle ||
				[
					item.title,
					item.objective,
					...item.children.map((child) => child.title),
				]
					.filter(Boolean)
					.some((value) => value.toLowerCase().includes(needle)),
		);
		if (!items.length)
			return [
				empty(
					`Nothing matches “${this.query}”.`,
					button(
						"Clear filter",
						() => {
							this.query = "";
							this.draw();
						},
						{ kind: "t-ghost" },
					),
				),
			];
		const groups = groupByCity(items, this.cities.current, {
			sessions: (item) => [item.parentSessionId],
			folder: (item) => item.folder,
			fallback: (item) => item.folderName,
		});
		return groups.map((group) =>
			h(
				"section",
				{ class: "orch-city", "aria-label": group.name },
				h(
					"h2",
					{ class: "orch-city-title" },
					icon("folder", { size: "sm" }),
					h("span", { text: group.name }),
					h("span", {
						class: "orch-city-count",
						text: String(group.items.length),
					}),
				),
				h(
					"div",
					{ class: "lib-list" },
					group.items.map((item) => {
						const [tone, label] = item.stopped
							? ["", "Stopped"]
							: (ORCHESTRATION_STATE[listState(item)] ?? ["", "Idle"]);
						return row({
							key: `orchestration:${item.id}`,
							lead: icon("orchestration", { size: "sm" }),
							title: item.title || "Orchestration",
							titleAction: () => this.show(item),
							sub: item.steps
								? `${item.done ?? 0} of ${item.steps} ${item.steps === 1 ? "step" : "steps"}`
								: undefined,
							meta: [chip(label, CHIP_TONE[tone])],
						});
					}),
				),
			),
		);
	}

	show(item) {
		this.open = { id: item.id, folder: item.folder };
		this.pick = { step: undefined, page: undefined };
		this.gridState = { focused: undefined };
		this.draw();
		this.root.scrollTo?.(0, 0);
	}

	detail(item) {
		const business = this.data?.business === true;
		const now = this.data?.now ?? Date.now();
		return orchestrationDetail(item, {
			business,
			now,
			pick: this.pick,
			render: () => this.draw(),
			back: () => {
				this.open = undefined;
				this.draw();
			},
			stop: () => void this.stop(item),
			stopping: this.stopping.has(item.id),
			openChat: (sessionId) => this.openChat(item, sessionId),
			retry: (childId) => void this.retry(item, childId),
			view: this.view,
			setView: (view) => {
				this.view = view;
				this.draw();
			},
			grid: () =>
				orchestrationGrid(item.full, {
					business,
					now,
					state: this.gridState,
					render: () => this.draw(),
					openChat: (sessionId) => this.openChat(item, sessionId),
					answer: (tile, answer) =>
						void this.act(item, "orchestrations.answer", {
							sessionId: tile.id,
							runId: tile.question.runId,
							requestId: tile.question.requestId,
							answer,
						}),
					decide: (tile, approved) =>
						void this.act(item, "orchestrations.decide", {
							sessionId: tile.id,
							runId: tile.approval.runId,
							requestId: tile.approval.requestId,
							approved,
						}),
				}),
		});
	}

	// ------------------------------------------------------------ actions

	openChat(item, sessionId) {
		if (!sessionId) return;
		this.context.navigate("workspace", { sessionId, folder: item.folder });
	}

	/** Runs one of this orchestration's requests, then reads the list again. */
	async act(item, kind, fields = {}) {
		try {
			const result = await this.context.request(kind, {
				id: item.id,
				folder: item.folder,
				...fields,
			});
			void this.load(true);
			return result;
		} catch (error) {
			this.context.toast(/** @type {Error} */ (error).message);
			void this.load(true);
			return undefined;
		}
	}

	/** What a button of the shared parts asked for (the full tab's messages). */
	async route(message) {
		const item = this.current();
		if (!item || !message || typeof message !== "object") return;
		const { type } = message;
		if (type === "openChat") this.openChat(item, message.sessionId);
		else if (type === "openParent") this.openChat(item, item.parentSessionId);
		else if (type === "openOnGrid") {
			this.view = "grid";
			this.draw();
		} else if (type === "stop") await this.stop(item, true);
		else if (type === "answer")
			await this.act(item, "orchestrations.answer", {
				sessionId: message.sessionId,
				runId: message.runId,
				requestId: message.requestId,
				answer: message.answer,
			});
		else if (type === "decide")
			await this.act(item, "orchestrations.decide", {
				sessionId: message.sessionId,
				runId: message.runId,
				requestId: message.requestId,
				approved: message.approved === true,
			});
		else if (type === "step") {
			if (message.action === "retry") await this.retry(item, message.sessionId);
			else
				await this.act(item, "orchestrations.step", {
					sessionId: message.sessionId,
					action: message.action,
				});
		} else if (type === "tell")
			await this.act(item, "orchestrations.tell", {
				sessionId: message.sessionId,
				text: message.text,
			});
		else if (type === "followUp") await this.followUp(item, message.sessionId);
		else if (type === "saveTemplate") await this.saveTemplate(item);
		else if (
			type === "openLink" &&
			typeof message.url === "string" &&
			/^https:\/\//.test(message.url)
		)
			await this.context
				.request("app.openLink", { url: message.url })
				.catch((error) => this.context.toast(error.message));
	}

	/** Stop, asked first. `asked`: the shared parts already confirmed it. */
	async stop(item, asked = false) {
		if (!asked) {
			const choice = await this.context.prompt({
				kind: "choice",
				title: "Stop this orchestration?",
				prompt:
					"Every step stops. The work each step has done so far is saved as a commit on its own branch.",
				buttons: ["Stop"],
				tone: "warning",
			});
			if (!choice || !("index" in choice) || choice.index !== 0) return;
		}
		this.stopping.add(item.id);
		this.draw();
		const result = await this.act(item, "orchestrations.stop");
		if (result?.message) this.context.toast(result.message);
		else this.stopping.delete(item.id);
		this.draw();
	}

	/** "Try again on…" and "Retry step": a fresh attempt, on a model picked
	 * from a dropdown when there are models to pick from. */
	async retry(item, childId) {
		const models = this.data?.business
			? []
			: await this.context.request("orchestrations.models").catch(() => []);
		let model;
		if (models.length) {
			const current = item.full.children.find(
				(child) => child.id === childId,
			)?.model;
			const chosen = await this.context.menu({
				title: "Try the step again on",
				placeholder:
					"A fresh attempt in the same worktree, with the same brief",
				items: models.map((entry) => ({
					label: entry.displayName || entry.id,
					...(entry.id === current
						? { description: "its model now", picked: true }
						: {}),
				})),
			});
			if (typeof chosen !== "number") return;
			model = models[chosen]?.id;
		} else {
			const choice = await this.context.prompt({
				kind: "choice",
				title: "Try the step again?",
				prompt: "A fresh attempt in the same worktree, with the same brief.",
				buttons: ["Try again"],
			});
			if (!choice || !("index" in choice) || choice.index !== 0) return;
		}
		await this.act(item, "orchestrations.step", {
			sessionId: childId,
			action: "retry",
			...(model ? { model } : {}),
		});
	}

	/** "Make it a follow-up chat": its prompt to read and edit, then a chat. */
	async followUp(item, sessionId) {
		const draft = await this.act(item, "orchestrations.followUpDraft", {
			sessionId,
		});
		if (!draft) return;
		// A form, not a one-line prompt: the draft runs over several lines.
		const answer = await this.context.form({
			title: "Follow-up chat",
			prompt: "A new chat starts with this, to finish what the step left.",
			accept: "Start chat",
			fields: [
				{
					id: "prompt",
					label: "Message",
					type: "textarea",
					rows: 6,
					value: draft.prompt,
				},
			],
		});
		const text = answer?.values?.prompt?.trim();
		if (!text) return;
		const started = await this.act(item, "orchestrations.followUp", {
			sessionId,
			prompt: text,
		});
		if (started?.sessionId)
			this.context.navigate("workspace", {
				sessionId: started.sessionId,
				folder: started.folder,
			});
	}

	async saveTemplate(item) {
		const answer = await this.context.prompt({
			kind: "input",
			title: "Save the plan as a template",
			prompt: "Start another orchestration from it with Start from template.",
			value: item.title,
			accept: "Save",
		});
		if (!answer || !("value" in answer) || !answer.value.trim()) return;
		const saved = await this.act(item, "orchestrations.saveTemplate", {
			name: answer.value.trim(),
		});
		if (saved?.name) this.context.toast(`Saved "${saved.name}".`);
	}

	async create(prefill) {
		const started = await startOrchestration(this.context, {
			business: this.data?.business === true,
			prefill,
		});
		if (!started) return;
		this.open = { id: started.id, folder: started.folder };
		this.pick = { step: undefined, page: undefined };
		await this.load(true);
	}

	async fromTemplate() {
		const prefill = await pickTemplate(this.context).catch((error) => {
			this.context.toast(error.message);
			return undefined;
		});
		if (prefill) await this.create(prefill);
	}
}
