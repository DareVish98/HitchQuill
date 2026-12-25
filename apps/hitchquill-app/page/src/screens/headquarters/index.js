// The Headquarters screen: HitchQuill Code's city (city.js, drawn with the
// shell's art, map, world and interior modules) fed by the app's host
// (src/host/headquarters.ts). The city asks for things the way the shell's
// page asks its extension; this file answers each one with a request, a
// navigation to the screen that owns it, or Mini HQ.
import hqCss from "@media/headquarters/hq.css" with { type: "text" };
import { shown } from "../../shown.js";
import { createCity } from "./city.js";
import { isMiniOpen, openMini, updateMini } from "./mini.js";
import { adopt, scopedSheet } from "./scope.js";
import "./headquarters.css";

/** @typedef {import("../../context.js").ScreenContext} ScreenContext */

const SCOPE = ".hq-screen";
const UI_KEY = "hitchquill.headquarters.ui";
/** How often the city is read again while it shows (the shell refreshes on
 * every daemon update; the app's host has no such stream). */
const POLL = 4_000;
const WORLD_POLL = 15_000;
const FOLLOW_POLL = 1_500;

/** The top bar's count (and Mini HQ) keep going while another screen shows. */
let attentionTimer = 0;
/** @param {ScreenContext} context */
function keepAttention(context) {
	if (attentionTimer) return;
	attentionTimer = window.setInterval(async () => {
		const counts = await context
			.request("headquarters.attention")
			.catch(() => undefined);
		if (counts) context.setAttention(counts.waiting);
		if (isMiniOpen()) {
			const result = await context
				.request("headquarters.model", {})
				.catch(() => undefined);
			if (result) updateMini(result.mini);
		}
	}, 20_000);
}

export default {
	/** Kept mounted while another screen shows (main.js): the city is there at
	 * once on the way back and is read again behind it. */
	keep: true,
	/** @param {HTMLElement} root @param {ScreenContext} context @param {any} arg */
	mount(root, context, arg) {
		const screen = new Headquarters(root, context);
		this.screen = screen;
		keepAttention(context);
		screen.apply(arg);
		return () => {
			screen.dispose();
			if (this.screen === screen) this.screen = undefined;
		};
	},
	/** @param {any} arg */
	update(arg) {
		this.screen?.apply(arg);
	},
	/** Back on show: a new visit, as a mount was. @param {any} arg */
	show(arg) {
		const screen = this.screen;
		if (!screen) return;
		screen.apply(arg);
		void screen
			.both(true)
			.catch((error) =>
				screen.context.toast(`Headquarters: ${error?.message ?? error}`),
			);
	},
};

class Headquarters {
	/** @param {HTMLElement} root @param {ScreenContext} context */
	constructor(root, context) {
		this.context = context;
		this.unadopt = adopt(scopedSheet(hqCss, SCOPE));
		const wrap = document.createElement("div");
		wrap.className = "hq-screen";
		const app = document.createElement("main");
		app.className = "hq";
		app.setAttribute("aria-busy", "true");
		app.setAttribute("aria-label", "Headquarters");
		wrap.append(app);
		root.append(wrap);
		this.wrap = wrap;
		/** The city on screen: its key, or undefined for the app's own. */
		this.city = undefined;
		/** @type {any} */
		this.last = undefined;
		/** @type {any} */
		this.world = undefined;
		this.disposed = false;
		/** @type {any} */
		this.follow = undefined;
		/** @type {string | undefined} */
		this.pendingFocus = undefined;
		this.cityView = createCity(app, {
			postMessage: (message) =>
				void this.post(message).catch((error) =>
					context.toast(`Headquarters: ${error?.message ?? error}`),
				),
			getState: () => {
				try {
					return JSON.parse(localStorage.getItem(UI_KEY) ?? "null");
				} catch {
					return null;
				}
			},
			setState: (value) => localStorage.setItem(UI_KEY, JSON.stringify(value)),
		});
		void this.both(true).catch((error) =>
			context.toast(`Headquarters: ${error?.message ?? error}`),
		);
		// Hidden (another screen on show) it reads nothing; show() reads.
		this.timer = window.setInterval(() => {
			if (shown(wrap)) void this.refresh().catch(() => {});
		}, POLL);
		this.worldTimer = window.setInterval(() => {
			if (shown(wrap)) void this.loadWorld().catch(() => {});
		}, WORLD_POLL);
	}

	dispose() {
		this.disposed = true;
		clearInterval(this.timer);
		clearInterval(this.worldTimer);
		this.stopFollow();
		this.cityView.dispose();
		this.unadopt();
	}

	/** What the screen was opened for: `{ focus: "needs" | "world" }`. @param {any} arg */
	apply(arg) {
		const focus = arg?.focus;
		if (focus === "needs" || focus === "world") this.pendingFocus = focus;
		if (this.last) this.flushFocus();
	}

	flushFocus() {
		if (!this.pendingFocus || !this.last) return;
		if (this.pendingFocus === "world" && !this.world) return;
		const target = this.pendingFocus;
		this.pendingFocus = undefined;
		this.cityView.receive({ type: "focus", target });
	}

	/** A city's chats open in its own folder. */
	folderArg() {
		return this.last?.folder ? { folder: this.last.folder } : {};
	}

	/** @param {string} route @param {any} [arg] */
	go(route, arg) {
		this.context.navigate(route, arg);
	}

	/** Reads the city again and gives it to the page. */
	async refresh(visit = false) {
		const result = await this.context.request("headquarters.model", {
			...(this.city ? { city: this.city } : {}),
			...(visit ? { visit: true } : {}),
		});
		if (this.disposed) return;
		this.last = result;
		this.cityView.receive(result.message);
		if (result.here) {
			updateMini(result.mini);
			this.context.setAttention(result.mini.waiting);
		}
		this.flushFocus();
	}

	async loadWorld(fresh = false) {
		const { world } = await this.context.request("headquarters.world", {
			...(this.city ? { city: this.city } : {}),
			...(fresh ? { fresh: true } : {}),
		});
		if (this.disposed) return;
		this.world = world;
		this.cityView.receive({ type: "world", world });
		this.flushFocus();
	}

	/** The city and the world, read side by side. */
	async both(visit = false) {
		await Promise.all([this.refresh(visit), this.loadWorld()]);
	}

	/** @param {any} message what the shell's page would post its extension */
	async post(message) {
		const city = this.city ? { city: this.city } : {};
		/** @param {string} kind @param {Record<string, unknown>} [fields] */
		const request = (kind, fields = {}) =>
			this.context.request(kind, { ...city, ...fields });
		switch (message?.type) {
			case "ready":
				return this.both(true);
			case "decide":
				await request("headquarters.decide", {
					requestId: message.requestId,
					approve: message.approve === true,
				}).catch((error) => this.context.toast(error.message));
				return this.both();
			case "open":
				if (message.sessionId)
					this.go("workspace", {
						sessionId: message.sessionId,
						...this.folderArg(),
					});
				return;
			case "openCityChat": {
				const target = this.world?.cities.find(
					(/** @type {any} */ item) => item.key === message.key,
				);
				if (!target || !message.sessionId) return;
				this.go("workspace", {
					sessionId: message.sessionId,
					...(target.folder ? { folder: target.folder } : {}),
				});
				return;
			}
			case "building": {
				const nav = this.last?.navs?.[message.id];
				if (nav) this.go(nav.route, nav.arg);
				return;
			}
			case "create": {
				const folder = this.folderArg();
				const where = /** @type {Record<string, [string, any]>} */ ({
					chat: ["workspace", { newChat: true, ...folder }],
					schedule: ["scheduled", { create: true, ...folder }],
					orchestration: ["orchestrations", { create: true, ...folder }],
					agent: ["library", { tab: "agents", create: true }],
				})[String(message.kind)];
				if (where) this.go(where[0], where[1]);
				return;
			}
			case "newChat":
				return this.go("workspace", { newChat: true, ...this.folderArg() });
			case "dismissAway":
				await request("headquarters.dismissAway");
				return this.refresh();
			case "orchestrations":
				return this.go("orchestrations");
			case "workspace":
				return this.go("workspace", this.folderArg());
			case "activity":
				return this.go("library", { tab: "activity" });
			case "usage":
				return this.go("library", { tab: "usage" });
			case "enterCity": {
				const here = this.world?.here;
				this.city =
					!message.key || message.key === here ? undefined : message.key;
				this.stopFollow();
				return this.both(true);
			}
			case "leaveCity":
				this.city = undefined;
				this.stopFollow();
				return this.both(true);
			case "islandMove":
				await this.context.request("headquarters.islandMove", {
					key: message.key,
					plot: message.plot,
				});
				return this.loadWorld();
			case "islandsAuto":
				await this.context.request("headquarters.islandsAuto");
				return this.loadWorld();
			case "routes":
				await this.context.request("headquarters.routes", {
					hidden: message.hidden === true,
				});
				return this.loadWorld();
			case "cityLook":
				await this.context.request("headquarters.cityLook", {
					key: message.key,
					value: message.value ?? null,
				});
				return this.loadWorld(true);
			case "worldRefresh":
				return this.loadWorld(true);
			case "still":
				await this.context.request("headquarters.setStill", {
					value: message.value === true,
				});
				return this.refresh();
			case "view":
				await this.context.request("headquarters.setView", {
					value: message.value,
				});
				return this.refresh();
			case "mini":
				openMini(this.context, this.last?.mini);
				return;
			case "recover": {
				const { nav } = await request("headquarters.recover", {
					id: message.id,
				});
				if (nav) this.go(nav.route, nav.arg);
				else this.context.toast("Checking again. It clears once it is fixed.");
				return;
			}
			case "memoryUrl":
				await request("headquarters.memoryUrl", { id: message.id });
				return;
			case "look":
				await this.context.request("headquarters.look", {
					value: message.value ?? {},
				});
				return this.refresh();
			case "persona":
				await request("headquarters.persona", {
					id: message.id,
					value: message.value ?? {},
				});
				return this.refresh();
			case "swap":
				await request("headquarters.swap", { a: message.a, b: message.b });
				return this.refresh();
			case "districts":
				await request("headquarters.districts");
				return this.refresh();
			case "autoLayout":
				await request("headquarters.autoLayout");
				return this.refresh();
			case "follow":
				if (typeof message.sessionId === "string" && message.sessionId)
					return this.startFollow(message.sessionId);
				return;
			case "unfollow":
				this.stopFollow();
				return;
		}
	}

	/* ---------- following a run ---------- */

	/** @param {string} sessionId */
	async startFollow(sessionId) {
		this.stopFollow();
		const city = this.city ? { city: this.city } : {};
		const follow = {
			sessionId,
			title: "A chat",
			/** @type {string[]} */
			lines: [],
			done: false,
			cursor: 0,
			/** @type {string | undefined} */
			runId: undefined,
			timer: 0,
		};
		this.follow = follow;
		const started = await this.context
			.request("headquarters.follow", { ...city, sessionId })
			.catch(() => ({
				title: "A chat",
				done: true,
				lines: ["Its activity could not be read"],
			}));
		if (this.follow !== follow) return;
		Object.assign(follow, started);
		this.postFollow();
		const poll = () => {
			follow.timer = window.setTimeout(async () => {
				if (this.follow !== follow || follow.done) return;
				// Hidden behind another screen: the run is followed again
				// once Headquarters shows.
				if (!shown(this.wrap)) return poll();
				const page = await this.context
					.request("headquarters.followEvents", {
						...city,
						runId: follow.runId,
						cursor: follow.cursor,
					})
					.catch(() => undefined);
				if (this.follow !== follow) return;
				if (page) {
					follow.cursor = page.cursor;
					for (const line of page.lines)
						if (line !== follow.lines.at(-1)) follow.lines.push(line);
					follow.lines = follow.lines.slice(-40);
					follow.done = page.done;
					this.postFollow();
				}
				if (!follow.done) poll();
			}, FOLLOW_POLL);
		};
		if (!follow.done && follow.runId) poll();
	}

	postFollow() {
		const follow = this.follow;
		if (!follow) return;
		this.cityView.receive({
			type: "follow",
			sessionId: follow.sessionId,
			title: follow.title,
			lines: [...follow.lines],
			done: follow.done,
		});
	}

	stopFollow() {
		if (this.follow?.timer) clearTimeout(this.follow.timer);
		this.follow = undefined;
	}
}
