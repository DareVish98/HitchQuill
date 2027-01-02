// The Scheduled screen: saved tasks that start a chat on a schedule, by
// project, each with its own page (its settings, latest result and every
// run), the form that makes and changes them, and the page of a cloud run.
// HitchQuill Code's Scheduled page (media/library.js in the shell's look),
// drawn with the same classes and stylesheets inside a shadow root.

import { modelDisplayName } from "@media/chat-ui.mjs";
import {
	CUT_NOTE,
	chatLine,
	costText,
	friendlyTime,
	lastRunText,
	nextText,
	PERMISSION_WORDS,
	PLACE_WORDS,
	resultView,
	runLine,
	runStrip,
} from "@media/scheduled-ui.mjs";
import { DESKTOP_ONLY, inBrowserTab, policyFor } from "../../here.js";
import { shown } from "../../shown.js";
import { cityReader, groupByCity } from "../orchestrations/cities.js";
import { mountCloudRun } from "./cloud-run.js";
import { editorDialog, newEditorState, openEditor } from "./editor.js";
import {
	COST_SPANS,
	costFor,
	FIRST_RUNS,
	groupByDay,
	hasOlder,
	historyAsk,
	MORE_RUNS,
	RUN_FILTERS,
} from "./history.js";
import { button, chip, dot, errorBox, h, icon, row } from "./parts.js";
import { screenSheet } from "./styles.js";

/** @typedef {import("../../context.js").ScreenContext} ScreenContext */

/** How often the list is read again while the screen is open (the next-run
 * times move; a run on another computer may have ended). */
const REFRESH_MS = 30_000;

/** Why a control is off in a browser tab on a computer. */
const AT_COMPUTER = "Do this in HitchQuill on the computer";

/** What a pending action's button says, and what failed when it does. */
const ACTION_WORDS = {
	runNow: { busy: "Starting…", failed: "Could not start it" },
	pause: { busy: "Pausing…", failed: "Could not pause it" },
	resume: { busy: "Resuming…", failed: "Could not resume it" },
	remove: { busy: "Deleting…", failed: "Could not delete it" },
	stop: { busy: "Stopping…", failed: "Could not stop it" },
	newWebhook: { busy: "Making a link…", failed: "Could not make a link" },
	copyTemplate: { busy: "Copying…", failed: "Could not copy it" },
};

/** A run's state as a chip, from runTone's word. */
const RUN_CHIP = {
	done: ["Complete", "ok"],
	running: ["Running", "blue"],
	failed: ["Failed", "fail"],
	waiting: ["Waiting", "warm"],
};

/** A task's state as a chip: its latest run first, then whether it is on. */
function taskChip(task) {
	const last = task.last ?? task.runs?.[0];
	return last?.status === "running"
		? ["Running", "blue"]
		: last?.status === "failed"
			? ["Failed", "fail"]
			: task.enabled
				? ["Active", "ok"]
				: ["Paused", ""];
}

class ScheduledScreen {
	/** @param {HTMLElement} root @param {ScreenContext} context */
	constructor(root, context) {
		this.context = context;
		// The screen's own box: the app's screen area is shared by every
		// screen, so the shadow root goes on a child of it.
		const host = document.createElement("div");
		host.className = "scheduled-screen";
		host.style.cssText = "display:block;width:100%;height:100%;min-width:0";
		root.append(host);
		this.shadow = host.attachShadow({ mode: "open" });
		this.shadow.adoptedStyleSheets = [screenSheet()];
		/** @type {any} */
		this.data = undefined;
		this.error = "";
		this.sched = newEditorState();
		/** The task whose page is open. */
		this.detail = undefined;
		/** The cloud run whose page is open: { id, title, from }. */
		this.run = undefined;
		this.stopRun = undefined;
		/** Actions still being carried out, by task id: { word, done }. */
		this.pending = new Map();
		/** Why a task's last action failed, by task id. */
		this.failures = new Map();
		/** Tasks whose whole answer is shown. */
		this.expanded = new Set();
		/** Tasks whose whole prompt (Instructions) is shown. */
		this.promptOpen = new Set();
		/** Run rows opened in place (runs with no chat or log to open). */
		this.runOpen = new Set();
		/** The open task's run history: how many runs, which kind. */
		this.history = { id: "", limit: FIRST_RUNS, status: "all" };
		/** The span the cost row totals. */
		this.costSpan = "d30";
		/** Older runs being read. */
		this.loadingOlder = false;
		/** The chat list's cities, for the list's city groups. */
		this.cities = cityReader(context);
		/** Chats of each project, for the form's chat list. */
		this.projectChats = new Map();
		this.pageDetail = false;
		this.noticeTimer = undefined;
		this.reloadTimer = undefined;
		this.loading = undefined;
		this.wanted = undefined;
		this.ui = {
			sched: this.sched,
			data: () => this.data ?? {},
			redraw: () => this.render(),
			focusKey: (key) => this.focusKey(key),
			byId: (elementId) => this.shadow.getElementById(elementId),
			request: (kind, fields) => this.context.request(kind, fields),
			reload: () => this.load(),
			chatsFor: (folder) => this.chatsFor(folder),
			openSignins: () => this.context.navigate("library", { tab: "signins" }),
			pasteTemplate: () => void this.pasteTemplate(),
			ask: (question) => this.confirm(question),
		};
		this.offs = [
			context.on("scheduled", () => this.soon()),
			context.on("scheduled.note", (message) => this.heard(message)),
			context.on("scheduled.link", (message) => {
				if (typeof message?.url !== "string") return;
				const note = message.message ?? "Link copied.";
				if (message.copied) this.notice(note);
				else void this.copy(message.url, note);
			}),
		];
		this.timer = setInterval(() => {
			if (shown(this.shadow.host) && !this.run) void this.load();
		}, REFRESH_MS);
	}

	/** @param {any} arg */
	async start(arg) {
		this.apply(arg);
		this.render();
		await this.load();
	}

	stop() {
		clearInterval(this.timer);
		clearTimeout(this.noticeTimer);
		clearTimeout(this.reloadTimer);
		for (const off of this.offs) off();
		this.stopRun?.();
		this.stopRun = undefined;
		if (this.data?.draftFiles)
			void this.context.request("scheduled.clearFiles").catch(() => {});
		this.shadow.host.remove();
	}

	/** What to show: a task's page, its form, a new task or a cloud run.
	 * @param {any} arg */
	apply(arg) {
		if (!arg || typeof arg !== "object") return;
		if (typeof arg.cloudRun === "string" && arg.cloudRun) {
			this.openRun(
				arg.cloudRun,
				typeof arg.title === "string" ? arg.title : "",
			);
			return;
		}
		this.closeRun(false);
		if (typeof arg.taskId === "string") this.openTask(arg.taskId, false);
		if (arg.newTask) this.wanted = { kind: "new" };
		else if (typeof arg.edit === "string")
			this.wanted = { kind: "edit", id: arg.edit, more: arg.more === true };
		this.openWanted();
	}

	/** Opens the form asked for in the screen's argument, once the list is in. */
	openWanted() {
		const wanted = this.wanted;
		if (!wanted || !this.data) return;
		this.wanted = undefined;
		if (wanted.kind === "new") return openEditor(this.ui);
		const task = (this.data.tasks ?? []).find((item) => item.id === wanted.id);
		if (!task) return;
		openEditor(this.ui, task);
		// It is opened for what only the form sets: files, secrets, sign-ins.
		if (wanted.more) {
			this.sched.moreOpen = true;
			this.render();
		}
	}

	/** Another read of the list soon, for a burst of changes. */
	soon() {
		clearTimeout(this.reloadTimer);
		// Hidden, it reads again when it shows (show()).
		if (!shown(this.shadow.host)) return;
		this.reloadTimer = setTimeout(() => void this.load(), 150);
	}

	async load() {
		if (this.loading) return this.loading;
		this.loading = (async () => {
			try {
				const ask = historyAsk(
					this.history.id === this.detail ? this.history : undefined,
				);
				const [data] = await Promise.all([
					this.context.request(
						"scheduled.snapshot",
						ask ? { history: ask } : {},
					),
					this.cities.read(),
				]);
				this.data = data;
				this.error = "";
				this.projectChats.clear();
				// Actions the host has finished are now shown as done.
				for (const [taskId, entry] of this.pending)
					if (entry.done) this.pending.delete(taskId);
				// A template pasted from the clipboard opens a new task's form.
				if (data.template && data.template !== this.sched.lastTemplate) {
					this.sched.lastTemplate = data.template;
					openEditor(this.ui, undefined, data.template);
				}
				this.openWanted();
			} catch (error) {
				this.error = String(error?.message ?? error);
			} finally {
				this.loading = undefined;
			}
			this.render();
		})();
		return this.loading;
	}

	/** Opens a task's page, its history at the first runs again. */
	openTask(id, draw = true) {
		if (this.detail !== id || this.history.id !== id)
			this.history = { id: id ?? "", limit: FIRST_RUNS, status: "all" };
		this.detail = id;
		if (draw) this.render();
	}

	/** More of the open task's runs, or another filter of them. */
	async moreHistory(change) {
		this.history = { ...this.history, id: this.detail ?? "", ...change };
		this.loadingOlder = true;
		this.render();
		await this.load();
		this.loadingOlder = false;
		this.render();
	}

	/** The chats of a project, read once per list. @param {string} folder */

	chatsFor(folder) {
		const known = this.projectChats.get(folder);
		if (known) return known;
		this.projectChats.set(folder, []);
		void this.context
			.request("scheduled.chats", { folder })
			.then((chats) => {
				this.projectChats.set(folder, Array.isArray(chats) ? chats : []);
				if (this.sched.form) this.render();
			})
			.catch(() => {});
		return [];
	}

	// ------------------------------------------------------------ actions

	/** One of a task's buttons. Its label says what is going on until the list
	 * that follows shows it done. */
	async act(task, word, kind, fields = {}) {
		if (this.pending.has(task.id)) return;
		this.failures.delete(task.id);
		const entry = { word, done: false };
		this.pending.set(task.id, entry);
		this.render();
		try {
			const answer = await this.context.request(`scheduled.${kind}`, {
				id: task.id,
				...fields,
			});
			if (kind === "copyTemplate" && answer?.text) {
				const note = `"${task.name}" is copied as a template. Anyone can paste it into a new scheduled task.`;
				if (answer.copied) this.notice(note);
				else await this.copy(answer.text, note);
			}
			if (kind === "remove" && this.detail === task.id) this.detail = undefined;
			entry.done = true;
			setTimeout(() => {
				if (this.pending.get(task.id) === entry) {
					this.pending.delete(task.id);
					this.render();
				}
			}, 8_000);
		} catch (error) {
			this.pending.delete(task.id);
			this.failures.set(
				task.id,
				`${ACTION_WORDS[word]?.failed ?? "That did not work"}: ${error?.message ?? error}`,
			);
		}
		this.render();
		await this.load();
	}

	async remove(task) {
		const answer = await this.context.prompt({
			kind: "choice",
			title: `Delete "${task.name}"?`,
			prompt: "It stops running and its run history is removed.",
			buttons: ["Delete"],
			tone: "warning",
		});
		if (!answer || !("index" in answer) || answer.index !== 0) return;
		await this.act(task, "remove", "remove");
	}

	/** A question with one button; true when it was pressed. */
	async confirm({ title, prompt, button: label }) {
		const answer = await this.context.prompt({
			kind: "choice",
			title,
			prompt,
			buttons: [label],
			tone: "warning",
		});
		return Boolean(answer && "index" in answer && answer.index === 0);
	}

	/** Text onto the clipboard, then a note; when the clipboard is not there
	 * the text is shown to copy by hand. */
	async copy(text, note) {
		try {
			await navigator.clipboard.writeText(text);
			this.notice(note);
		} catch {
			await this.context.prompt({
				kind: "input",
				title: "Copy this",
				prompt:
					"HitchQuill could not reach the clipboard. Select the text below and copy it.",
				value: text,
				accept: "Done",
			});
		}
	}

	/** A template from the clipboard, as a new task's form. */
	async pasteTemplate() {
		try {
			// The host reads the clipboard; the form for it, or the reason,
			// comes with the list.
			// A browser tab reads its own clipboard and sends the text.
			const text = inBrowserTab()
				? await navigator.clipboard.readText().catch(() => undefined)
				: undefined;
			if (inBrowserTab() && text === undefined) {
				this.notice(
					"This browser did not let HitchQuill read the clipboard. Allow it, then try again.",
					"error",
				);
				return;
			}
			const answer = await this.context.request(
				"scheduled.pasteTemplate",
				text === undefined ? {} : { text },
			);
			if (!answer?.ok)
				this.sched.saveError =
					"The clipboard has no scheduled task template. Copy one from a task first.";
		} catch (error) {
			this.notice(String(error?.message ?? error), "error");
		}
		await this.load();
	}

	/** A run ended the way its task asked to be told. */
	heard(message) {
		if (!message || typeof message.message !== "string") return;
		// The bell has it already (account/index.js): here only the page's
		// own line, when it is showing.
		const box = this.shadow.getElementById("lib-notice");
		if (box && !this.run)
			this.notice(message.message, message.warn ? "error" : "ok");
		void this.load();
	}

	notice(text, tone = "ok") {
		const box = this.shadow.getElementById("lib-notice");
		if (!box || this.run) return this.context.toast(text);
		box.textContent = text;
		box.dataset.tone = tone;
		box.classList.add("is-visible");
		clearTimeout(this.noticeTimer);
		this.noticeTimer = setTimeout(
			() => box.classList.remove("is-visible"),
			tone === "error" ? 9000 : 3500,
		);
	}

	openChat(sessionId, task) {
		if (!sessionId) return;
		const folder =
			task?.place === "computer" && task.folder ? task.folder : undefined;
		this.context.navigate("workspace", {
			sessionId,
			...(folder ? { folder } : {}),
		});
	}

	openLink(url) {
		if (typeof url !== "string" || !url.startsWith("https://")) return;
		void this.context
			.request("scheduled.openLink", { url })
			.catch((error) => this.notice(String(error?.message ?? error), "error"));
	}

	openFiles(runId) {
		void this.context
			.request("scheduled.openFiles", { runId })
			.catch((error) => this.notice(String(error?.message ?? error), "error"));
	}

	openRun(runId, title) {
		this.stopRun?.();
		this.stopRun = undefined;
		this.run = { id: runId, title, from: this.run?.from ?? this.detail };
		this.render();
	}

	closeRun(draw = true) {
		if (!this.run) return;
		this.stopRun?.();
		this.stopRun = undefined;
		this.detail = this.run.from ?? this.detail;
		this.run = undefined;
		if (draw) {
			this.render();
			void this.load();
		}
	}

	// ------------------------------------------------------------ drawing

	focusKey(key) {
		requestAnimationFrame(() => {
			const target = [...this.shadow.querySelectorAll("[data-key]")].find(
				(element) => /** @type {HTMLElement} */ (element).dataset.key === key,
			);
			/** @type {HTMLElement | undefined} */ (target)?.focus();
		});
	}

	render() {
		const shadow = this.shadow;
		const host = /** @type {HTMLElement} */ (shadow.host);
		if (this.run) {
			if (this.stopRun) return;
			const box = h("div", { class: "sc-scroll is-run" });
			shadow.replaceChildren(box);
			host.removeAttribute("data-detail");
			this.stopRun = mountCloudRun(box, {
				id: this.run.id,
				title: this.run.title,
				request: (kind, fields) => this.context.request(kind, fields),
				back: () => this.closeRun(),
				copy: (text, note) => void this.copy(text, note),
				toast: (text) => this.context.toast(text),
			});
			return;
		}
		const active = /** @type {any} */ (shadow.activeElement);
		const focusedKey = active?.dataset?.key;
		// A text box keeps its caret when the screen is redrawn under it.
		const caret =
			focusedKey && typeof active?.selectionStart === "number"
				? [active.selectionStart, active.selectionEnd]
				: undefined;
		const scrolledPage = shadow.querySelector(".sc-scroll")?.scrollTop ?? 0;
		const scrolledDialog =
			shadow.querySelector(".lib-sched-dialog")?.scrollTop ?? 0;
		const notice = shadow.getElementById("lib-notice");

		this.pageDetail = false;
		const content = this.panel(scrolledDialog);
		const panel = h(
			"div",
			{
				id: "lib-panel",
				class: "lib-panel",
				"data-tab": "scheduled",
				tabindex: "-1",
				"aria-busy": this.loading && !this.data ? "true" : "false",
			},
			content,
		);
		const page = h(
			"div",
			{ class: "sc-scroll" },
			h(
				"div",
				{ class: "library" },
				h(
					"div",
					{ class: "lib-main" },
					h(
						"header",
						{ class: "lib-head" },
						h(
							"div",
							{ class: "lib-page-head" },
							h(
								"div",
								{ class: "lib-page-heading" },
								h("div", { class: "lib-eyebrow", text: "WORKSPACE" }),
								h("h1", { class: "lib-page-title" }, "Scheduled"),
								h(
									"p",
									{ class: "lib-page-about" },
									"Recurring work that runs on its own. Missed runs catch up once.",
								),
							),
							h(
								"div",
								{ class: "lib-toolbar-actions" },
								button("New scheduled task", () => openEditor(this.ui), {
									kind: "t-primary",
									iconName: "plus",
									key: "sched-new",
								}),
							),
						),
						h("div", { class: "lib-toolbar" }),
					),
					notice ??
						h("div", {
							id: "lib-notice",
							class: "lib-notice",
							role: "status",
							"aria-live": "polite",
						}),
					panel,
				),
			),
		);
		shadow.replaceChildren(page);
		// One task open: it has its own heading, as in the mocks.
		host.toggleAttribute("data-detail", this.pageDetail);
		if (scrolledPage) page.scrollTop = scrolledPage;
		if (focusedKey) {
			const target = /** @type {any} */ (
				[...shadow.querySelectorAll("[data-key]")].find(
					(element) =>
						/** @type {HTMLElement} */ (element).dataset.key === focusedKey,
				)
			);
			target?.focus({ preventScroll: true });
			if (caret && typeof target?.setSelectionRange === "function")
				try {
					target.setSelectionRange(...caret);
				} catch {
					// Not every input type has a caret.
				}
		}
	}

	/** The panel under the heading: the list, a task's page or the form. */
	panel(scrolledDialog) {
		const data = this.data;
		if (!data) {
			if (this.error) return [errorBox(this.error, () => void this.load())];
			return [h("p", { class: "lib-loading", text: "Loading…" })];
		}
		const now = new Date();
		const tasks = data.tasks ?? [];
		const content = [];
		if (this.error) content.push(errorBox(this.error, () => void this.load()));
		if (data.error && !this.sched.form) content.push(errorBox(data.error));
		if (this.sched.form) content.push(editorDialog(this.ui, scrolledDialog));
		if (!tasks.length && !this.sched.form)
			content.push(
				h(
					"div",
					{ class: "lib-empty" },
					h("p", {
						text: "A scheduled task is a saved request that HitchQuill starts for you as a new chat, again and again, on a schedule.",
					}),
					h("p", {
						text: "For example: every Monday at 9am, summarise what changed in the project last week.",
					}),
					h(
						"div",
						{ class: "lib-empty-actions" },
						button("New scheduled task", () => openEditor(this.ui), {
							kind: "t-primary",
							iconName: "plus",
							key: "sched-empty-new",
						}),
					),
				),
			);
		if (tasks.length) {
			const open = tasks.find((task) => task.id === this.detail);
			if (open) content.push(...this.taskPage(open, now));
			else content.push(...this.groups(tasks, now));
		}
		return content;
	}

	/** Tasks by city (project), as the world map and the chat list name them,
	 * Personal first; one row each with when it runs and its state. */
	groups(tasks, now) {
		const groups = groupByCity(tasks, this.cities.current, {
			sessions: (task) => [
				task.chatId,
				task.last?.sessionId,
				task.runs?.[0]?.sessionId,
			],
			folder: (task) => (task.place === "computer" ? task.folder : undefined),
			fallback: (task) => task.folderName || task.folder || "No project",
		});
		return groups.map(({ name, items: list }) =>
			h(
				"section",
				{ class: "lib-sched-group", "aria-label": name },
				h(
					"h2",
					{ class: "lib-sched-group-title" },
					icon("folder", { size: "sm" }),
					h("span", { text: name }),
					h("span", {
						class: "lib-sched-group-count",
						text: String(list.length),
					}),
				),
				h(
					"div",
					{ class: "lib-list" },
					list.map((task) => {
						const [label, tone] = taskChip(task);
						return row({
							key: `sched-row:${task.id}`,
							lead: icon("clock", { size: "sm" }),
							title: task.name,
							titleAction: () => {
								this.openTask(task.id);
								this.shadow.querySelector(".sc-scroll")?.scrollTo(0, 0);
								this.focusKey("sched-back");
							},
							sub: `${task.when} · ${nextText(task, now)}`,
							meta: [chip(label, tone)],
						});
					}),
				),
			),
		);
	}

	/** One task's page: what it does, its buttons, why it needs the person,
	 * its latest result, its settings as facts and every run. */
	taskPage(task, now) {
		this.pageDetail = true;
		const last = task.last ?? task.runs?.[0];
		const running = last?.status === "running";
		const pending = this.pending.get(task.id);
		const busy = (word) =>
			pending?.word === word ? ACTION_WORDS[word]?.busy : undefined;
		const toggleWord = task.enabled ? "pause" : "resume";
		const atComputer = policyFor() === "computer";
		const permission =
			PERMISSION_WORDS[task.permissions] ?? PERMISSION_WORDS["read-only"];
		const where = chatLine(task);
		const [stateWord, stateTone] = taskChip(task);
		const fact = (term, ...value) => [
			h("dt", { text: term }),
			h("dd", {}, value),
		];
		const runs = task.runs ?? [];
		const filter = this.history.id === task.id ? this.history.status : "all";
		const spanCost = costText(costFor(task, this.costSpan));
		const anyCost = COST_SPANS.some(
			(span) => costFor(task, span.id) !== undefined,
		);

		// Why it is not running, when that needs the person.
		const notes = [
			!task.enabled && task.pausedReason
				? h("p", { class: "lib-row-sub is-fail", text: task.pausedReason })
				: null,
			task.notice
				? h("p", { class: "lib-row-sub is-fail", text: task.notice })
				: null,
			task.retryAt
				? h("p", {
						class: "lib-row-sub",
						text: `It could not start, so it tries again ${friendlyTime(task.retryAt, now, { lower: true })}.`,
					})
				: null,
			where?.warn
				? h("p", { class: "lib-row-sub is-fail", text: where.text })
				: null,
			this.failures.has(task.id)
				? h("p", {
						class: "lib-row-sub is-fail",
						role: "alert",
						text: this.failures.get(task.id),
					})
				: null,
		].filter(Boolean);

		return [
			button(
				"All scheduled tasks",
				() => {
					this.detail = undefined;
					this.render();
					this.focusKey(`sched-row:${task.id}:title`);
				},
				{
					kind: "t-ghost lib-back",
					iconName: "chevron-left",
					key: "sched-back",
				},
			),
			h("div", {
				class: "lib-eyebrow sc-detail-eyebrow",
				text: "SCHEDULED TASK",
			}),
			h(
				"div",
				{ class: "lib-page-head lib-detail-head sc-detail-head" },
				h(
					"div",
					{ class: "lib-page-heading" },
					h("h1", { class: "lib-page-title" }, task.name),
				),
				h(
					"div",
					{
						class: "lib-toolbar-actions",
						"aria-busy": pending ? "true" : undefined,
					},
					running
						? button(
								busy("stop") ?? "Stop",
								() => void this.act(task, "stop", "stop"),
								{
									kind: "t-primary",
									iconName: "stop",
									key: `sched-stop:${task.id}`,
									disabled: Boolean(pending),
									title: "Stop the run that is going",
								},
							)
						: button(
								busy("runNow") ?? "Run now",
								() => void this.act(task, "runNow", "runNow"),
								{
									kind: "t-primary",
									iconName: "play",
									key: `sched-run:${task.id}`,
									disabled: Boolean(pending),
									title:
										task.place === "cloud"
											? "Start a run in the cloud now"
											: "Start a new chat for this task now",
								},
							),
					button(
						busy(toggleWord) ?? (task.enabled ? "Pause" : "Resume"),
						() =>
							void this.act(task, toggleWord, "setEnabled", {
								enabled: !task.enabled,
							}),
						{
							key: `sched-toggle:${task.id}`,
							// Pausing or resuming outlives this tab: on a computer
							// it is set there (remote.ts).
							disabled: Boolean(pending) || atComputer,
							title: atComputer
								? AT_COMPUTER
								: task.enabled
									? "Stop running it on its schedule until you resume it"
									: "Run it on its schedule again, from now",
						},
					),
					button("Edit", () => openEditor(this.ui, task), {
						key: `sched-edit:${task.id}`,
						disabled: Boolean(pending),
					}),
					button(
						busy("copyTemplate") ?? "Duplicate",
						() => void this.act(task, "copyTemplate", "copyTemplate"),
						{
							key: `sched-template:${task.id}`,
							disabled: Boolean(pending),
							title: "Copy it as a template, to paste as a new task",
						},
					),
					task.webhook
						? button(
								busy("newWebhook") ?? "New link",
								() => void this.act(task, "newWebhook", "newWebhook"),
								{
									key: `sched-link:${task.id}`,
									disabled: Boolean(pending) || atComputer,
									title: atComputer
										? AT_COMPUTER
										: "New link (the old one stops working)",
								},
							)
						: null,
					button(busy("remove") ?? "Remove", () => void this.remove(task), {
						key: `sched-delete:${task.id}`,
						disabled: Boolean(pending),
					}),
				),
			),
			notes.length ? h("div", { class: "sc-notes" }, notes) : null,
			this.latest(task, now),
			this.instructions(task),
			h(
				"div",
				{ class: "lib-panel-box lib-pad" },
				h(
					"dl",
					{ class: "lib-facts" },
					fact("Schedule", task.when),
					fact("Status", chip(stateWord, stateTone)),
					fact(
						"Next run",
						task.enabled ? nextText(task, now).replace(/^Next: /, "") : "—",
					),
					fact("Project", task.folderName || task.folder || "No project"),
					fact(
						"Runs in",
						`${PLACE_WORDS[task.place] ?? PLACE_WORDS.computer} · ${where.text.replace(/^(Runs in|Results go to): /, "")}`,
					),
					fact(
						"Model",
						task.model ? modelDisplayName(task.model) : "HitchQuill's choice",
					),
					fact("What it may do", permission.title),
					anyCost
						? fact(
								"Cost",
								h(
									"span",
									{ class: "sc-cost" },
									h("span", { text: spanCost || "Not known" }),
									h(
										"select",
										{
											class: "lib-input sc-select",
											"aria-label": "Cost over",
											"data-key": `sched-cost:${task.id}`,
											onchange: (event) => {
												this.costSpan = event.target.value;
												this.render();
											},
										},
										COST_SPANS.map((span) =>
											h("option", {
												value: span.id,
												text: span.label,
												selected: span.id === this.costSpan,
											}),
										),
									),
								),
							)
						: null,
					fact(
						"Sign-ins",
						task.place === "cloud"
							? "The sign-ins this task was given."
							: "This computer's provider connections. ",
						button("Manage sign-ins", () => this.ui.openSignins(), {
							kind: "t-ghost",
							key: `sched-signins:${task.id}`,
						}),
					),
				),
			),
			h(
				"div",
				{ class: "sc-history-head" },
				h("h2", { class: "lib-detail-subhead", text: "Run history" }),
				h(
					"select",
					{
						class: "lib-input sc-select",
						"aria-label": "Show runs",
						"data-key": `sched-filter:${task.id}`,
						onchange: (event) =>
							void this.moreHistory({
								status: event.target.value,
								limit: FIRST_RUNS,
							}),
					},
					RUN_FILTERS.map((option) =>
						h("option", {
							value: option.id,
							text: option.label,
							selected: option.id === filter,
						}),
					),
				),
			),
			h(
				"div",
				{ class: "lib-panel-box" },
				runs.length
					? groupByDay(runs, now).map(([day, list]) =>
							h(
								"section",
								{ class: "sc-day" },
								h("h3", { class: "sc-day-title", text: day }),
								h(
									"div",
									{ class: "lib-list" },
									list.map((run) => {
										const line = runLine(run, now);
										const [word, tone] = RUN_CHIP[line.tone] ?? [
											line.status,
											"",
										];
										const rowKey = `sched-history:${task.id}:${run.id ?? run.startedAt}`;
										// A run that never started has no chat or log: it opens
										// in place, with its whole reason and what fixes it.
										const inPlace =
											!line.sessionId && !run.cloudTaskId && run.reason;
										const opened = inPlace && this.runOpen.has(rowKey);
										// A cloud run opens its log; the chat its result went
										// to has a button of its own.
										const open = run.cloudTaskId
											? () => this.openRun(run.cloudTaskId, task.name)
											: line.sessionId
												? () => this.openChat(line.sessionId, task)
												: inPlace
													? () => {
															if (opened) this.runOpen.delete(rowKey);
															else this.runOpen.add(rowKey);
															this.render();
															this.focusKey(`${rowKey}:title`);
														}
													: undefined;
										return row({
											key: rowKey,
											lead: icon("clock", { size: "sm" }),
											title: line.when || "A run",
											titleAction: open,
											titleHint: inPlace
												? opened
													? "Show less"
													: "Show why it did not run"
												: undefined,
											// Each row keeps its cost (runLine puts it in its kind).
											sub: opened
												? line.kind || undefined
												: [line.status, line.kind].filter(Boolean).join(" · "),
											extra: opened
												? h(
														"div",
														{ class: "sc-run-why" },
														h("p", {
															class: "sc-run-reason",
															text: run.reason,
														}),
														needsSignIn(run.reason)
															? button(
																	"Open Sign-ins",
																	() => this.ui.openSignins(),
																	{
																		kind: "t-ghost",
																		iconName: "lock",
																		key: `${rowKey}:signins`,
																	},
																)
															: null,
													)
												: undefined,
											// Every run whose result went to a chat offers it, in
											// every place: the chat syncs by the same id.
											actions: line.sessionId
												? [
														button(
															"Open chat",
															() => this.openChat(line.sessionId, task),
															{
																kind: "t-ghost",
																iconName: "chat",
																key: `${rowKey}:chat`,
																title:
																	"The chat this run's result was brought into",
															},
														),
													]
												: undefined,
											meta: [
												chip(word, tone),
												open
													? icon(
															inPlace && opened
																? "chevron-down"
																: "chevron-right",
															{
																size: "sm",
															},
														)
													: null,
											],
										});
									}),
								),
							),
						)
					: h(
							"div",
							{ class: "lib-empty" },
							h("p", {
								text:
									filter === "all"
										? "No runs yet. Run now starts its first one."
										: "No runs of that kind.",
							}),
						),
			),
			hasOlder(task)
				? h(
						"div",
						{ class: "sc-older" },
						button(
							this.loadingOlder ? "Loading…" : "Show older runs",
							() =>
								void this.moreHistory({
									status: filter,
									limit: runs.length + MORE_RUNS,
								}),
							{
								kind: "t-ghost",
								key: `sched-older:${task.id}`,
								disabled: this.loadingOlder,
								title: `${task.runsTotal - runs.length} older`,
							},
						),
					)
				: null,
		];
	}

	/** What the task asks, in a card of its own: its paragraphs and line
	 * breaks kept, about six lines until it is opened. */
	instructions(task) {
		if (!task.prompt) return null;
		const open = this.promptOpen.has(task.id);
		const long = task.prompt.split("\n").length > 6 || task.prompt.length > 480;
		return h(
			"section",
			{ class: "lib-panel-box sc-instructions" },
			h("h2", { class: "sc-card-title", text: "Instructions" }),
			h("div", {
				class: `sc-prompt${long && !open ? " is-cut" : ""}`,
				text: task.prompt,
			}),
			long
				? button(
						open ? "Show less" : "Show all",
						() => {
							if (open) this.promptOpen.delete(task.id);
							else this.promptOpen.add(task.id);
							this.render();
						},
						{
							kind: "t-ghost",
							key: `sched-prompt-more:${task.id}`,
							attrs: { "aria-expanded": open ? "true" : "false" },
						},
					)
				: null,
		);
	}

	/** The latest run: its answer and what it left (a chat, a log, a merge
	 * request, files, pages), as HitchQuill Code's task card shows it. */
	latest(task, now) {
		const last = task.last ?? task.runs?.[0];
		if (!last) return null;
		const running = last.status === "running";
		const failed = last.status === "failed";
		const result = resultView(task);
		const strip = runStrip(task);
		const expanded = this.expanded.has(task.id);
		const outputs = [
			// A sign-in that must be done again: straight to where it is done.
			failed && needsSignIn(last.reason)
				? button("Open Sign-ins", () => this.ui.openSignins(), {
						kind: "t-primary",
						iconName: "lock",
						key: `sched-fix-signin:${task.id}`,
					})
				: null,
			result?.sessionId
				? button("Open chat", () => this.openChat(result.sessionId, task), {
						kind: "t-ghost",
						iconName: "chat",
						key: `sched-chat:${task.id}`,
					})
				: null,
			// A cloud run's progress and its full log.
			last.cloudTaskId
				? button(
						running ? "Watch" : "Full log",
						() => this.openRun(last.cloudTaskId, task.name),
						{
							kind: "t-ghost",
							iconName: "terminal",
							key: `sched-detail:${task.id}`,
							title: "What the agent did, step by step, and its full log",
						},
					)
				: null,
			last.mergeRequestUrl
				? button("Merge request", () => this.openLink(last.mergeRequestUrl), {
						kind: "t-ghost",
						iconName: "merge-request",
						key: `sched-mr:${task.id}`,
					})
				: null,
			// Files the run saved on the HitchQuill server.
			last.cloudTaskId && last.outputFiles
				? button(
						last.outputFiles === 1
							? "Its file"
							: `Its ${last.outputFiles} files`,
						() => this.openFiles(last.cloudTaskId),
						{
							kind: "t-ghost",
							iconName: "export",
							key: `sched-files:${task.id}`,
							// They are downloaded to the computer and opened there.
							...(inBrowserTab()
								? { disabled: true, title: DESKTOP_ONLY }
								: { title: "Download them to this computer and open them" }),
						},
					)
				: null,
			// Pages the run published (private to you).
			...(last.artifactUrls ?? []).map((url, index, all) =>
				button(
					all.length === 1 ? "Its page" : `Page ${index + 1}`,
					() => this.openLink(url),
					{
						kind: "t-ghost",
						iconName: "external",
						key: `sched-page:${task.id}:${index}`,
						title: url,
					},
				),
			),
			// Three lines show; a longer answer opens in place.
			result?.text &&
			(result.cut ||
				result.text.split("\n").length > 3 ||
				result.text.length > 240)
				? button(
						expanded ? "Show less" : "Show all",
						() => {
							if (expanded) this.expanded.delete(task.id);
							else this.expanded.add(task.id);
							this.render();
						},
						{ kind: "t-ghost", key: `sched-more:${task.id}` },
					)
				: null,
		].filter(Boolean);
		const lastText = lastRunText(last, now);
		return h(
			"div",
			{
				class: `lib-panel-box sc-latest lib-sched-latest${failed ? " is-fail" : ""}${running ? " is-running" : ""}`,
			},
			h(
				"div",
				{ class: "lib-sched-latest-head" },
				running
					? h(
							"span",
							{ class: "t-pill", "data-state": "running" },
							dot("running", undefined),
							"Running now",
						)
					: h("span", { text: lastText }),
				h("span", { class: "lib-sched-grow" }),
				strip.length > 1
					? h(
							"span",
							{
								class: "lib-sched-strip",
								role: "img",
								"aria-label": `Last ${strip.length} runs: ${strip.filter((run) => run.status === "failed").length} failed`,
								title: "Recent runs, oldest first",
							},
							strip.map((run) => h("i", { "data-state": run.tone || "none" })),
						)
					: null,
			),
			result?.text
				? h("div", {
						class: `lib-sched-answer${expanded ? " is-open" : ""}`,
						text: result.text,
						tabindex: expanded ? "0" : undefined,
					})
				: result?.message && !failed
					? h("p", { class: "lib-row-sub", text: result.message })
					: null,
			expanded && result?.cut
				? h("p", { class: "lib-field-hint", text: CUT_NOTE })
				: null,
			task.cloudNote && task.cloudNote !== lastText
				? h("p", { class: "lib-row-sub", text: task.cloudNote })
				: null,
			outputs.length
				? h("div", { class: "lib-sched-buttons" }, ...outputs)
				: null,
		);
	}
}

/** A run that failed because a sign-in must be done again (the server's
 * words for an expired or revoked sign-in a task was given).
 * @param {string | undefined | null} reason */
export function needsSignIn(reason) {
	return /needs to be done again in HitchQuill|sign-?in .*(expired|revoked)/i.test(
		reason ?? "",
	);
}

/** @type {ScheduledScreen | undefined} */
let current;

export default {
	/** Kept mounted while another screen shows (main.js): the tasks are there
	 * at once on the way back and are read again behind them. */
	keep: true,
	/** @param {HTMLElement} root @param {ScreenContext} context @param {any} arg */
	mount(root, context, arg) {
		const screen = new ScheduledScreen(root, context);
		current = screen;
		void screen.start(arg);
		return () => {
			screen.stop();
			if (current === screen) current = undefined;
		};
	},
	/** @param {any} arg */
	update(arg) {
		if (!current) return;
		current.apply(arg);
		current.render();
	},
	hide() {
		if (current) clearTimeout(current.reloadTimer);
	},
	/** @param {any} arg */
	show(arg) {
		if (!current) return;
		current.apply(arg);
		current.render();
		void current.load();
	},
};
