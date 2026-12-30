// Library → Slack: this app's own section, drawn beside the shared Library
// page (media/library.js) with its classes. The shared page draws its
// section list and panel again on every change, so the Slack tab is put back
// after Notifications each time, and while Slack shows, the shared panel is
// hidden and this one takes its place. Every change saves at once
// (library.slack.setPrefs, the whole settings) and draws the answer.

import { groupModels, modelDisplayName } from "@media/chat-ui.mjs";
import { icon } from "@media/icons.mjs";
import { policyFor, reasonFor } from "../../here.js";
import { slackModels } from "./slack-models.js";
import { whereNote } from "./slack-where.js";

/** @typedef {import("../../context.js").ScreenContext} ScreenContext */

const NOTIFY = [
	["done", "A chat finished"],
	["error", "A chat stopped with an error"],
	["approval", "A chat needs your approval"],
	["input", "A chat has a question"],
	["plan", "A chat proposed a plan"],
	["scheduled", "A scheduled run failed"],
];

const EFFORT_NAMES = {
	"": "Default",
	none: "None",
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "Extra high",
	max: "Max",
};

const WHERE = [
	["computer", "This computer"],
	["cloud", "Cloud workspace"],
	["computer-then-cloud", "This computer, or the cloud when it's off"],
];

/** An element with attributes, handlers (on…) and children. */
function h(tag, attrs = {}, ...children) {
	const element = document.createElement(tag);
	for (const [name, value] of Object.entries(attrs)) {
		if (value === undefined || value === null || value === false) continue;
		if (name.startsWith("on") && typeof value === "function")
			element.addEventListener(name.slice(2), value);
		else if (name === "text") element.textContent = String(value);
		else if (name === "value") element.value = String(value);
		else element.setAttribute(name, value === true ? "" : String(value));
	}
	for (const child of children.flat())
		if (child !== undefined && child !== null && child !== false)
			element.append(child);
	return element;
}

/** The machine's own time zone, for quiet hours. */
function localZone() {
	try {
		return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
	} catch {
		return "UTC";
	}
}

function zones(current) {
	let all = [];
	try {
		all = Intl.supportedValuesOf("timeZone");
	} catch {
		all = [];
	}
	const list = all.includes("UTC") ? all : ["UTC", ...all];
	return current && !list.includes(current) ? [current, ...list] : list;
}

export class SlackSection {
	/** Showing instead of the shared panel. */
	active = false;
	/** @type {any} what library.slack.state answered last */
	state = undefined;
	/** @type {string | undefined} a request that failed, shown inline */
	error = undefined;
	/** The code being typed, kept across redraws. */
	code = "";
	/** A request is running: buttons wait. */
	busy = false;
	/** @type {HTMLElement | undefined} the shared page's element */
	app = undefined;
	/** Raised on every load, so an older answer is dropped. */
	asked = 0;
	/** Saves wait for the one before. */
	saving = Promise.resolve();
	/** @type {Array<{ id: string, label?: string }> | undefined} this computer's models */
	models = undefined;
	/** @type {Map<string, string[] | null>} the effort levels each model takes */
	efforts = new Map();

	/** @param {{ request: (kind: string, fields?: Record<string, unknown>) => Promise<any>, context?: ScreenContext }} bridge */
	constructor(bridge) {
		this.bridge = bridge;
		this.pane = h("div", { class: "lib-main hq-slack-main", hidden: true });
		this.tab = h(
			"button",
			{
				type: "button",
				role: "tab",
				id: "tab-slack",
				class: "lib-tab",
				"aria-selected": "false",
				"aria-controls": "hq-slack-panel",
				tabindex: "-1",
				onclick: () => this.bridge.showTab?.("slack"),
			},
			icon("chat", { size: "sm" }),
			h("span", { class: "lib-tab-label", text: "Slack" }),
		);
	}

	/** Puts the tab and the panel into the shared page, now and after each
	 * of its redraws. @param {HTMLElement} app */
	install(app) {
		this.app = app;
		new MutationObserver(() => this.place()).observe(app, { childList: true });
		// A click on one of the shared page's tabs leaves Slack, even the one
		// it still thinks is showing (it then says nothing to the bridge).
		app.addEventListener(
			"click",
			(event) => {
				const target = /** @type {HTMLElement | null} */ (event.target);
				const tab = target?.closest?.('.lib-tab[role="tab"]');
				if (!tab || tab === this.tab || !this.active) return;
				this.bridge.showTab?.(tab.id.replace(/^tab-/, ""));
			},
			true,
		);
		this.place();
	}

	/** The tab after Notifications, and which panel shows. */
	place() {
		const app = this.app;
		const list = app?.querySelector(".lib-tabs");
		if (!app || !list) return;
		if (this.tab.parentElement !== list) {
			const after = list.querySelector("#tab-notifications");
			if (after) after.after(this.tab);
			else list.append(this.tab);
		}
		if (this.pane.parentElement !== app) app.append(this.pane);
		const shared = app.querySelector(":scope > .lib-main:not(.hq-slack-main)");
		if (shared) shared.hidden = this.active;
		this.pane.hidden = !this.active;
		if (this.active)
			for (const tab of list.querySelectorAll('[role="tab"]')) {
				const mine = tab === this.tab;
				tab.setAttribute("aria-selected", mine ? "true" : "false");
				tab.setAttribute("tabindex", mine ? "0" : "-1");
			}
	}

	show() {
		this.active = true;
		this.place();
		this.draw();
		void this.load();
	}

	/** Back to a shared section. @param {string} tab */
	hide(tab) {
		if (!this.active) return;
		this.active = false;
		this.tab.setAttribute("aria-selected", "false");
		this.tab.setAttribute("tabindex", "-1");
		const shared = this.app?.querySelector(`#tab-${CSS.escape(tab)}`);
		shared?.setAttribute("aria-selected", "true");
		shared?.setAttribute("tabindex", "0");
		this.place();
	}

	async load() {
		const asked = ++this.asked;
		try {
			const [state, models] = await Promise.all([
				this.bridge.request("library.slack.state"),
				this.models
					? Promise.resolve(this.models)
					: this.bridge.request("chat.models").catch(() => []),
			]);
			if (asked !== this.asked) return;
			this.state = state;
			this.models = Array.isArray(models) ? models : [];
			this.error = undefined;
		} catch (error) {
			if (asked !== this.asked) return;
			this.error = String(error?.message ?? error);
		}
		this.draw();
	}

	/** One request that answers with the new state. @param {string} kind @param {Record<string, unknown>} [fields] */
	async send(kind, fields = {}) {
		this.busy = true;
		this.asked++;
		this.draw();
		try {
			const answer = await this.bridge.request(kind, fields);
			this.error = undefined;
			return answer;
		} catch (error) {
			this.error = String(error?.message ?? error);
			return undefined;
		} finally {
			this.busy = false;
		}
	}

	async link() {
		const answer = await this.send("library.slack.link");
		if (answer?.pending && this.state)
			this.state = { ...this.state, pending: answer.pending };
		this.code = "";
		this.draw();
	}

	async confirm() {
		const code = this.code.replace(/\s+/g, "");
		if (!/^\d{6}$/.test(code)) {
			this.error = "Type the 6-digit code from Slack.";
			return this.draw();
		}
		const answer = await this.send("library.slack.confirm", { code });
		if (answer) {
			this.state = answer;
			this.code = "";
		}
		this.draw();
	}

	async unlink() {
		const context = this.bridge.context;
		const answer = await context?.prompt({
			kind: "choice",
			title: "Disconnect Slack?",
			prompt:
				"HitchQuill stops messaging you in Slack. You can connect again later.",
			buttons: ["Disconnect", "Cancel"],
		});
		if (!answer || !("index" in answer) || answer.index !== 0) return;
		const next = await this.send("library.slack.unlink");
		if (next) this.state = next;
		this.draw();
	}

	/** The effort levels a model takes, asked once and drawn when known.
	 * @param {string} model @returns {string[] | null | undefined} */
	effortsOf(model) {
		if (!model || model === "auto") return null;
		if (this.efforts.has(model)) return this.efforts.get(model);
		this.efforts.set(model, null);
		void this.bridge
			.request("chat.modelEfforts", { model })
			.then((answer) => {
				const levels = Array.isArray(answer?.efforts) ? answer.efforts : null;
				this.efforts.set(model, levels);
				if (levels?.length) this.draw();
			})
			.catch(() => undefined);
		return undefined;
	}

	/** The model and effort chats from Slack run on, named and grouped as
	 * the chat's model menu shows them (one row a model, whatever endpoints
	 * it has). @param {any} prefs */
	modelRows(prefs) {
		const chosen = typeof prefs.model === "string" ? prefs.model : "";
		const { top, groups } = groupModels(slackModels(this.models), chosen);
		const all = [...top, ...groups.flatMap((group) => group.items)];
		const picked = all.find(
			(model) => model.id === chosen || (model.aliases ?? []).includes(chosen),
		);
		const name = (/** @type {any} */ model) => {
			if (model.id === "auto") return "Auto";
			const nice = modelDisplayName(model.id);
			return nice && nice !== model.id ? nice : model.label || model.id;
		};
		const option = (/** @type {any} */ model) =>
			h("option", {
				value: model.id,
				text: name(model),
				selected: model === picked,
			});
		const levels = picked ? this.effortsOf(picked.id) : null;
		const effort = typeof prefs.effort === "string" ? prefs.effort : "";
		const choose = (/** @type {string} */ level) =>
			h("button", {
				type: "button",
				role: "radio",
				class: "lib-seg-btn",
				"aria-checked": level === effort ? "true" : "false",
				disabled: Boolean(this.refused()),
				text: EFFORT_NAMES[level] ?? level,
				onclick: () => void this.save((p) => (p.effort = level)),
			});
		return [
			this.row(
				"Model for Slack chats",
				"What chats you start or message from Slack run on.",
				h(
					"select",
					{
						class: "lib-input lib-auto-select",
						"aria-label": "Model for Slack chats",
						"data-key": "slack-model",
						disabled: Boolean(this.refused()),
						onchange: (event) => {
							const value = event.target.value;
							void this.save((p) => {
								p.model = value;
								p.effort = "";
							});
						},
					},
					h("option", {
						value: "",
						text: "Same as new chats",
						selected: !chosen,
					}),
					chosen && !picked
						? h("option", {
								value: chosen,
								// Chosen from an older, longer list, or on another computer.
								text: (this.models ?? []).some((model) => model.id === chosen)
									? modelDisplayName(chosen) || chosen
									: `${modelDisplayName(chosen) || chosen} (not on this computer)`,
								selected: true,
							})
						: null,
					top.map(option),
					groups.map((group) =>
						h("optgroup", { label: group.group }, group.items.map(option)),
					),
				),
			),
			levels?.length
				? this.row(
						"Effort",
						"How hard the model thinks.",
						h(
							"div",
							{
								class: "lib-seg",
								role: "radiogroup",
								"aria-label": "Effort for Slack chats",
								"data-key": "slack-effort",
							},
							choose(""),
							levels.map(choose),
						),
					)
				: null,
		];
	}

	/** Saves the whole settings with one change in it, one save at a time.
	 * @param {(prefs: any) => void} change */
	save(change) {
		if (!this.state?.prefs) return;
		// Shown at once; the server's answer is drawn when it comes.
		const shown = structuredClone(this.state.prefs);
		change(shown);
		this.state = { ...this.state, prefs: shown };
		this.draw();
		this.saving = this.saving.then(async () => {
			if (!this.state?.prefs) return;
			const prefs = structuredClone(this.state.prefs);
			change(prefs);
			const next = await this.send("library.slack.setPrefs", { prefs });
			if (next) {
				this.state = next;
				this.draw();
			} else {
				// Refused: show what the server holds, with the error.
				const error = this.error;
				await this.load();
				this.error = error;
				this.draw();
			}
		});
	}

	draw() {
		if (!this.active) return;
		const focused = /** @type {HTMLElement | null} */ (document.activeElement);
		const key = this.pane.contains(focused) ? focused?.dataset.key : undefined;
		this.pane.replaceChildren(
			h(
				"header",
				{ class: "lib-head" },
				h(
					"div",
					{ class: "lib-page-head" },
					h(
						"div",
						{ class: "lib-page-heading" },
						h("div", { class: "lib-eyebrow", text: "LIBRARY" }),
						h("h1", { class: "lib-page-title", text: "Slack" }),
						h("p", {
							class: "lib-page-about",
							text: "Get HitchQuill messages and use it from Slack.",
						}),
					),
				),
			),
			h(
				"div",
				{
					id: "hq-slack-panel",
					class: "lib-panel",
					role: "tabpanel",
					"aria-labelledby": "tab-slack",
					"aria-busy": this.busy ? "true" : "false",
					"data-tab": "slack",
				},
				this.body(),
			),
		);
		if (key)
			[...this.pane.querySelectorAll("[data-key]")]
				.find((element) => element.dataset.key === key)
				?.focus();
	}

	body() {
		const state = this.state;
		const failure = this.error
			? h(
					"div",
					{ class: "lib-error", role: "alert" },
					h("span", { text: this.error }),
				)
			: null;
		if (!state)
			return failure
				? [
						failure,
						this.button(
							"Retry",
							() => this.load(),
							"t-ghost",
							"slack-retry",
							true,
						),
					]
				: h("p", { class: "lib-loading", text: "Loading…" });
		if (state.server === false)
			return this.card("Slack needs your team's HitchQuill server.");
		if (state.signedIn === false)
			return this.card("Sign in to HitchQuill to connect Slack.");
		if (state.problem)
			return [
				h(
					"div",
					{ class: "lib-error", role: "alert" },
					h("span", { text: state.problem }),
				),
				this.button("Retry", () => this.load(), "t-ghost", "slack-retry", true),
			];
		if (!state.available)
			return this.card(
				state.policy?.enabled === false
					? "Slack is turned off by your admin."
					: "Slack isn't set up on your team's server.",
			);
		const refused = this.refused();
		const note = refused
			? h("p", { class: "lib-row-sub", text: `${refused}.` })
			: null;
		if (!state.linked) return [failure, note, this.connect()];
		return [failure, note, ...this.linked()];
	}

	/** Why changes can't be made here (a browser tab), or undefined. */
	refused() {
		return reasonFor(policyFor());
	}

	card(text) {
		return this.section("Slack", [], h("p", { class: "lib-row-sub", text }));
	}

	section(title, actions, ...body) {
		return h(
			"section",
			{ class: "lib-section" },
			h(
				"div",
				{ class: "lib-section-head" },
				h("h2", { class: "lib-section-title", text: title }),
				actions.length
					? h("div", { class: "lib-section-actions" }, actions)
					: null,
			),
			...body,
		);
	}

	/** A button; `free` ones (Retry) work from a browser tab too. */
	button(label, onclick, kind = "", key = undefined, free = false) {
		const refused = free ? undefined : this.refused();
		return h(
			"button",
			{
				type: "button",
				class: `t-btn ${kind}`.trim(),
				"data-key": key,
				disabled: this.busy || Boolean(refused),
				title: refused,
				onclick,
			},
			h("span", { text: label }),
		);
	}

	toggle(on, label, onChange, key, disabled = false) {
		const refused = this.refused();
		return h(
			"button",
			{
				type: "button",
				role: "switch",
				class: "lib-switch",
				"aria-checked": on ? "true" : "false",
				"aria-label": label,
				title: refused ?? label,
				"data-key": key,
				disabled: disabled || Boolean(refused),
				onclick: () => onChange(!on),
			},
			h("span", { class: "lib-switch-thumb", "aria-hidden": "true" }),
		);
	}

	row(title, detail, ...controls) {
		return h(
			"div",
			{ class: "lib-row" },
			h(
				"div",
				{ class: "lib-row-main" },
				h("div", { class: "lib-row-title", text: title }),
				detail ? h("div", { class: "lib-row-sub", text: detail }) : null,
			),
			h("div", { class: "lib-row-actions" }, controls),
		);
	}

	connect() {
		const pending = this.state.pending;
		if (!pending)
			return this.section(
				"Connect Slack",
				[],
				h("p", {
					class: "lib-row-sub",
					text: "Link your Slack account to get messages and answer HitchQuill there.",
				}),
				h(
					"div",
					{ class: "hq-slack-actions" },
					this.button(
						"Connect Slack",
						() => this.link(),
						"t-primary",
						"slack-connect",
					),
				),
			);
		const refused = this.refused();
		return this.section(
			"Connect Slack",
			[],
			h("p", {
				class: "lib-row-sub",
				text: `We sent a code to ${pending.sentTo || "you"} in Slack.`,
			}),
			h(
				"form",
				{
					class: "hq-slack-code",
					onsubmit: (event) => {
						event.preventDefault();
						void this.confirm();
					},
				},
				h("input", {
					class: "lib-input",
					type: "text",
					inputmode: "numeric",
					autocomplete: "one-time-code",
					maxlength: "6",
					placeholder: "6-digit code",
					"aria-label": "Code from Slack",
					"data-key": "slack-code",
					value: this.code,
					disabled: Boolean(refused),
					oninput: (event) => {
						this.code = event.target.value;
					},
				}),
				h(
					"button",
					{
						type: "submit",
						class: "t-btn t-primary",
						"data-key": "slack-confirm",
						disabled: this.busy || Boolean(refused),
						title: refused,
					},
					h("span", { text: "Confirm" }),
				),
				this.button("Send again", () => this.link(), "t-ghost", "slack-resend"),
			),
		);
	}

	linked() {
		const { linked, policy = {}, prefs } = this.state;
		const sections = [
			this.section(
				"Slack",
				[
					this.button(
						"Disconnect",
						() => this.unlink(),
						"t-ghost",
						"slack-unlink",
					),
				],
				h("p", {
					class: "lib-row-sub",
					text: `Connected as ${linked.name || "you"}`,
				}),
			),
		];
		if (!prefs) return sections;
		sections.push(this.notifications(policy, prefs));
		if (policy.approvals)
			sections.push(
				this.section(
					"Approvals",
					[],
					this.row(
						"Approve or deny from Slack",
						"Standing approvals and unrestricted mode stay on the computer.",
						this.toggle(
							prefs.approvals,
							"Approve or deny from Slack",
							(next) => this.save((p) => (p.approvals = next)),
							"slack-approvals",
						),
					),
				),
			);
		if (policy.remoteControl) sections.push(this.remote(policy, prefs));
		return sections;
	}

	notifications(policy, prefs) {
		if (!policy.notifications)
			return this.section(
				"Notifications",
				[],
				h("p", {
					class: "lib-row-sub",
					text: "Your admin turned off Slack messages.",
				}),
			);
		const quiet = prefs.quiet;
		const time = (field, label) =>
			h("input", {
				class: "lib-input hq-slack-time",
				type: "time",
				"aria-label": label,
				"data-key": `slack-quiet-${field}`,
				value: quiet[field],
				disabled: Boolean(this.refused()),
				onchange: (event) => {
					const value = event.target.value;
					if (/^\d\d:\d\d$/.test(value))
						void this.save((p) => (p.quiet[field] = value));
				},
			});
		return this.section(
			"Notifications",
			[],
			...NOTIFY.map(([kind, label]) =>
				this.row(
					label,
					undefined,
					this.toggle(
						prefs.notify[kind],
						label,
						(next) => this.save((p) => (p.notify[kind] = next)),
						`slack-notify-${kind}`,
					),
				),
			),
			this.row(
				"Only while I'm away from the app",
				"No Slack message while the HitchQuill window is in front.",
				this.toggle(
					prefs.onlyWhenAway,
					"Only while I'm away from the app",
					(next) => this.save((p) => (p.onlyWhenAway = next)),
					"slack-away",
				),
			),
			this.row(
				"Quiet hours",
				"No Slack messages between these times.",
				this.toggle(
					quiet.enabled,
					"Quiet hours",
					(next) =>
						this.save((p) => {
							p.quiet.enabled = next;
							if (next && (!p.quiet.timeZone || p.quiet.timeZone === "UTC"))
								p.quiet.timeZone = localZone();
						}),
					"slack-quiet",
				),
			),
			quiet.enabled
				? h(
						"div",
						{ class: "hq-slack-quiet" },
						h("span", { class: "lib-row-sub", text: "From" }),
						time("from", "Quiet from"),
						h("span", { class: "lib-row-sub", text: "to" }),
						time("to", "Quiet until"),
						h(
							"select",
							{
								class: "lib-input lib-auto-select",
								"aria-label": "Time zone",
								"data-key": "slack-quiet-zone",
								disabled: Boolean(this.refused()),
								onchange: (event) => {
									const value = event.target.value;
									void this.save((p) => (p.quiet.timeZone = value));
								},
							},
							zones(quiet.timeZone).map((zone) =>
								h("option", {
									value: zone,
									text: zone.replaceAll("_", " "),
									selected: zone === quiet.timeZone,
								}),
							),
						),
					)
				: null,
		);
	}

	remote(policy, prefs) {
		const examples = [
			"“what's running?”",
			"“stop the flaky test chat”",
			"reply in a chat's thread to message it",
			"tag the app in any thread and ask for anything, like “re-review this MR”: it works as you, and asks you before it posts or approves",
			...(policy.startChats
				? ["“start a chat in <folder>: <what to do>”"]
				: []),
		];
		return this.section(
			"Remote control",
			[],
			this.row(
				"Use HitchQuill from Slack",
				"Message HitchQuill in Slack or use /hq.",
				this.toggle(
					prefs.remoteControl,
					"Use HitchQuill from Slack",
					(next) => this.save((p) => (p.remoteControl = next)),
					"slack-remote",
				),
			),
			h(
				"ul",
				{ class: "hq-slack-examples lib-row-sub" },
				examples.map((text) => h("li", { text })),
			),
			...this.modelRows(prefs),
			policy.startChats
				? this.row(
						"New chats run on",
						whereNote(prefs, this.refused()),
						h(
							"select",
							{
								class: "lib-input lib-auto-select",
								"aria-label": "New chats run on",
								"data-key": "slack-where",
								disabled: Boolean(whereNote(prefs, this.refused())),
								onchange: (event) => {
									const value = event.target.value;
									void this.save((p) => (p.startWhere = value));
								},
							},
							WHERE.map(([id, label]) =>
								h("option", {
									value: id,
									text: label,
									selected: id === prefs.startWhere,
								}),
							),
						),
					)
				: null,
		);
	}
}
