// The Workspace chat list: HitchQuill Code's central chat list
// (media/launcher.js), rewritten for the app. "Chats" with New and a menu,
// "Search chats" with Select, then one list: pinned chats, what waits on you
// in every city, then each city (a repository; Personal for no project) with
// its folders and chats. Grouping by status instead is one click away.
// Everything a row can do is in its right-click menu (or Shift+F10).

import { modelDisplayName } from "@media/chat-ui.mjs";
import { iconSvg } from "@media/icons.mjs";
import {
	chatPhase,
	chatSubline,
	chatTime,
	dotState,
	formatRelativeLong,
	isRunning,
	needsYou,
	phaseLabel,
} from "@media/multi-chat-ui.mjs";
import { element } from "../../../dom.js";
import { DESKTOP_ONLY, inBrowserTab } from "../../../here.js";
import { pageHosts } from "../../../host.js";
import { moveChat } from "../../../hosts.js";
import { shown } from "../../../shown.js";
import {
	countInFolder,
	exportName,
	folderChoices,
	folderDepth,
	folderNameError,
	nestForks,
	newFolderName,
	orderCities,
	parseTime,
	searchChats,
	statusGroups,
	supportDetails,
	waitingIn,
} from "./model.js";
import { above, below, closePopover, showPopover } from "./popover.js";
import { installListStyles } from "./styles.js";

/** @typedef {import("../../../context.js").ScreenContext} ScreenContext */
/** @typedef {import("./model.js").Chat} Chat */
/** @typedef {import("./model.js").City} City */
/** @typedef {import("./model.js").Folder} Folder */
/** @typedef {import("./model.js").ListData} ListData */
/** @typedef {import("./popover.js").PopoverItem} PopoverItem */

/**
 * @typedef {{
 *   open: (chat: Chat) => void,
 *   openSide?: (chat: Chat) => void,
 *   newChat: (where: { city: City, folderId?: string }) => void,
 *   current: () => { sessionId?: string, folder?: string },
 *   renamed: (chat: Chat, title: string) => void,
 *   deleting: (chat: Chat) => void,
 *   loaded: (data: ListData) => void,
 * }} ListHooks
 */

const STATE_KEY = "hq.workspace.list";
/** The list as it was last loaded: coming back to Workspace draws it at
 * once, then the fresh list replaces it. */
let lastList;
const SHOW_LIMIT = 50;
const CITY_LIMIT = 5;
const RECENT_LIMIT = 10;
const UNDO_MS = 30_000;
const CHAT_TYPE = "application/x-hitchquill-chat";
const CHATS_TYPE = "application/x-hitchquill-chats";
const FOLDER_TYPE = "application/x-hitchquill-folder";
const MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

function loadState() {
	try {
		return JSON.parse(localStorage.getItem(STATE_KEY) || "{}") || {};
	} catch {
		return {};
	}
}

function basename(path) {
	return String(path || "")
		.split(/[\\/]/)
		.filter(Boolean)
		.at(-1);
}

export class ChatList {
	/**
	 * @param {HTMLElement} root The sidebar (an <aside>).
	 * @param {ScreenContext} context
	 * @param {ListHooks} hooks
	 */
	constructor(root, context, hooks) {
		installListStyles();
		this.root = root;
		this.context = context;
		this.hooks = hooks;
		const saved = loadState();
		/** @type {Set<string>} */
		this.collapsed = new Set(saved.collapsed || []);
		/** @type {Set<string>} */
		this.forksOpen = new Set(saved.forksOpen || []);
		this.groupBy = saved.groupBy === "status" ? "status" : "city";
		/** The city New starts a chat in. */
		this.lastCity = typeof saved.lastCity === "string" ? saved.lastCity : "";
		/** @type {ListData | undefined} */
		this.data = undefined;
		this.query = "";
		/** @type {Set<string>} */
		this.expanded = new Set();
		/** @type {any} */
		this.editing = null;
		/** @type {string | undefined} */
		this.confirming = undefined;
		/** @type {Set<string>} */
		this.picked = new Set();
		this.selectMode = false;
		/** @type {string | undefined} */
		this.anchor = undefined;
		/** @type {{ city: string, id?: string } | undefined} */
		this.activeFolder = undefined;
		/** Chats deleted a moment ago, still undoable. @type {Map<string, { chat: Chat, timer: number }>} */
		this.pendingDeletes = new Map();
		/** @type {string | undefined} */
		this.refocusKey = undefined;
		/** @type {{ kind: "chat" | "folder", id: string, city: string } | undefined} */
		this.dragging = undefined;
		this.pendingRender = false;
		this.rendering = false;
		this.signature = "";
		/** @type {Map<string, Chat[]>} */
		this.forkIndex = new Map();

		root.classList.add("ws-nav");
		root.setAttribute("aria-label", "Chats");
		this.buildChrome();
		if (lastList) this.data = lastList;
		else this.tree.append(element("p", "list-loading", "Loading chats…"));

		// A place joined or left (the cloud workspace, a computer): its chats
		// come or go.
		this.offHosts = context.on("hosts", () => this.reloadSoon());
		this.offRun = context.on("run", (message) => {
			if (message.end || message.event?.type === "approval_request")
				this.reloadSoon();
		});
		// Hidden behind another screen it reads nothing (Workspace reads the
		// list again when it shows).
		this.timer = window.setInterval(() => {
			if (shown(this.root)) void this.load();
		}, 15_000);
		// Ages ("4m") drift; redraw them without asking the host.
		this.tick = window.setInterval(() => {
			if (
				this.data &&
				shown(this.root) &&
				!this.editing &&
				!this.confirming &&
				!document.querySelector(".ws-popover")
			)
				this.render(true);
		}, 30_000);
	}

	dispose() {
		this.offRun?.();
		this.offHosts?.();
		clearInterval(this.timer);
		clearInterval(this.tick);
		clearTimeout(this.soon);
		closePopover();
		// Deletes waiting out their Undo go through now.
		for (const id of [...this.pendingDeletes.keys()]) this.commitDelete(id);
	}

	saveState() {
		try {
			localStorage.setItem(
				STATE_KEY,
				JSON.stringify({
					collapsed: [...this.collapsed],
					forksOpen: [...this.forksOpen],
					groupBy: this.groupBy,
					lastCity: this.lastCity,
				}),
			);
		} catch {}
	}

	reloadSoon() {
		clearTimeout(this.soon);
		this.soon = window.setTimeout(() => void this.load(), 600);
	}

	/** Reads the list from the host. @param {boolean} [fresh] read the folders again */
	async load(fresh = false) {
		try {
			const data = await this.context.request(
				"workspace.list",
				fresh ? { fresh: true } : {},
			);
			this.data = data;
			lastList = data;
			this.hooks.loaded(data);
			this.render();
		} catch (error) {
			this.data ??= {
				cities: [],
				chats: [],
				folders: [],
				pinned: [],
				archived: [],
				connection: "disconnected",
			};
			this.data.connection = "disconnected";
			this.data.detail = String(/** @type {any} */ (error)?.message ?? error);
			this.render(true);
		}
	}

	// ------------------------------------------------------------ chrome

	buildChrome() {
		const head = element("header", "chats-head");
		const tabs = element("div", "nav-tabs");
		tabs.setAttribute("role", "tablist");
		tabs.setAttribute("aria-label", "Navigator");
		const tab = element("button", "nav-tab active", "Chats");
		tab.type = "button";
		tab.setAttribute("role", "tab");
		tab.setAttribute("aria-selected", "true");
		this.count = element("span", "nav-count");
		this.count.hidden = true;
		tab.append(this.count);
		tab.addEventListener("click", () => this.search.focus());
		tabs.append(tab);
		this.headGroup = element("span", "head-group");
		const newButton = element("button", "t-btn t-primary head-btn", "New");
		newButton.type = "button";
		newButton.id = "ws-new-chat";
		newButton.title = "New chat";
		newButton.addEventListener("click", () => this.newChat());
		const more = element("button", "t-btn t-ghost head-btn head-more");
		more.type = "button";
		more.innerHTML = iconSvg("chevron-down", { size: "sm" });
		more.title = "New chat in a project, and more";
		more.setAttribute("aria-label", "More chat actions");
		more.setAttribute("aria-haspopup", "menu");
		more.addEventListener("click", () => this.showHeadMenu(more));
		head.append(tabs, element("span", "sp"), this.headGroup, newButton, more);

		this.connection = element("div", "connection");
		this.connection.setAttribute("role", "status");
		this.connection.setAttribute("aria-live", "polite");

		const find = element("label", "find");
		find.innerHTML = iconSvg("search", { size: "sm" });
		this.search = /** @type {HTMLInputElement} */ (element("input"));
		this.search.type = "search";
		this.search.placeholder = "Search chats";
		this.search.setAttribute("aria-label", "Search chats");
		this.search.autocomplete = "off";
		this.search.spellcheck = false;
		this.selectToggle = element("button", "find-select", "Select");
		this.selectToggle.type = "button";
		this.selectToggle.title =
			"Select several chats to delete or move them (or Shift+click)";
		this.selectToggle.setAttribute("aria-pressed", "false");
		this.selectToggle.addEventListener("click", (event) => {
			event.preventDefault();
			this.selectMode = !this.selectMode;
			if (!this.selectMode) this.picked.clear();
			this.render(true);
		});
		// No ⌘K here: outside the list that is the app's own search.
		find.append(this.search, this.selectToggle);
		this.selectBar = element("div", "select-bar");
		this.selectBar.hidden = true;

		const content = element("div", "navigator-content");
		this.sessions = element("nav");
		this.sessions.id = "sessions";
		this.sessions.setAttribute("aria-label", "HitchQuill chats");
		this.tree = element("div", "session-tree");
		this.tree.setAttribute("role", "list");
		this.sessions.append(this.tree);
		content.append(this.sessions);
		this.undoBar = element("div", "ws-undo");
		this.undoBar.hidden = true;
		this.undoBar.setAttribute("role", "status");
		this.root.append(
			head,
			this.connection,
			find,
			this.selectBar,
			content,
			this.undoBar,
		);

		this.search.addEventListener("input", () => {
			this.query = this.search.value;
			this.render(true);
		});
		this.search.addEventListener("keydown", (event) => {
			if (event.key === "Escape" && this.search.value) {
				event.preventDefault();
				event.stopPropagation();
				this.clearSearch();
			} else if (event.key === "ArrowDown") {
				event.preventDefault();
				/** @type {HTMLElement | null} */ (
					this.tree.querySelector(".row-main")
				)?.focus();
			} else if (event.key === "Enter") {
				/** @type {HTMLElement | null} */ (
					this.tree.querySelector(".chat-row .row-main")
				)?.click();
			}
		});
		// ⌘K inside the list searches chats, as in HitchQuill Code's list;
		// elsewhere it is the app's own search.
		this.root.addEventListener("keydown", (event) => {
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
				event.preventDefault();
				event.stopPropagation();
				this.search.focus();
				this.search.select();
			}
		});
		this.tree.addEventListener("keydown", (event) => this.onKey(event));
		this.tree.addEventListener("dblclick", (event) => {
			const target = /** @type {HTMLElement} */ (event.target);
			const row = /** @type {HTMLElement | null} */ (
				target.closest?.(".folder-row[data-folder-id]")
			);
			if (!row || this.editing || !target.closest(".group-name")) return;
			event.preventDefault();
			this.startEdit({
				kind: "renameFolder",
				id: row.dataset.folderId,
				city: row.dataset.city,
			});
		});
		this.sessions.addEventListener("contextmenu", (event) => {
			if (event.defaultPrevented) return;
			event.preventDefault();
			this.showMenu(event, this.listMenu());
		});
	}

	clearSearch() {
		this.search.value = "";
		this.query = "";
		this.render(true);
		this.search.focus();
	}

	/** The city New uses: the last one picked, else Personal. */
	defaultCity() {
		const cities = this.data?.cities ?? [];
		return (
			cities.find((city) => city.key === this.lastCity) ??
			cities.find((city) => city.personal) ??
			cities[0]
		);
	}

	/** @param {City} [city] @param {string} [folderId] */
	newChat(city = this.defaultCity(), folderId) {
		if (!city) {
			this.hooks.newChat({
				city: /** @type {City} */ ({
					key: "personal",
					name: "Personal",
					accent: "",
					personal: true,
					folder: "",
					live: true,
					more: 0,
				}),
			});
			return;
		}
		this.lastCity = city.key;
		this.saveState();
		this.hooks.newChat({ city, ...(folderId ? { folderId } : {}) });
	}

	/** New ▾: a new chat in any project (or none), and the list's own actions. */
	showHeadMenu(anchor) {
		const cities = orderCities(this.data?.cities ?? [], []);
		const current = this.defaultCity();
		/** @type {PopoverItem[]} */
		const items = [];
		for (const city of [
			...cities.filter((item) => item.personal),
			...cities.filter((item) => !item.personal),
		])
			items.push({
				label: city.personal
					? "New chat with no project"
					: `New chat in ${city.name}`,
				swatch: city.accent || "var(--t-accent)",
				checked: city.key === current?.key,
				run: () => this.newChat(city),
			});
		items.push(
			{ separator: true },
			{
				label: "New folder",
				run: () => this.createFolder(this.folderCity(), undefined),
			},
			...this.addItems(),
			{ separator: true },
			{ label: "Refresh", run: () => void this.load(true) },
			{
				label: "Restart agent daemon",
				description: "Restart the agent daemon and reconnect chats",
				run: () => void this.restartDaemon(),
			},
		);
		showPopover(this.root, below(anchor), items, {
			label: "Chat actions",
			returnFocus: anchor,
		});
	}

	/** Where a new chat works, from its folder chip: Personal and each
	 * project, by place when there are several, and adding one.
	 * @param {HTMLElement} anchor @param {string | undefined} folder */
	showProjectMenu(anchor, folder) {
		const cities = orderCities(this.data?.cities ?? [], []);
		const places = new Set(
			cities.map((city) => /** @type {any} */ (city).host ?? ""),
		);
		/** @type {PopoverItem[]} */
		const items = [];
		const where = (/** @type {any} */ city) =>
			places.size < 2
				? city.personal
					? "No project"
					: ""
				: city.environment === "cloud"
					? "Cloud"
					: city.environmentName || "This computer";
		for (const city of [
			...cities.filter((item) => item.personal),
			...cities.filter((item) => !item.personal && !item.locked),
		]) {
			const place = where(city);
			items.push({
				label: place
					? `${city.personal ? "Personal" : city.name} · ${place}`
					: city.personal
						? "Personal"
						: city.name,
				description: city.personal
					? "Chats that belong to no project"
					: (city.folder ?? city.name),
				swatch: city.accent || "var(--t-accent)",
				checked: Boolean(folder) && city.folder === folder,
				run: () => this.newChat(city),
			});
		}
		const adding = this.addItems();
		if (adding.length) items.push({ separator: true }, ...adding);
		showPopover(this.root, above(anchor), items, {
			label: "Where this chat works",
			returnFocus: anchor,
		});
	}

	/** The city a new folder goes in: the active folder's, else New's. */
	folderCity() {
		const key = this.activeFolder?.city;
		return (
			this.data?.cities.find((city) => city.key === key) ?? this.defaultCity()
		);
	}

	/** The cloud workspace's host id, when this page reaches it. */
	cloudHost() {
		return pageHosts()
			?.list()
			.find((host) => host.environment === "cloud");
	}

	/** "Add a project folder" for this computer; "Add a repository" for the
	 * cloud workspace, which has no folders of its own to pick from.
	 * @returns {PopoverItem[]} */
	addItems() {
		const cloud = this.cloudHost();
		if (cloud?.primary)
			return [
				{ label: "Add a repository…", run: () => void this.addRepository() },
			];
		return [
			inBrowserTab()
				? {
						label: "Add a project folder…",
						description: DESKTOP_ONLY,
						disabled: true,
						run: () => undefined,
					}
				: { label: "Add a project folder…", run: () => void this.addFolder() },
			...(cloud
				? [
						{
							label: "Add a repository to Cloud…",
							run: () => void this.addRepository(),
						},
					]
				: []),
		];
	}

	/** Clones a repository into the cloud workspace: a pasted address, or one
	 * found among the person's projects. */
	async addRepository() {
		const cloud = this.cloudHost();
		if (!cloud) return;
		const answer = await this.context.prompt({
			kind: "input",
			title: "Add a repository",
			prompt:
				"Paste its address, or type part of its name to find it among your projects.",
			placeholder: "https://… or a project name",
			accept: "Add",
		});
		const typed = answer && "value" in answer ? answer.value.trim() : "";
		if (!typed) return;
		if (/^(https:\/\/|git@)/.test(typed)) {
			await this.cloneRepository(cloud.id, typed);
			return;
		}
		let found;
		try {
			found = await this.context.request("workspace.repositories", {
				host: cloud.id,
				query: typed,
			});
		} catch (error) {
			this.context.toast(`Could not look for it: ${error.message}`);
			return;
		}
		if (found?.signInNeeded) {
			const link =
				found.signInUrl ?? "/api/v1/web/oauth/gitlab/start?returnTo=/app/";
			const go = await this.context.prompt({
				kind: "choice",
				title: "Connect GitLab first",
				prompt:
					"Your cloud workspace clones and pushes as you. Connect GitLab once and it keeps the sign-in fresh.",
				buttons: ["Connect GitLab"],
			});
			if (go && "index" in go && go.index === 0)
				await this.context.request("app.openLink", { url: link });
			return;
		}
		const repositories = found?.repositories ?? [];
		if (!repositories.length) {
			this.context.toast(`No project matches “${typed}”.`);
			return;
		}
		const anchor = /** @type {HTMLElement} */ (
			this.root.querySelector(".chats-head") ?? this.root
		);
		showPopover(
			this.root,
			below(anchor),
			repositories.slice(0, 20).map((repository) => ({
				label: repository.path ?? repository.name,
				run: () => void this.cloneRepository(cloud.id, repository.url),
			})),
			{ label: "Repositories", returnFocus: anchor },
		);
	}

	/** @param {string} host @param {string} url */
	async cloneRepository(host, url) {
		this.context.toast("Cloning it into your cloud workspace…");
		try {
			const result = await this.context.request("workspace.addRepository", {
				host,
				url,
			});
			this.context.toast(`${result?.name ?? "The repository"} is ready.`);
			await this.load(true);
		} catch (error) {
			this.context.toast(`Could not add it: ${error.message}`);
		}
	}

	/** Moves a chat to another place: it carries on there, and the old copy
	 * stops taking messages. @param {Chat} chat @param {string} hostId */
	async continueIn(chat, hostId) {
		const hosts = pageHosts();
		const to = hosts?.host(hostId);
		if (!hosts || !to) return;
		if (isRunning(chat)) {
			this.context.toast("Stop the chat first, then move it.");
			return;
		}
		this.context.toast(`Moving the chat to ${to.name}…`);
		try {
			const moved = await moveChat(
				hosts,
				{ folder: chat.folder, sessionId: chat.id },
				hostId,
			);
			await this.load(true);
			const made = this.chatById(moved.sessionId);
			this.hooks.open(
				made ?? {
					...chat,
					id: moved.sessionId,
					sessionId: moved.sessionId,
					folder: moved.folder,
				},
			);
			this.render(true);
		} catch (error) {
			this.context.toast(`Could not move it: ${error.message}`);
		}
	}

	/** "Continue in Cloud", "Continue on MacBook": one for each other place.
	 * @param {Chat} chat @returns {PopoverItem[]} */
	continueItems(chat) {
		const hosts = pageHosts();
		if (!hosts || /** @type {any} */ (chat).movedTo) return [];
		// A computer that is off: its chat can only go to the cloud.
		if (/** @type {any} */ (chat).offline)
			return hosts
				.list()
				.filter((host) => host.environment === "cloud")
				.map((host) => ({
					label: "Continue in Cloud",
					run: () => void this.continueIn(chat, host.id),
				}));
		if (hosts.hosts.length < 2) return [];
		const home = /** @type {any} */ (chat).host ?? hosts.primary?.id;
		return hosts
			.list()
			.filter((host) => host.id !== home)
			.map((host) => ({
				label:
					host.environment === "cloud"
						? "Continue in Cloud"
						: host.id === "here"
							? "Continue on This Computer"
							: `Continue on ${host.name}`,
				run: () => void this.continueIn(chat, host.id),
			}));
	}

	/** A folder's path on this tab's clipboard. @param {string | undefined} path */
	async copyPath(path) {
		if (!path) return;
		try {
			await navigator.clipboard.writeText(path);
			this.context.toast("Copied the folder's path");
		} catch {
			this.context.toast(path);
		}
	}

	async addFolder() {
		const result = await this.context.request("workspace.addFolder");
		if (result?.added) {
			this.context.toast("Added. Its chats show here in a moment.");
			await this.load(true);
		}
	}

	async restartDaemon() {
		this.context.toast("Restarting the agent daemon…");
		try {
			await this.context.request("workspace.restartDaemon");
			this.context.toast("The agent daemon restarted.");
		} catch (error) {
			this.context.toast(
				`Could not restart it: ${/** @type {any} */ (error)?.message ?? error}`,
			);
		}
		await this.load();
	}

	// ------------------------------------------------------------ helpers

	/** @param {string} id */
	chatById(id) {
		return this.data?.chats.find((chat) => chat.id === id);
	}

	/** @param {string | undefined} key */
	cityOf(key) {
		return this.data?.cities.find((city) => city.key === key);
	}

	/** @param {string} id */
	folderById(id) {
		return this.data?.folders.find((folder) => folder.id === id);
	}

	folderMap() {
		return new Map((this.data?.folders ?? []).map((item) => [item.id, item]));
	}

	visibleIds() {
		return [
			...new Set(
				[...this.tree.querySelectorAll(".chat-row")]
					.map((row) => /** @type {HTMLElement} */ (row).dataset.chatId)
					.filter(Boolean),
			),
		];
	}

	/** @param {MouseEvent | { clientX: number, clientY: number }} event @param {PopoverItem[]} items */
	showMenu(event, items) {
		showPopover(this.root, { x: event.clientX, y: event.clientY }, items, {
			returnFocus: /** @type {HTMLElement | null} */ (document.activeElement),
		});
	}

	// ------------------------------------------------------------ menus

	/** The empty part of the list. @returns {PopoverItem[]} */
	listMenu() {
		return [
			{ label: "New Chat", run: () => this.newChat() },
			{
				label: "New Folder",
				run: () => this.createFolder(this.folderCity(), undefined),
			},
		];
	}

	/** A chat's menu, as HitchQuill Code's right-click menu on a chat. @param {Chat} chat @returns {PopoverItem[]} */
	chatMenu(chat) {
		// A copy from a computer that is off: nothing here changes it.
		if (/** @type {any} */ (chat).offline)
			return [
				{ label: "Open", run: () => this.open(chat) },
				...this.continueItems(chat),
			];
		const pinned = this.data?.pinned.includes(chat.id);
		const folders = (this.data?.folders ?? []).filter(
			(folder) => folder.city === chat.city,
		);
		/** @type {PopoverItem[]} */
		const items = [
			{ label: "Open", run: () => this.open(chat) },
			...(this.hooks.openSide
				? [
						{
							label: "Open to the Side",
							run: () => this.hooks.openSide?.(chat),
						},
					]
				: []),
			{
				label: pinned ? "Unpin" : "Pin to Top",
				run: () => void this.pin(chat, !pinned),
			},
			{
				label: this.data?.archived?.includes(chat.id) ? "Unarchive" : "Archive",
				run: () =>
					void this.archive(chat, !this.data?.archived?.includes(chat.id)),
			},
			{ separator: true },
			{
				label: "Rename",
				shortcut: "F2",
				run: () => this.startEdit({ kind: "renameChat", id: chat.id }),
			},
		];
		if (chat.folderId)
			items.push({
				label: "Move to Top Level",
				run: () => void this.moveChats([chat.id], chat.city, undefined),
			});
		if (folders.some((folder) => folder.id !== chat.folderId))
			items.push({
				label: "Move to Folder…",
				run: () => void this.chooseFolder([chat.id], chat.city),
			});
		items.push(
			{
				label: "Move to New Folder…",
				run: () =>
					this.startEdit({
						kind: "newFolder",
						city: chat.city,
						parentId: undefined,
						fileChats: [chat.id],
					}),
			},
			{ label: "Fork", run: () => void this.fork(chat) },
			...this.continueItems(chat),
			{ label: "Show Summary", run: () => void this.showSummary(chat) },
			{ label: "Export as Markdown", run: () => void this.exportChat(chat) },
			{
				label: "Copy Chat Details for Support",
				run: () => void this.copyDetails(chat),
			},
		);
		if (chatPhase(chat) === "failed" && chat.needsAction)
			items.push({
				label: "Dismiss Failure",
				run: () => void this.dismissFailure(chat),
			});
		items.push(
			{ separator: true },
			{
				label: "Delete Chat…",
				danger: true,
				shortcut: "⌫",
				run: () => this.askToDelete(chat.id),
			},
		);
		return items;
	}

	/** @param {Folder} folder @returns {PopoverItem[]} */
	folderMenu(folder) {
		const city = this.cityOf(folder.city);
		return [
			{
				label: "New Chat Here",
				run: () => city && this.newChat(city, folder.id),
			},
			{
				label: "New Subfolder",
				run: () => this.createFolder(city, folder.id),
			},
			{ separator: true },
			{
				label: "Rename",
				shortcut: "F2",
				run: () =>
					this.startEdit({
						kind: "renameFolder",
						id: folder.id,
						city: folder.city,
					}),
			},
			{ separator: true },
			{
				label: "Delete Folder…",
				danger: true,
				run: () => void this.deleteFolder(folder),
			},
		];
	}

	/** @param {City} city @returns {PopoverItem[]} */
	cityMenu(city) {
		/** @type {PopoverItem[]} */
		const items = [
			{
				label: city.personal
					? "New Chat with No Project"
					: `New Chat in ${city.name}`,
				run: () => this.newChat(city),
			},
			{ label: "New Folder", run: () => this.createFolder(city, undefined) },
			{ separator: true },
			inBrowserTab()
				? {
						// Nothing opens on the computer from a tab: say where it is.
						label: "Copy Folder Path",
						run: () => void this.copyPath(city.folder),
					}
				: {
						label: MAC ? "Reveal in Finder" : "Show Folder",
						run: () =>
							void this.context
								.request("workspace.reveal", { city: city.key })
								.catch((error) => this.context.toast(String(error.message))),
					},
		];
		if (city.added)
			items.push({
				label: "Remove from HitchQuill",
				description: "Its chats and files stay where they are",
				run: () => void this.removeCity(city),
			});
		items.push(
			{ separator: true },
			{
				label: "Refresh",
				run: () => void this.load(true),
			},
		);
		return items;
	}

	// ------------------------------------------------------------ actions

	/** @param {Chat} chat */
	open(chat) {
		if (this.picked.size) {
			this.picked.clear();
			this.anchor = undefined;
		}
		this.activeFolder = { city: chat.city, id: chat.folderId };
		this.hooks.open(chat);
		this.render(true);
	}

	/** @param {Chat} chat @param {boolean} pinned */
	async pin(chat, pinned) {
		const result = await this.context.request("workspace.pin", {
			sessionId: chat.id,
			pinned,
		});
		if (this.data) this.data.pinned = result.pinned;
		this.render(true);
	}

	/** @param {Chat} chat */
	async fork(chat) {
		try {
			const result = await this.context.request("workspace.fork", {
				folder: chat.folder,
				sessionId: chat.id,
			});
			this.forksOpen.add(chat.id);
			this.saveState();
			await this.load();
			const made = this.chatById(result.sessionId);
			this.hooks.open(
				made ?? {
					...chat,
					id: result.sessionId,
					sessionId: result.sessionId,
					title: result.title,
					parentSessionId: chat.id,
				},
			);
			this.render(true);
		} catch (error) {
			this.context.toast(`Could not fork it: ${error.message}`);
		}
	}

	/** @param {Chat} chat */
	async showSummary(chat) {
		const result = await this.context.request("workspace.summary", {
			folder: chat.folder,
			sessionId: chat.id,
		});
		await this.context.prompt({
			kind: "choice",
			title: result.title || chat.title,
			prompt:
				result.summary ||
				"HitchQuill has not written a summary of this chat yet. It writes one as the chat goes on.",
			buttons: [],
			tone: "info",
		});
	}

	/** @param {Chat} chat */
	async exportChat(chat) {
		try {
			const result = await this.context.request("workspace.export", {
				folder: chat.folder,
				sessionId: chat.id,
			});
			const link = document.createElement("a");
			link.href = URL.createObjectURL(
				new Blob([result.content], { type: "text/markdown" }),
			);
			link.download = exportName(chat.title);
			link.click();
			setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
		} catch (error) {
			this.context.toast(`Could not export it: ${error.message}`);
		}
	}

	/** @param {Chat} chat */
	async copyDetails(chat) {
		const text = supportDetails(
			chat,
			this.cityOf(chat.city),
			this.context.info.version,
		);
		try {
			await navigator.clipboard.writeText(text);
			this.context.toast("Copied the chat's details (not its messages).");
		} catch {
			this.context.toast("Could not reach the clipboard.");
		}
	}

	/** @param {Chat} chat */
	async dismissFailure(chat) {
		await this.context.request("workspace.dismissFailure", {
			sessionIds: [chat.id],
		});
		chat.needsAction = false;
		this.render(true);
		void this.load();
	}

	/** @param {string[]} ids @param {string} city */
	async chooseFolder(ids, city) {
		const choices = folderChoices(this.data?.folders ?? [], city);
		const single = ids.length === 1 ? this.chatById(ids[0]) : undefined;
		const rows = [
			...(single?.folderId || ids.length > 1
				? [{ id: undefined, label: "Top level (no folder)", depth: 0 }]
				: []),
			...choices.filter((item) => item.id !== single?.folderId),
		];
		if (!rows.length) {
			this.context.toast("Make a folder first.");
			return;
		}
		const chosen = await this.context.menu({
			title:
				ids.length === 1
					? "Move chat to folder"
					: `Move ${ids.length} chats to folder`,
			placeholder: "Choose a folder",
			items: rows.map((row) => ({
				label: `${"  ".repeat(row.depth)}${row.label}`,
				icon: row.id ? "folder" : "list-flat",
			})),
		});
		if (typeof chosen !== "number") return;
		await this.moveChats(ids, city, rows[chosen].id);
	}

	/** @param {string[]} ids @param {string} city @param {string | undefined} folderId */
	async moveChats(ids, city, folderId) {
		const own = ids.filter((id) => this.chatById(id)?.city === city);
		if (own.length < ids.length)
			this.context.toast("A chat stays in its own project's folders.");
		if (!own.length) return;
		// Show it right away; the next list confirms it.
		for (const id of own) {
			const chat = this.chatById(id);
			if (chat) chat.folderId = folderId;
		}
		if (folderId) this.collapsed.delete(folderId);
		this.picked.clear();
		this.selectMode = false;
		this.render(true);
		try {
			const result = await this.context.request("workspace.moveChats", {
				city,
				sessionIds: own,
				...(folderId ? { folderId } : {}),
			});
			if (result.error) this.context.toast(result.error);
			else if (result.skipped)
				this.context.toast(
					`Could not move ${result.skipped} chat${result.skipped === 1 ? "" : "s"}.`,
				);
		} catch (error) {
			this.context.toast(`Could not move it: ${error.message}`);
		}
		await this.load();
	}

	/** @param {Folder} folder */
	async deleteFolder(folder) {
		const answer = await this.context.prompt({
			kind: "choice",
			title: `Delete folder “${folder.name}”?`,
			prompt:
				"Its subfolders go too. The chats in them stay, at the top level.",
			buttons: ["Delete Folder"],
			tone: "warning",
		});
		if (!answer || !("index" in answer) || answer.index !== 0) return;
		await this.context.request("workspace.deleteFolder", {
			city: folder.city,
			folderId: folder.id,
		});
		await this.load();
	}

	/** @param {City} city */
	async removeCity(city) {
		const answer = await this.context.prompt({
			kind: "choice",
			title: `Remove ${city.name} from HitchQuill?`,
			prompt:
				"It leaves the list. Its chats and files stay in the folder; add it again to see them.",
			buttons: ["Remove"],
			tone: "warning",
		});
		if (!answer || !("index" in answer) || answer.index !== 0) return;
		const result = await this.context.request("workspace.removeFolder", {
			city: city.key,
		});
		if (!result.removed && result.reason) this.context.toast(result.reason);
		await this.load(true);
	}

	/** @param {string} id */
	askToDelete(id) {
		this.confirming = id;
		this.refocusKey = `confirm:${id}`;
		this.render(true);
	}

	/** Several chats at once: one question, then each waits out its Undo. @param {string[]} ids */
	async deleteMany(ids) {
		if (!ids.length) return;
		const answer = await this.context.prompt({
			kind: "choice",
			title: `Delete ${ids.length} chat${ids.length === 1 ? "" : "s"}?`,
			prompt:
				"Side chats and forks made from them are deleted too. You can undo for 30 seconds.",
			buttons: ["Delete"],
			tone: "warning",
		});
		if (!answer || !("index" in answer) || answer.index !== 0) return;
		this.picked.clear();
		this.selectMode = false;
		for (const id of ids) this.deleteSoon(id);
	}

	/** Hides the chat and deletes it once its Undo has passed. @param {string} id */
	deleteSoon(id) {
		const chat = this.chatById(id);
		if (!chat || this.pendingDeletes.has(id)) return;
		this.confirming = undefined;
		this.hooks.deleting(chat);
		const timer = window.setTimeout(() => this.commitDelete(id), UNDO_MS);
		this.pendingDeletes.set(id, { chat, timer });
		this.drawUndo();
		this.render(true);
	}

	/** @param {string} id */
	commitDelete(id) {
		const pending = this.pendingDeletes.get(id);
		if (!pending) return;
		clearTimeout(pending.timer);
		this.pendingDeletes.delete(id);
		this.drawUndo();
		void this.context
			.request("workspace.delete", {
				folder: pending.chat.folder,
				sessionId: id,
			})
			.then(
				() => this.load(),
				(error) => {
					this.context.toast(`Could not delete it: ${error.message}`);
					this.render(true);
				},
			);
	}

	undoDeletes() {
		for (const { timer } of this.pendingDeletes.values()) clearTimeout(timer);
		this.pendingDeletes.clear();
		this.drawUndo();
		this.render(true);
	}

	drawUndo() {
		const count = this.pendingDeletes.size;
		this.undoBar.hidden = !count;
		this.undoBar.replaceChildren();
		if (!count) return;
		const only =
			count === 1 ? [...this.pendingDeletes.values()][0].chat : undefined;
		const undo = element("button", "t-btn t-ghost", "Undo");
		undo.type = "button";
		undo.addEventListener("click", () => this.undoDeletes());
		this.undoBar.append(
			element(
				"span",
				"ws-undo-text",
				only ? `Deleted “${only.title}”` : `Deleted ${count} chats`,
			),
			undo,
		);
	}

	// ------------------------------------------------------------ editing

	/**
	 * Folders are made and chats and folders renamed in place, like a file
	 * list: the row's name becomes a field. Enter saves, Esc cancels, leaving
	 * the field saves (or cancels a new folder left empty).
	 * @param {any} edit
	 */
	startEdit(edit) {
		if (!this.data) return;
		closePopover();
		this.confirming = undefined;
		const chat =
			edit.kind === "renameChat" ? this.chatById(edit.id) : undefined;
		if (edit.kind === "renameChat" && !chat) return;
		const folder =
			edit.kind === "renameFolder" ? this.folderById(edit.id) : undefined;
		if (edit.kind === "renameFolder" && !folder) return;
		const city = chat?.city ?? folder?.city ?? edit.city;
		// The row has to be on screen to edit it.
		if (edit.kind !== "renameChat") {
			this.groupBy = "city";
			this.query = "";
			this.search.value = "";
		}
		this.collapsed.delete(`city:${city}`);
		const byId = this.folderMap();
		const parentId =
			edit.kind === "newFolder"
				? edit.parentId
				: (folder?.parentId ?? chat?.folderId);
		for (
			let id = parentId, hops = 0;
			id && hops < 50;
			id = byId.get(id)?.parentId, hops++
		)
			this.collapsed.delete(id);
		if (chat) {
			this.expanded.add(
				chat.folderId ? `folder:${chat.folderId}` : `city:${chat.city}`,
			);
			this.expanded.add(`recent:${chat.city}`);
			this.collapsed.delete(`recent:${chat.city}`);
		}
		this.saveState();
		const original =
			edit.kind === "renameChat"
				? (chat?.title ?? "")
				: edit.kind === "renameFolder"
					? (folder?.name ?? "")
					: "";
		const value =
			edit.value ??
			(edit.kind === "newFolder"
				? newFolderName(this.data.folders, city, edit.parentId)
				: original);
		this.editing = {
			...edit,
			city,
			value,
			original,
			error: edit.error || "",
			selection: edit.error ? [value.length, value.length] : [0, value.length],
		};
		if (edit.kind === "newFolder")
			this.activeFolder = { city, id: edit.parentId };
		this.render(true);
	}

	/** @param {City | undefined} city @param {string | undefined} parentId */
	createFolder(city, parentId) {
		if (!city) return;
		this.startEdit({ kind: "newFolder", city: city.key, parentId });
	}

	editMatches(kind, id, city) {
		const edit = this.editing;
		if (!edit || edit.kind !== kind) return false;
		return kind === "newFolder"
			? edit.city === city && (edit.parentId || null) === (id || null)
			: edit.id === id;
	}

	cancelEdit() {
		const edit = this.editing;
		if (!edit) return;
		this.editing = null;
		this.refocusKey =
			edit.kind === "renameChat"
				? `chat:${edit.id}`
				: edit.kind === "renameFolder"
					? `folder:${edit.id}`
					: edit.parentId
						? `folder:${edit.parentId}`
						: `city:${edit.city}`;
		this.render(true);
	}

	async commitEdit() {
		const edit = this.editing;
		if (!edit || !this.data) return;
		const name = edit.value.trim();
		if (edit.kind === "newFolder" && !name) return this.cancelEdit();
		if (edit.kind !== "newFolder" && name === edit.original)
			return this.cancelEdit();
		const folders = this.data.folders;
		const error =
			edit.kind === "renameChat"
				? name
					? ""
					: "A chat title is required."
				: folderNameError(
						folders,
						name,
						edit.city,
						edit.kind === "newFolder"
							? edit.parentId
							: this.folderById(edit.id)?.parentId,
						edit.kind === "renameFolder" ? edit.id : undefined,
					);
		if (error) {
			edit.error = error;
			edit.selection = [edit.value.length, edit.value.length];
			this.render(true);
			return;
		}
		this.editing = null;
		try {
			if (edit.kind === "newFolder") {
				// Show it at once; the next list confirms it.
				const pending = {
					id: `pending-${Date.now()}`,
					name,
					city: edit.city,
					pending: true,
					...(edit.parentId ? { parentId: edit.parentId } : {}),
				};
				this.data.folders = [...folders, pending];
				this.render(true);
				const result = await this.context.request("workspace.createFolder", {
					city: edit.city,
					name,
					...(edit.parentId ? { parentId: edit.parentId } : {}),
				});
				if (result.error) {
					this.data.folders = this.data.folders.filter(
						(item) => item !== pending,
					);
					return this.startEdit({ ...edit, value: name, error: result.error });
				}
				this.refocusKey = `folder:${result.folder.id}`;
				if (edit.fileChats?.length)
					await this.moveChats(edit.fileChats, edit.city, result.folder.id);
			} else if (edit.kind === "renameFolder") {
				const folder = this.folderById(edit.id);
				if (folder) folder.name = name;
				this.refocusKey = `folder:${edit.id}`;
				this.render(true);
				const result = await this.context.request("workspace.renameFolder", {
					city: edit.city,
					folderId: edit.id,
					name,
				});
				if (result.error)
					return this.startEdit({ ...edit, value: name, error: result.error });
			} else {
				const chat = this.chatById(edit.id);
				if (!chat) return;
				const before = chat.title;
				chat.title = name;
				this.refocusKey = `chat:${edit.id}`;
				this.render(true);
				try {
					const result = await this.context.request("workspace.rename", {
						folder: chat.folder,
						sessionId: chat.id,
						title: name,
					});
					chat.title = result.title || name;
					this.hooks.renamed(chat, chat.title);
				} catch (failure) {
					chat.title = before;
					return this.startEdit({
						kind: "renameChat",
						id: edit.id,
						value: name,
						error: `Could not rename it: ${failure.message}`,
					});
				}
			}
		} catch (failure) {
			this.context.toast(String(failure.message ?? failure));
		}
		await this.load();
	}

	/** The field that takes a row's name while it is edited. @param {string} label */
	inlineEditor(label) {
		const edit = this.editing;
		const wrap = element("span", "inline-edit");
		const input = /** @type {HTMLInputElement} */ (
			element("input", "inline-input")
		);
		input.type = "text";
		input.value = edit.value;
		input.dataset.editInput = "true";
		input.spellcheck = false;
		input.autocomplete = "off";
		input.maxLength = 200;
		input.setAttribute("aria-label", label);
		const remember = () => {
			if (!this.editing) return;
			this.editing.value = input.value;
			this.editing.selection = [
				input.selectionStart ?? 0,
				input.selectionEnd ?? 0,
			];
		};
		input.addEventListener("input", () => {
			remember();
			if (this.editing?.error) {
				this.editing.error = "";
				input.removeAttribute("aria-invalid");
				wrap.querySelector(".inline-error")?.remove();
			}
		});
		input.addEventListener("keyup", remember);
		input.addEventListener("select", remember);
		input.addEventListener("keydown", (event) => {
			event.stopPropagation();
			if (event.key === "Enter") {
				event.preventDefault();
				remember();
				void this.commitEdit();
			} else if (event.key === "Escape") {
				event.preventDefault();
				this.cancelEdit();
			}
		});
		input.addEventListener("blur", () => {
			// A redraw replaces the field; that is not the person leaving it.
			if (this.rendering || !input.isConnected || !this.editing) return;
			remember();
			if (this.editing.error) this.cancelEdit();
			else void this.commitEdit();
		});
		for (const type of ["click", "dblclick", "pointerdown", "mousedown"])
			input.addEventListener(type, (event) => event.stopPropagation());
		wrap.addEventListener("dragstart", (event) => {
			event.preventDefault();
			event.stopPropagation();
		});
		wrap.append(input);
		if (edit.error) {
			input.setAttribute("aria-invalid", "true");
			const id = `inline-error-${Math.random().toString(36).slice(2, 8)}`;
			const message = element("span", "inline-error", edit.error);
			message.id = id;
			message.setAttribute("role", "alert");
			input.setAttribute("aria-describedby", id);
			wrap.append(message);
		}
		return wrap;
	}

	restoreEditor() {
		if (!this.editing) return;
		const input = /** @type {HTMLInputElement | null} */ (
			this.tree.querySelector("[data-edit-input]")
		);
		if (!input) return;
		input.focus({ preventScroll: true });
		const [start, end] = this.editing.selection || [0, input.value.length];
		input.setSelectionRange(start, end);
		input.scrollIntoView({ block: "nearest" });
	}

	/** The row a new folder is named in. @param {string} city @param {string} [parentId] */
	newFolderRow(city, parentId) {
		const byId = this.folderMap();
		const depth = parentId ? folderDepth(byId.get(parentId), byId) + 1 : 0;
		const row = element(
			"div",
			"row group-row folder-row editing new-folder-row",
		);
		if (depth) row.style.setProperty("--depth", String(depth));
		const main = element("span", "row-main section-toggle editing-main");
		main.insertAdjacentHTML(
			"beforeend",
			iconSvg("chevron-right", { size: "sm" }),
		);
		main.lastElementChild?.classList.add("chevron");
		main.append(
			this.inlineEditor(
				parentId
					? `Name the new folder inside ${byId.get(parentId)?.name || "this folder"}`
					: "Name the new folder",
			),
		);
		row.append(main);
		const wrapper = element("section", "chat-folder");
		wrapper.append(row);
		return wrapper;
	}

	// ------------------------------------------------------------ keyboard

	focusables() {
		return /** @type {HTMLElement[]} */ ([
			...this.tree.querySelectorAll(
				".row-main, .fork-toggle, .more-btn, .confirm button",
			),
		]);
	}

	/** ↑/↓ move between rows, Home/End jump, Delete asks, F2 renames,
	 * Shift+F10 or the menu key opens the row's menu, Shift+↑/↓ select.
	 * @param {KeyboardEvent} event */
	onKey(event) {
		const target = /** @type {HTMLElement} */ (event.target);
		if (!(target instanceof HTMLElement)) return;
		const list = this.focusables();
		const index = list.indexOf(target);
		const chatRow = /** @type {HTMLElement | null} */ (
			target.closest(".chat-row")
		);
		const focused = chatRow?.dataset.chatId;
		if (
			event.shiftKey &&
			focused &&
			target.classList.contains("row-main") &&
			(event.key === "ArrowDown" || event.key === "ArrowUp")
		) {
			const order = this.visibleIds();
			const next =
				order[order.indexOf(focused) + (event.key === "ArrowDown" ? 1 : -1)];
			event.preventDefault();
			if (!next) return;
			if (this.anchor === undefined || !this.picked.size) this.anchor = focused;
			this.picked.clear();
			const low = order.indexOf(this.anchor);
			const to = order.indexOf(next);
			for (const id of order.slice(Math.min(low, to), Math.max(low, to) + 1))
				this.picked.add(id);
			this.refocusKey = `chat:${next}`;
			this.render(true);
			return;
		}
		if (event.key === "Escape" && (this.selectMode || this.picked.size)) {
			event.preventDefault();
			event.stopPropagation();
			this.clearPicked();
			return;
		}
		if (
			(event.key === "Delete" || event.key === "Backspace") &&
			this.picked.size > 1 &&
			focused &&
			this.picked.has(focused)
		) {
			event.preventDefault();
			void this.deleteMany([...this.picked]);
			return;
		}
		if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
			if (index === -1) return;
			event.preventDefault();
			if (event.key === "ArrowUp" && index === 0) {
				this.search.focus();
				return;
			}
			const next =
				event.key === "Home"
					? 0
					: event.key === "End"
						? list.length - 1
						: Math.min(
								list.length - 1,
								Math.max(0, index + (event.key === "ArrowDown" ? 1 : -1)),
							);
			list[next]?.focus();
			return;
		}
		const row = /** @type {HTMLElement | null} */ (target.closest(".row"));
		if (!row || !target.classList.contains("row-main")) return;
		const chat = row.dataset.chatId
			? this.chatById(row.dataset.chatId)
			: undefined;
		const folder = row.dataset.folderId
			? this.folderById(row.dataset.folderId)
			: undefined;
		const city = row.dataset.cityKey
			? this.cityOf(row.dataset.cityKey)
			: undefined;
		if ((event.key === "Delete" || event.key === "Backspace") && chat) {
			event.preventDefault();
			this.askToDelete(chat.id);
		} else if (event.key === "Delete" && folder) {
			event.preventDefault();
			void this.deleteFolder(folder);
		} else if (event.key === "F2") {
			event.preventDefault();
			if (chat) this.startEdit({ kind: "renameChat", id: chat.id });
			else if (folder)
				this.startEdit({
					kind: "renameFolder",
					id: folder.id,
					city: folder.city,
				});
		} else if (
			event.key === "ContextMenu" ||
			(event.key === "F10" && event.shiftKey)
		) {
			event.preventDefault();
			const bounds = target.getBoundingClientRect();
			const at = { clientX: bounds.left + 24, clientY: bounds.bottom };
			if (chat) this.showMenu(at, this.chatMenu(chat));
			else if (folder) this.showMenu(at, this.folderMenu(folder));
			else if (city) this.showMenu(at, this.cityMenu(city));
		}
	}

	clearPicked() {
		if (!this.picked.size && !this.selectMode) return;
		this.picked.clear();
		this.selectMode = false;
		this.anchor = undefined;
		this.render(true);
	}

	/** @param {string} id */
	togglePicked(id) {
		if (this.picked.has(id)) this.picked.delete(id);
		else this.picked.add(id);
		this.anchor = id;
		this.render(true);
	}

	/** @param {string} id */
	pickRange(id) {
		const order = this.visibleIds();
		const from = order.indexOf(this.anchor ?? id);
		const to = order.indexOf(id);
		if (to === -1) return;
		const [low, high] =
			from === -1 ? [to, to] : [Math.min(from, to), Math.max(from, to)];
		for (const chat of order.slice(low, high + 1)) this.picked.add(chat);
		if (this.anchor === undefined) this.anchor = id;
		this.render(true);
	}

	/** The bar over the list while chats are picked. */
	drawSelectBar() {
		const count = this.picked.size;
		this.selectToggle.setAttribute("aria-pressed", String(this.selectMode));
		this.selectToggle.classList.toggle("on", this.selectMode);
		const show = this.selectMode || count > 0;
		this.selectBar.hidden = !show;
		this.selectBar.replaceChildren();
		if (!show) return;
		const label = element(
			"span",
			"select-count",
			count ? `${count} selected` : "Pick chats",
		);
		label.setAttribute("role", "status");
		const button = (text, title, onClick, className = "") => {
			const node = element("button", `select-act ${className}`.trim(), text);
			node.type = "button";
			node.title = title;
			node.addEventListener("click", onClick);
			return node;
		};
		const all = button("All", "Select every chat shown", () => {
			for (const id of this.visibleIds()) this.picked.add(id);
			this.render(true);
		});
		const cities = new Set(
			[...this.picked].map((id) => this.chatById(id)?.city).filter(Boolean),
		);
		const move = button(
			"Move…",
			cities.size > 1
				? "Pick chats of one project to move them into its folders"
				: "Move the selected chats to a folder",
			() => void this.chooseFolder([...this.picked], [...cities][0]),
		);
		const remove = button(
			"Delete",
			"Delete the selected chats",
			() => void this.deleteMany([...this.picked]),
			"danger",
		);
		move.disabled = count === 0 || cities.size !== 1;
		remove.disabled = count === 0;
		const done = button("Done", "Stop selecting (Esc)", () =>
			this.clearPicked(),
		);
		this.selectBar.append(label, all, move, remove, done);
	}

	// ------------------------------------------------------------ drag and drop

	/** @param {HTMLElement} target @param {string} city @param {string | undefined} folderId */
	dropTarget(target, city, folderId) {
		const accepts = (event) => {
			const types = [...(event.dataTransfer?.types ?? [])];
			return types.includes(CHAT_TYPE) || types.includes(FOLDER_TYPE);
		};
		target.addEventListener("dragover", (event) => {
			if (!accepts(event)) return;
			event.preventDefault();
			event.stopPropagation();
			const wrong = this.dragging && this.dragging.city !== city;
			event.dataTransfer.dropEffect = wrong ? "none" : "move";
			if (!wrong) target.classList.add("drop-target");
		});
		target.addEventListener("dragleave", (event) => {
			if (!target.contains(/** @type {Node} */ (event.relatedTarget)))
				target.classList.remove("drop-target");
		});
		target.addEventListener("drop", (event) => {
			target.classList.remove("drop-target");
			if (!accepts(event)) return;
			event.preventDefault();
			event.stopPropagation();
			const folder = event.dataTransfer.getData(FOLDER_TYPE);
			if (folder) {
				const dragged = this.folderById(folder);
				if (!dragged || folder === folderId) return;
				if (dragged.city !== city) {
					this.context.toast("A folder stays in its own project.");
					return;
				}
				void this.context
					.request("workspace.moveFolder", {
						city,
						folderId: folder,
						...(folderId ? { parentId: folderId } : {}),
					})
					.then((result) => {
						if (result.error) this.context.toast(result.error);
						return this.load();
					});
				return;
			}
			let ids = [];
			try {
				const many = JSON.parse(event.dataTransfer.getData(CHATS_TYPE) || "[]");
				if (Array.isArray(many))
					ids = many.filter((id) => typeof id === "string");
			} catch {}
			if (!ids.length) {
				const one = event.dataTransfer.getData(CHAT_TYPE);
				if (one) ids = [one];
			}
			if (ids.length) void this.moveChats(ids, city, folderId);
		});
	}

	endDrag() {
		this.dragging = undefined;
		for (const node of this.tree.querySelectorAll(".drop-target, .dragging"))
			node.classList.remove("drop-target", "dragging");
		if (this.pendingRender) {
			this.pendingRender = false;
			this.render(true);
		}
	}

	// ------------------------------------------------------------ render

	/** Redraws the list; unchanged data and state draw nothing. @param {boolean} [force] */
	render(force = false) {
		if (this.dragging) {
			this.pendingRender = true;
			return;
		}
		const data = this.data;
		const current = this.hooks.current();
		const signature = JSON.stringify([
			data,
			current.sessionId,
			this.query,
			this.groupBy,
			[...this.collapsed],
			[...this.forksOpen],
			[...this.expanded],
			[...this.picked],
			this.selectMode,
			this.editing,
			this.confirming,
			[...this.pendingDeletes.keys()],
			this.activeFolder,
			Math.floor(Date.now() / 60_000),
		]);
		if (!force && signature === this.signature) return;
		this.signature = signature;
		this.rendering = true;
		try {
			this.renderNow();
		} finally {
			this.rendering = false;
		}
		this.restoreEditor();
	}

	renderNow() {
		const data = this.data;
		if (!data) return;
		const focusKey =
			this.refocusKey ||
			(this.tree.contains(document.activeElement)
				? /** @type {HTMLElement} */ (document.activeElement)?.dataset?.focusKey
				: undefined);
		this.refocusKey = undefined;
		const scrollTop = this.sessions.scrollTop;
		const items = data.chats.filter(
			(chat) => !this.pendingDeletes.has(chat.id),
		);
		for (const id of [...this.picked])
			if (!items.some((chat) => chat.id === id)) this.picked.delete(id);
		if (this.confirming && !items.some((chat) => chat.id === this.confirming))
			this.confirming = undefined;
		this.now = Date.now();
		this.drawConnection(data);
		this.drawCount(items);
		this.drawGroupToggle();
		this.tree.replaceChildren();
		this.forkIndex = new Map();
		if (this.query.trim()) this.renderSearch(items);
		else {
			const pinned = data.pinned
				.map((id) => items.find((item) => item.id === id))
				.filter(Boolean);
			if (pinned.length) this.renderPinned(/** @type {Chat[]} */ (pinned));
			// Archived chats wait in their own fold at the end; one that needs
			// you stays in the list. Opening one leaves it where it is: it is
			// only read, not brought back.
			const archived = new Set(data.archived ?? []);
			const isArchived = (/** @type {Chat} */ item) =>
				archived.has(item.id) && !needsYou(item);
			const rest = items.filter(
				(item) => !data.pinned.includes(item.id) && !isArchived(item),
			);
			if (!items.length && !data.folders.length) this.renderEmpty();
			if (this.groupBy === "status") this.renderByStatus(rest);
			else this.renderByCity(rest);
			const put = items.filter(
				(item) => !data.pinned.includes(item.id) && isArchived(item),
			);
			if (put.length) this.renderArchived(put);
		}
		this.drawSelectBar();
		this.sessions.scrollTop = scrollTop;
		if (focusKey)
			/** @type {HTMLElement | null} */ (
				this.tree.querySelector(`[data-focus-key="${CSS.escape(focusKey)}"]`)
			)?.focus({ preventScroll: true });
	}

	/** Nothing while connected; one row at the top while the daemon is down. @param {ListData} data */
	drawConnection(data) {
		const state = data.connection || "connected";
		this.connection.replaceChildren();
		this.connection.dataset.state = state;
		if (state === "connected") {
			this.connection.className = "connection";
			return;
		}
		this.connection.className = "connection daemon-row";
		this.connection.insertAdjacentHTML(
			"afterbegin",
			iconSvg("warning", { size: "sm" }),
		);
		const detail = data.detail ? String(data.detail).replace(/\.$/, "") : "";
		const text = element("span", "daemon-text", "Agent daemon is not running");
		text.title = `The agent daemon is not running${detail ? ` (${detail})` : ""}. Retry to restart it; chats update once it reconnects.`;
		const retry = element("button", "t-btn", "Retry");
		retry.type = "button";
		retry.title = "Restart the agent daemon";
		retry.addEventListener("click", () => void this.restartDaemon());
		this.connection.append(text, retry);
	}

	/** The count beside "Chats": what waits on you. @param {Chat[]} items */
	drawCount(items) {
		const waiting = items.filter((item) => needsYou(item)).length;
		this.count.hidden = !waiting;
		this.count.textContent = waiting ? String(waiting) : "";
		this.count.classList.toggle("hot", waiting > 0);
		this.count.title = waiting
			? `${waiting} chat${waiting === 1 ? "" : "s"} waiting for you`
			: "";
	}

	drawGroupToggle() {
		this.headGroup.replaceChildren();
		if (this.query.trim()) return;
		const label = this.groupBy === "status" ? "status" : "city";
		const toggle = element("button", "group-toggle");
		toggle.type = "button";
		toggle.dataset.focusKey = "group-toggle";
		toggle.setAttribute("aria-haspopup", "menu");
		toggle.setAttribute("aria-label", `Group chats by ${label}`);
		toggle.title = "Group chats by city or status";
		const caret = element("span", "caret", "▾");
		caret.setAttribute("aria-hidden", "true");
		toggle.append(`Group: ${label} `, caret);
		toggle.addEventListener("click", (event) => {
			event.stopPropagation();
			showPopover(
				this.root,
				below(toggle),
				[
					["city", "City"],
					["status", "Status"],
				].map(([value, text]) => ({
					label: text,
					checked: this.groupBy === value,
					run: () => {
						this.groupBy = value;
						this.saveState();
						this.render(true);
					},
				})),
				{ label: "Group chats by", returnFocus: toggle },
			);
		});
		this.headGroup.append(toggle);
	}

	renderEmpty() {
		const empty = element("section", "empty");
		empty.append(
			element("h2", "", "No chats yet"),
			element(
				"p",
				"",
				"Start a chat to ask a question, draft something or look through your files. A chat can belong to a project or to none.",
			),
		);
		const actions = element("div", "empty-actions");
		const start = element("button", "t-btn t-primary", "New chat");
		start.type = "button";
		start.addEventListener("click", () => this.newChat());
		const inCloud = this.cloudHost()?.primary === true;
		const add = element(
			"button",
			"t-btn",
			inCloud ? "Add a repository" : "Add a project folder",
		);
		add.type = "button";
		// A folder is added with the computer's own folder picker.
		if (!inCloud && inBrowserTab()) {
			add.disabled = true;
			add.title = DESKTOP_ONLY;
		}
		add.addEventListener("click", () =>
			inCloud ? void this.addRepository() : void this.addFolder(),
		);
		actions.append(start, add);
		empty.append(actions);
		this.tree.append(empty);
	}

	/** @param {Chat[]} items */
	renderSearch(items) {
		const folderNames = new Map(
			(this.data?.folders ?? []).map((folder) => [folder.id, folder.name]),
		);
		const matches = searchChats(
			items,
			this.query,
			(chat) =>
				`${folderNames.get(chat.folderId) || ""} ${this.cityOf(chat.city)?.name || ""}`,
		).sort((a, b) => parseTime(b.activityAt) - parseTime(a.activityAt));
		const section = element("section", "section");
		section.append(
			this.groupHeader({
				key: "search",
				label: "Results",
				count: matches.length,
				collapsible: false,
			}).header,
		);
		if (!matches.length) {
			const empty = element("div", "search-empty");
			empty.append(element("p", "", `No chats match “${this.query.trim()}”.`));
			const clear = element("button", "t-btn t-ghost", "Clear search");
			clear.type = "button";
			clear.addEventListener("click", () => this.clearSearch());
			empty.append(clear);
			section.append(empty);
		} else
			this.appendLimited(section, matches, "search", (item) =>
				this.makeSession(item, { showFolder: true, showCity: "always" }),
			);
		this.tree.append(section);
	}

	/** Chats out of the list (archived by hand, or quiet for a week in
	 * From Slack or Scheduled tasks), newest first, folded by default.
	 * @param {Chat[]} chats */
	renderArchived(chats) {
		const section = element("section", "section archived-section");
		section.setAttribute("aria-label", "Archived");
		const key = "archived";
		// Folded unless the person opened it.
		const open = this.collapsed.has("archived:open");
		const { header } = this.groupHeader({
			key,
			label: "Archived",
			count: chats.length,
			icon: { name: "archive", className: "group-icon" },
			collapsible: false,
		});
		const toggle = element(
			"button",
			"t-btn t-ghost archived-toggle",
			open ? "Hide" : "Show",
		);
		toggle.type = "button";
		toggle.dataset.focusKey = "archived-toggle";
		toggle.setAttribute("aria-expanded", String(open));
		toggle.addEventListener("click", () => {
			if (open) this.collapsed.delete("archived:open");
			else this.collapsed.add("archived:open");
			this.saveState();
			this.refocusKey = "archived-toggle";
			this.render(true);
		});
		header.querySelector(".group-trail")?.append(toggle);
		section.append(header);
		if (open) {
			// Scrolls on its own past a few rows, so hundreds of archived
			// chats do not make the whole list (and its scrollbar) huge.
			const list = element("div", "archived-list");
			const before = this.archivedScroll ?? 0;
			list.addEventListener("scroll", () => {
				this.archivedScroll = list.scrollTop;
			});
			for (const item of [...chats].sort(
				(a, b) => parseTime(b.updatedAt) - parseTime(a.updatedAt),
			))
				list.append(this.makeSession(item, { showCity: "always" }));
			section.append(list);
			requestAnimationFrame(() => {
				list.scrollTop = before;
			});
		}
		this.tree.append(section);
	}

	/** @param {Chat} chat @param {boolean} archived */
	async archive(chat, archived) {
		await this.context.request("workspace.archive", {
			sessionId: chat.id,
			sessionIds: [chat.id],
			archived,
		});
		if (this.data) {
			const rest = (this.data.archived ?? []).filter((id) => id !== chat.id);
			this.data.archived = archived ? [...rest, chat.id] : rest;
		}
		this.render(true);
	}

	/** @param {Chat[]} pinned */
	renderPinned(pinned) {
		const section = element("section", "section pinned-section");
		section.setAttribute("aria-label", "Pinned");
		section.append(
			this.groupHeader({
				key: "pinned",
				label: "Pinned",
				count: pinned.length,
				icon: { name: "pin", className: "pin-icon" },
			}).header,
		);
		if (!this.collapsed.has("pinned"))
			for (const item of pinned)
				section.append(this.makeSession(item, { showCity: "always" }));
		this.tree.append(section);
	}

	/** "Waiting for you": what is blocked on you, from every city, first. @param {Chat[]} items */
	renderWaiting(items) {
		const waiting = items.filter((item) => needsYou(item));
		if (!waiting.length) return new Set();
		const section = element("section", "section waiting");
		section.setAttribute("aria-label", "Waiting for you");
		section.append(
			this.groupHeader({
				key: "waiting",
				label: "Waiting for you",
				count: waiting.length,
				className: "am",
				collapsible: false,
			}).header,
		);
		for (const item of waiting.sort(
			(a, b) => parseTime(b.activityAt) - parseTime(a.activityAt),
		))
			section.append(this.makeSession(item, { showCity: "always" }));
		this.tree.append(section);
		return new Set(waiting);
	}

	/** @param {Chat[]} items */
	renderByStatus(items) {
		for (const [key, label, list] of statusGroups(items)) {
			const section = element("section", "section");
			const { header, collapsed } = this.groupHeader({
				key: `status:${key}`,
				label,
				count: list.length,
				className: key === "waiting" ? "am" : "",
			});
			section.append(header);
			if (!collapsed) {
				const children = element("div", "group-children");
				children.setAttribute("role", "list");
				this.appendLimited(
					children,
					list.sort(
						(a, b) => parseTime(b.activityAt) - parseTime(a.activityAt),
					),
					`status:${key}`,
					(item) => this.makeSession(item, { showCity: "always" }),
				);
				section.append(children);
			}
			this.tree.append(section);
		}
	}

	/** Every city: what waits on you first, then each city with its folders. @param {Chat[]} items */
	renderByCity(items) {
		const data = /** @type {ListData} */ (this.data);
		const waiting = this.renderWaiting(items);
		for (const city of orderCities(data.cities, items)) {
			const own = items.filter(
				(item) => item.city === city.key && !waiting.has(item),
			);
			this.renderCity(city, own, waiting, items);
		}
	}

	/** A city's heading: its colour, name, count, attention and New chat.
	 * @param {City} city @param {number} count @param {number} attention */
	cityHeader(city, count, attention) {
		const { header, trail, collapsed } = this.groupHeader({
			key: `city:${city.key}`,
			label: city.name,
			count,
			className: "city-row",
			ariaLabel: `${city.name}${city.personal ? ", chats with no project" : ""}, ${count} chat${count === 1 ? "" : "s"}${attention ? `, ${attention} waiting for you` : ""}`,
			focusKey: `city:${city.key}`,
		});
		header.dataset.cityKey = city.key;
		header.style.setProperty("--city", city.accent || "var(--t-accent)");
		header.title = city.personal
			? "Chats that belong to no project"
			: city.folder;
		const dot = element("span", "city-dot");
		dot.setAttribute("aria-hidden", "true");
		header.querySelector(".chevron")?.after(dot);
		if (attention) {
			const badge = element("span", "ws-city-attention", String(attention));
			badge.title = `${attention} waiting for you`;
			trail.append(badge);
		}
		// With several places (the cloud workspace, computers), each city says
		// where its chats run.
		const place = /** @type {any} */ (city).environmentName;
		const offline = Boolean(/** @type {any} */ (city).offline);
		if (place && (offline || (pageHosts()?.hosts.length ?? 0) > 1)) {
			const where = element(
				"span",
				offline ? "city-tag city-place city-offline" : "city-tag city-place",
				/** @type {any} */ (city).environment === "cloud"
					? "Cloud"
					: place === "This computer"
						? place
						: `💻 ${place}`,
			);
			where.title = offline
				? "This computer is off. Its chats show from the copy on the server, read-only."
				: /** @type {any} */ (city).environment === "cloud"
					? "Runs on the team server, with your computer off too"
					: place === "This computer"
						? "Runs on this computer"
						: `Runs on your computer “${place}” (its name in System Settings)`;
			trail.append(where);
		}
		if (city.personal) trail.append(element("span", "city-tag", "No project"));
		else if (city.locked) trail.append(element("span", "city-tag", "Locked"));
		else if (!city.live && count)
			trail.append(element("span", "city-tag", "Not running"));
		const add = element("button", "t-icon-btn city-new");
		add.type = "button";
		add.title = city.personal
			? "New chat in Personal (no project)"
			: `New chat in ${city.name}`;
		add.setAttribute("aria-label", add.title);
		add.dataset.focusKey = `city-new:${city.key}`;
		add.innerHTML = iconSvg("plus", { size: "sm" });
		add.addEventListener("click", (event) => {
			event.stopPropagation();
			this.newChat(city);
		});
		trail.append(add);
		header.addEventListener("contextmenu", (event) => {
			event.preventDefault();
			event.stopPropagation();
			this.showMenu(event, this.cityMenu(city));
		});
		this.dropTarget(header, city.key, undefined);
		return { header, collapsed };
	}

	/**
	 * @param {City} city @param {Chat[]} own its chats not waiting on you
	 * @param {Set<Chat>} waiting @param {Chat[]} all
	 */
	renderCity(city, own, waiting, all) {
		const data = /** @type {ListData} */ (this.data);
		const folders = data.folders.filter((folder) => folder.city === city.key);
		const section = element("section", "section city-section");
		const { header, collapsed } = this.cityHeader(
			city,
			own.length,
			waitingIn(all, city.key),
		);
		section.append(header);
		this.tree.append(section);
		if (collapsed) return;
		if (folders.length || this.editMatches("newFolder", undefined, city.key)) {
			this.renderFolders(city, own, waiting, folders);
			return;
		}
		const { index, nested } = nestForks(own, waiting);
		for (const [key, list] of index) this.forkIndex.set(key, list);
		const shown = own
			.filter((item) => !nested.has(item))
			.sort((a, b) => parseTime(b.activityAt) - parseTime(a.activityAt));
		const children = element("div", "group-children");
		children.setAttribute("role", "list");
		this.dropTarget(children, city.key, undefined);
		if (shown.length)
			this.appendLimited(
				children,
				shown,
				`city:${city.key}`,
				(item) => this.makeSession(item),
				CITY_LIMIT,
			);
		else
			children.append(
				element(
					"p",
					"folder-empty city-empty",
					city.locked
						? "Its chats show while its HitchQuill runs"
						: waitingIn(all, city.key)
							? "Its other chats wait for you at the top"
							: "No chats yet",
				),
			);
		if (city.more)
			children.append(
				element(
					"p",
					"folder-empty city-empty",
					"Older chats open from Library › History.",
				),
			);
		section.append(children);
	}

	/**
	 * A city with folders: the folders (nested), then its unfiled chats.
	 * @param {City} city @param {Chat[]} own @param {Set<Chat>} waiting @param {Folder[]} folders
	 */
	renderFolders(city, own, waiting, folders) {
		const byId = new Map(folders.map((folder) => [folder.id, folder]));
		const contents = new Map(folders.map((folder) => [folder.id, []]));
		const unfiled = [];
		const { index, nested } = nestForks(own, waiting);
		for (const [key, list] of index) this.forkIndex.set(key, list);
		for (const item of own.sort(
			(a, b) => parseTime(b.activityAt) - parseTime(a.activityAt),
		)) {
			if (nested.has(item)) continue;
			(contents.get(item.folderId) || unfiled).push(item);
		}
		const rendered = new Set();
		const renderFolder = (folder) => {
			if (rendered.has(folder.id)) return null;
			rendered.add(folder.id);
			const depth = folderDepth(folder, byId);
			const wrapper = element("section", "chat-folder");
			const count = countInFolder(folders, own, folder.id);
			// Chats from Slack are archived as they come (workspace.ts
			// AUTO_ARCHIVE_FOLDERS), so their folder has nothing to show: it
			// stays out of the list until a chat of it is pinned or moved.
			if (
				count === 0 &&
				!folder.parentId &&
				folder.name.trim() === "From Slack" &&
				!folders.some((child) => child.parentId === folder.id)
			)
				return null;
			const { header, collapsed } = this.groupHeader({
				key: folder.id,
				label: folder.name,
				count,
				depth,
				ariaLabel: `Folder ${folder.name}, ${count} chat${count === 1 ? "" : "s"}`,
				icon: {
					name: this.collapsed.has(folder.id) ? "folder" : "folder-open",
					className: "folder-icon",
				},
				focusKey: `folder:${folder.id}`,
				className: `folder-row${this.activeFolder?.id === folder.id ? " folder-active" : ""}${folder.pending ? " pending" : ""}`,
				onToggle: () => {
					this.activeFolder = { city: city.key, id: folder.id };
				},
				editor: this.editMatches("renameFolder", folder.id)
					? this.inlineEditor(`Rename folder ${folder.name}`)
					: undefined,
			});
			header.dataset.folderId = folder.id;
			header.dataset.city = city.key;
			if (!folder.pending) {
				header.draggable = true;
				header.addEventListener("dragstart", (event) => {
					this.dragging = { kind: "folder", id: folder.id, city: city.key };
					header.classList.add("dragging");
					event.dataTransfer.effectAllowed = "move";
					event.dataTransfer.setData(FOLDER_TYPE, folder.id);
					event.dataTransfer.setData("text/plain", folder.name);
				});
				header.addEventListener("dragend", () => this.endDrag());
				header.addEventListener("contextmenu", (event) => {
					event.preventDefault();
					event.stopPropagation();
					this.activeFolder = { city: city.key, id: folder.id };
					this.showMenu(event, this.folderMenu(folder));
				});
				this.dropTarget(header, city.key, folder.id);
			}
			wrapper.append(header);
			if (!collapsed) {
				const children = element("div", "folder-children");
				children.setAttribute("role", "list");
				this.dropTarget(children, city.key, folder.id);
				if (this.editMatches("newFolder", folder.id, city.key))
					children.append(this.newFolderRow(city.key, folder.id));
				for (const child of folders)
					if (child.parentId === folder.id) {
						const node = renderFolder(child);
						if (node) children.append(node);
					}
				// A folder's chats scroll inside it, so a big one never pushes
				// the rest off screen.
				const chats = element("div", "folder-chats");
				this.appendLimited(
					chats,
					contents.get(folder.id) || [],
					`folder:${folder.id}`,
					(item) =>
						this.makeSession(item, {
							parentFolderId: folder.id,
							depth: depth + 1,
						}),
					Number.POSITIVE_INFINITY,
				);
				if (chats.childElementCount) children.append(chats);
				if (!children.childElementCount) {
					const empty = element(
						"p",
						"folder-empty",
						"Drag chats here to file them.",
					);
					empty.style.setProperty("--depth", String(depth + 1));
					children.append(empty);
				}
				wrapper.append(children);
			} else {
				const mark = (id) => {
					for (const child of folders)
						if (child.parentId === id && !rendered.has(child.id)) {
							rendered.add(child.id);
							mark(child.id);
						}
				};
				mark(folder.id);
			}
			return wrapper;
		};
		if (this.editMatches("newFolder", undefined, city.key))
			this.tree.append(this.newFolderRow(city.key));
		const top = folders.filter(
			(folder) => !folder.parentId || !byId.has(folder.parentId),
		);
		for (const folder of top) {
			const node = renderFolder(folder);
			if (node) this.tree.append(node);
		}
		for (const folder of folders) {
			const node = renderFolder(folder);
			if (node) this.tree.append(node);
		}
		// The city's unfiled chats sit straight under its folders, with no
		// heading of their own. Dropping here moves a chat to the top level.
		const key = `recent:${city.key}`;
		const children = element(
			"div",
			`group-children unfiled-chats${this.activeFolder?.city === city.key && this.activeFolder.id ? "" : " root-active"}`,
		);
		children.setAttribute("role", "list");
		children.title = "Drop a chat or folder here to move it to the top level";
		this.dropTarget(children, city.key, undefined);
		this.appendLimited(
			children,
			unfiled,
			key,
			(item) => this.makeSession(item),
			RECENT_LIMIT,
		);
		if (unfiled.length) this.tree.append(children);
	}

	iconButton(name, label, onClick) {
		const button = element("button", "t-icon-btn");
		button.type = "button";
		button.innerHTML = iconSvg(name, { size: "sm" });
		button.setAttribute("aria-label", label);
		button.title = label;
		button.addEventListener("click", (event) => {
			event.stopPropagation();
			onClick(event);
		});
		return button;
	}

	/**
	 * A group heading: "Waiting for you 2", a city, a folder.
	 * @param {{ key: string, label: string, count?: number, icon?: { name: string, className?: string },
	 *   className?: string, collapsible?: boolean, ariaLabel?: string, depth?: number,
	 *   focusKey?: string, onToggle?: () => void, editor?: HTMLElement }} options
	 */
	groupHeader({
		key,
		label,
		count,
		icon,
		className = "",
		collapsible = true,
		ariaLabel,
		depth = 0,
		focusKey = `group:${key}`,
		onToggle,
		editor,
	}) {
		const header = element("div", `row group-row ${className}`.trim());
		header.setAttribute("role", "heading");
		header.setAttribute("aria-level", String(Math.min(6, 2 + depth)));
		if (depth) header.style.setProperty("--depth", String(depth));
		const collapsed = collapsible && this.collapsed.has(key);
		const main = element(
			collapsible && !editor ? "button" : "span",
			collapsible ? "row-main section-toggle" : "group-label",
		);
		if (collapsible) {
			main.dataset.focusKey = focusKey;
			main.insertAdjacentHTML(
				"beforeend",
				iconSvg(collapsed ? "chevron-right" : "chevron-down", { size: "sm" }),
			);
			main.lastElementChild?.classList.add("chevron");
		}
		if (editor) main.classList.add("editing-main");
		else if (collapsible) {
			/** @type {HTMLButtonElement} */ (main).type = "button";
			main.setAttribute("aria-expanded", String(!collapsed));
			main.addEventListener("click", () => {
				if (this.collapsed.has(key)) this.collapsed.delete(key);
				else this.collapsed.add(key);
				this.saveState();
				this.refocusKey = focusKey;
				onToggle?.();
				this.render(true);
			});
		}
		if (icon) {
			main.insertAdjacentHTML("beforeend", iconSvg(icon.name, { size: "sm" }));
			main.lastElementChild?.classList.add(icon.className || "group-icon");
		}
		main.append(editor || element("span", "group-name", label));
		if (count !== undefined) main.append(element("span", "n", String(count)));
		if (ariaLabel) main.setAttribute("aria-label", ariaLabel);
		const trail = element("span", "group-trail");
		header.append(main, trail);
		return { header, trail, collapsed };
	}

	/** @param {HTMLElement} container @param {Chat[]} items @param {string} key */
	appendLimited(container, items, key, render, limit = SHOW_LIMIT) {
		const expanded = this.expanded.has(key);
		const shown = expanded ? items : items.slice(0, limit);
		for (const item of shown) container.append(render(item));
		const hidden = items.length - shown.length;
		if (hidden > 0 || (expanded && items.length > limit)) {
			const more = element(
				"button",
				"more-btn",
				hidden > 0 ? `Show ${hidden} more` : "Show fewer",
			);
			more.type = "button";
			more.dataset.focusKey = `more:${key}`;
			more.addEventListener("click", () => {
				if (this.expanded.has(key)) this.expanded.delete(key);
				else this.expanded.add(key);
				this.refocusKey = `more:${key}`;
				this.render(true);
			});
			container.append(more);
		}
	}

	/** Every fork below a chat, however deep. @param {Chat} item */
	allForks(item, seen = new Set()) {
		const out = [];
		for (const fork of this.forkIndex.get(item.sessionId || item.id) || []) {
			const key = fork.sessionId || fork.id;
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(fork, ...this.allForks(fork, seen));
		}
		return out;
	}

	/** A chat row; forks made from it sit under it behind a fold.
	 * @param {Chat} item @param {any} [options] */
	makeSession(item, options = {}) {
		const row = this.makeSessionRow(item, options);
		const forks =
			(options.depth || 0) > 8
				? []
				: this.forkIndex.get(item.sessionId || item.id) || [];
		if (!forks.length || options.showCity === "always") return row;
		const every = this.allForks(item);
		const id = item.sessionId || item.id;
		const current = this.hooks.current().sessionId;
		const open =
			this.forksOpen.has(id) || every.some((fork) => fork.id === current);
		const toggle = element("button", "fork-toggle");
		toggle.type = "button";
		toggle.dataset.focusKey = `forks:${item.id}`;
		toggle.innerHTML = iconSvg("fork", { size: "sm" });
		toggle.append(element("span", "fork-count", String(every.length)));
		toggle.insertAdjacentHTML(
			"beforeend",
			iconSvg(open ? "chevron-down" : "chevron-right", { size: "sm" }),
		);
		const label = `${every.length} fork${every.length === 1 ? "" : "s"} of ${item.title}`;
		toggle.title = open ? `Hide ${label}` : `Show ${label}`;
		toggle.setAttribute("aria-label", toggle.title);
		toggle.setAttribute("aria-expanded", String(open));
		toggle.addEventListener("click", (event) => {
			event.stopPropagation();
			if (this.forksOpen.has(id)) this.forksOpen.delete(id);
			else this.forksOpen.add(id);
			this.saveState();
			this.refocusKey = `forks:${item.id}`;
			this.render(true);
		});
		row.append(toggle);
		row.classList.add("has-forks");
		const group = element("div", "fork-group");
		group.dataset.chatId = `fork-group:${item.id}`;
		group.append(row);
		if (open) {
			const nested = element("div", "fork-children");
			nested.setAttribute("role", "list");
			for (const fork of forks)
				nested.append(
					this.makeSession(fork, {
						...options,
						depth: (options.depth || 0) + 1,
						fork: true,
					}),
				);
			group.append(nested);
		}
		return group;
	}

	/** @param {Chat} item @param {any} options */
	makeSessionRow(
		item,
		{ fork, parentFolderId, showFolder, showCity, depth = 0 } = {},
	) {
		const now = this.now ?? Date.now();
		const current = this.hooks.current().sessionId;
		const row = element("div", "row chat-row");
		row.setAttribute("role", "listitem");
		row.dataset.chatId = item.id;
		if (parentFolderId) row.dataset.parentFolderId = parentFolderId;
		row.classList.toggle("open", item.id === current);
		row.classList.toggle("selected", item.id === current);
		row.classList.toggle("fork-row", Boolean(fork));
		if (depth) row.style.setProperty("--depth", String(depth));
		const picked = this.picked.has(item.id);
		row.classList.toggle("picked", picked);
		row.draggable = true;
		row.addEventListener("dragstart", (event) => {
			this.dragging = { kind: "chat", id: item.id, city: item.city };
			row.classList.add("dragging");
			event.dataTransfer.effectAllowed = "copyMove";
			event.dataTransfer.setData(CHAT_TYPE, item.id);
			event.dataTransfer.setData("text/plain", item.title);
			if (this.picked.size > 1 && this.picked.has(item.id))
				event.dataTransfer.setData(
					CHATS_TYPE,
					JSON.stringify([...this.picked]),
				);
		});
		row.addEventListener("dragend", () => this.endDrag());
		row.addEventListener("contextmenu", (event) => {
			event.preventDefault();
			event.stopPropagation();
			this.activeFolder = { city: item.city, id: item.folderId };
			this.showMenu(event, this.chatMenu(item));
		});

		if (this.confirming === item.id) {
			row.classList.add("confirming");
			const confirm = element("div", "confirm");
			confirm.setAttribute("role", "group");
			confirm.setAttribute("aria-label", `Delete ${item.title}?`);
			const madeFromIt = (this.data?.chats ?? []).filter(
				(other) => other.parentSessionId === item.id,
			).length;
			const question = element(
				"span",
				"confirm-text",
				madeFromIt > 0
					? `Delete “${item.title}” and the ${madeFromIt} chat${madeFromIt === 1 ? "" : "s"} made from it?`
					: `Delete “${item.title}”?`,
			);
			const yes = element("button", "t-btn danger", "Delete");
			yes.type = "button";
			yes.dataset.focusKey = `confirm:${item.id}`;
			yes.addEventListener("click", () => this.deleteSoon(item.id));
			const no = element("button", "t-btn t-ghost", "Cancel");
			no.type = "button";
			const cancel = () => {
				this.confirming = undefined;
				this.refocusKey = `chat:${item.id}`;
				this.render(true);
			};
			no.addEventListener("click", cancel);
			confirm.addEventListener("keydown", (event) => {
				if (event.key === "Escape") {
					event.stopPropagation();
					cancel();
				}
			});
			confirm.append(question, yes, no);
			row.append(confirm);
			return row;
		}

		const renaming = this.editMatches("renameChat", item.id);
		const open = element(renaming ? "div" : "button", "row-main");
		if (!renaming) /** @type {HTMLButtonElement} */ (open).type = "button";
		else open.classList.add("editing-main");
		open.dataset.focusKey = `chat:${item.id}`;
		const dot = element("span", "t-dot");
		dot.dataset.state = dotState(item);
		dot.setAttribute("aria-hidden", "true");
		if (this.selectMode || this.picked.size) {
			open.setAttribute("aria-pressed", String(picked));
			dot.classList.add("pick-box");
			dot.textContent = picked ? "✓" : "";
		}
		const copy = element("span", "row-text");
		copy.append(
			renaming
				? this.inlineEditor(`Rename ${item.title}`)
				: element("span", "row-title", item.title),
		);
		if (this.data?.pinned.includes(item.id)) {
			row.classList.add("pinned");
			copy.firstElementChild?.insertAdjacentHTML(
				"afterbegin",
				iconSvg("pin", { size: "sm" }),
			);
			copy.firstElementChild?.firstElementChild?.classList.add("pin-mark");
		}
		const phase = chatPhase(item);
		const moved = /** @type {any} */ (item).movedTo;
		let sub = moved
			? `Continued in ${moved.name}`
			: chatSubline(item).replace(/^Approve: /, "Approve ");
		if (!sub && phase === "draft") sub = "Not started yet";
		let previewLine = false;
		if (!sub && item.preview) {
			sub = item.preview;
			previewLine = true;
		}
		if (showFolder) {
			const folderName = item.folderId
				? this.folderById(item.folderId)?.name
				: undefined;
			sub = [folderName, sub].filter(Boolean).join(" · ");
		}
		// Outside its city's own group, a chat says which city it is in.
		const city = showCity === "always" ? this.cityOf(item.city) : undefined;
		if (city) {
			const tag = element("span", "city-mark", city.name);
			tag.title = city.personal ? "No project" : `In ${city.name}`;
			tag.style.setProperty("--city", city.accent || "var(--t-accent)");
			copy.classList.add("with-city");
			copy.prepend(tag);
		}
		if (sub) {
			const line = element("span", "row-sub", sub);
			if (previewLine) line.classList.add("preview");
			if (needsYou(item) && phase !== "failed") line.classList.add("attn");
			else if (phase === "failed") line.classList.add("fail");
			line.title = sub;
			copy.append(line);
		}
		const meta = element("span", "row-meta");
		const time = element("time", "", chatTime(item, now));
		const at = parseTime(item.activityAt || item.updatedAt || item.createdAt);
		if (Number.isFinite(at)) {
			time.dateTime = new Date(at).toISOString();
			time.title = formatRelativeLong(at, now);
		}
		meta.append(time);
		open.append(dot, copy, meta);
		const where = this.cityOf(item.city);
		open.title = [
			item.title,
			sub,
			where && !where.personal ? where.name : "",
			item.folder && where && !where.personal && item.folder !== where.folder
				? `Worktree ${basename(item.folder)}`
				: "",
		]
			.filter(Boolean)
			.join(" · ");
		open.setAttribute(
			"aria-label",
			[
				item.title,
				phaseLabel(item),
				sub,
				where ? (where.personal ? "No project" : `In ${where.name}`) : "",
				item.id === current ? "Open" : "",
				item.model ? modelDisplayName(item.model) : "",
			]
				.filter(Boolean)
				.join(". "),
		);
		open.addEventListener("click", (event) => {
			if (renaming) return;
			if (event.shiftKey) {
				event.preventDefault();
				this.pickRange(item.id);
				return;
			}
			if (event.metaKey || event.ctrlKey || this.selectMode) {
				event.preventDefault();
				this.togglePicked(item.id);
				return;
			}
			this.open(item);
		});
		open.addEventListener("focus", () => {
			this.activeFolder = { city: item.city, id: item.folderId };
		});
		row.append(open);
		return row;
	}

	/** The list's chat for a session, to open one named elsewhere. @param {string} sessionId */
	find(sessionId) {
		return this.chatById(sessionId);
	}

	/** Shows a chat as open (after New or a chat opened elsewhere). */
	refresh() {
		this.render(true);
	}

	isRunning(sessionId) {
		const chat = this.chatById(sessionId);
		return chat ? isRunning(chat) : false;
	}
}
