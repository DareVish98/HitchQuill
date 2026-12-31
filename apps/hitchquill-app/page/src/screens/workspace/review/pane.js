// The review pane beside a chat: Made for you, Changes (tickets and merge
// requests with their pipelines, the files changed and their diffs, the
// sub-agents and background processes, the branch), Plan, Files, Terminal,
// Browser and Details, as HitchQuill Code's Review panel has them. Hidden
// until a chat is open. It reads `review.snapshot` when the chat changes, when
// the chat's run moves, when the host says something it reads changed, and
// every few seconds while anything is still going.
import { createCiGraph } from "@media/ci-graph-ui.mjs";
import { shown } from "../../../shown.js";
import { defaultBrowserUrl, openInBrowser } from "./browser.js";
import { changesPanel, placeCiTip } from "./changes.js";
import {
	openChangesSheet,
	openJiraSheet,
	openPipelineSheet,
} from "./sheets.js";
import { reviewSheets } from "./styles.js";
import {
	browserPanel,
	detailsPanel,
	filesPanel,
	identityHeader,
	inBrowserTab,
	madePanel,
	planPanel,
	renderTabs,
	terminalPanel,
} from "./tabs.js";
import { el } from "./ui.js";

/** @typedef {import("../../../context.js").ScreenContext} ScreenContext */

/** Whether `url` names this machine (only the computer can reach it). */
function isLocalAddress(/** @type {string} */ url) {
	try {
		const host = new URL(url).hostname;
		return (
			host === "localhost" ||
			host.endsWith(".localhost") ||
			host === "127.0.0.1" ||
			host === "[::1]" ||
			host === "0.0.0.0"
		);
	} catch {
		return true;
	}
}

const SAVED = "hq.review";
/** Side by side needs room: below this width the diff stays one column. */
const SPLIT_MIN_WIDTH = 560;

function saved() {
	try {
		return JSON.parse(localStorage.getItem(SAVED) ?? "{}") ?? {};
	} catch {
		return {};
	}
}

export class ReviewPane {
	/** @param {HTMLElement} root @param {ScreenContext} context */
	constructor(root, context) {
		this.root = root;
		this.context = context;
		root.hidden = true;
		root.classList.add("rv-host");
		this.shadow = root.shadowRoot ?? root.attachShadow({ mode: "open" });
		this.shadow.adoptedStyleSheets = reviewSheets();
		this.main = el("main");
		this.main.id = "review";
		this.main.setAttribute("aria-label", "Review");
		this.main.setAttribute("aria-live", "polite");
		this.shadow.replaceChildren(this.main);
		const memory = saved();
		/** Everything the drawing keeps between redraws. */
		this.state = {
			tab: typeof memory.tab === "string" ? memory.tab : "changes",
			diffMode: memory.diffMode === "split" ? "split" : "unified",
			wide: false,
			scope: "last turn",
			/** The file whose diff is open: null none, a path that one. */
			openPath: /** @type {string | null | undefined} */ (null),
			revealOpened: false,
			changesListScroll: 0,
			filesFoldOpen: false,
			mergeRequestsOpen: true,
			mergeRequestsAll: false,
			jiraTicketsOpen: true,
			openWorkerId: /** @type {string | undefined} */ (undefined),
			workerGroupClosed: new Set(),
			openProcesses: new Set(),
			processOutput: new Map(),
			workerOutput: new Map(),
			publishing: new Set(),
			/** Made for you groups showing every row, by kind. */
			madeGroupsOpen: new Set(),
			asking: /** @type {string | undefined} */ (undefined),
			askTakeDown: false,
			askFocus: false,
			scopeMenuOpen: false,
			ciTipKey: /** @type {string | undefined} */ (undefined),
			ciTipOpen: /** @type {HTMLElement | undefined} */ (undefined),
			ciScroll: { left: 0, cols: {} },
			pointer: /** @type {{ x: number, y: number } | undefined} */ (undefined),
		};
		/** @type {any} */
		this.snapshot = undefined;
		/** The last reading of chats opened lately, by chat: shown at once when
		 * one is opened again, and read afresh behind it.
		 * @type {Map<string, { snapshot: any, text: string }>} */
		this.readings = new Map();
		/** @type {{ folder?: string, sessionId?: string }} */
		this.chat = {};
		this.error = "";
		/** Diffs read from Git, by path. */
		this.diffs = new Map();
		/** Each chat's "Review changes" choices. */
		this.changesState = new Map();
		/** @type {{ scrim: HTMLElement, draw: () => void } | undefined} */
		this.sheet = undefined;
		this.generation = 0;
		this.loading = false;
		this.snapshotText = "";
		this.drawnAt = 0;
		this.again = false;
		this.pointerDown = false;
		this.redrawQueued = false;
		this.timer = 0;
		this.refreshSoon = 0;
		const { ciGraph } = createCiGraph({ act: (action) => this.act(action) });
		this.ciGraph = ciGraph;
		this.listen();
	}

	listen() {
		/** @type {Array<() => void>} */
		const off = [];
		const on = (target, type, listener, options) => {
			target.addEventListener(type, listener, options);
			off.push(() => target.removeEventListener(type, listener, options));
		};
		// A redraw between a button's press and release drops the click.
		on(
			this.shadow,
			"pointerdown",
			(event) => {
				if (event.target instanceof Element && event.target.closest("button"))
					this.pointerDown = true;
			},
			true,
		);
		const release = () => {
			if (!this.pointerDown) return;
			this.pointerDown = false;
			setTimeout(() => {
				if (this.pointerDown || !this.redrawQueued) return;
				this.redrawQueued = false;
				this.renderNow();
			}, 0);
		};
		on(this.shadow, "pointerup", release, true);
		on(this.shadow, "pointercancel", release, true);
		on(window, "blur", release);
		on(
			this.shadow,
			"pointermove",
			(event) => {
				this.state.pointer = { x: event.clientX, y: event.clientY };
			},
			true,
		);
		on(this.root, "pointerleave", () => {
			this.state.pointer = undefined;
		});
		// The pipeline card follows its pill while the pane scrolls.
		const follow = () => {
			const open = this.state.ciTipOpen;
			if (open?.isConnected && open.dataset.open) placeCiTip(open);
		};
		on(
			this.shadow,
			"scroll",
			(event) => {
				const target = event.target;
				if (target instanceof HTMLElement && target.closest(".rv-ci-tip")) {
					if (target.classList.contains("rv-ci-graph"))
						this.state.ciScroll.left = target.scrollLeft;
					else if (target.dataset.col)
						this.state.ciScroll.cols[target.dataset.col] = target.scrollTop;
					return;
				}
				follow();
			},
			true,
		);
		on(this.root, "scroll", follow);
		on(window, "resize", follow);
		// Links open in the system browser, never in the app's window.
		on(this.shadow, "click", (event) => {
			const link =
				event.target instanceof Element
					? event.target.closest("a[href]")
					: null;
			if (!link) return;
			event.preventDefault();
			this.openLink(/** @type {HTMLAnchorElement} */ (link).href);
		});
		// The scope menu closes on a press anywhere else.
		on(document, "pointerdown", (event) => {
			const path = event.composedPath();
			for (const menu of this.shadow.querySelectorAll("details.rv-scope[open]"))
				if (!path.includes(menu))
					/** @type {HTMLDetailsElement} */ (menu).open = false;
		});
		const resize = new ResizeObserver(() => {
			const wide = this.root.clientWidth >= SPLIT_MIN_WIDTH;
			if (wide !== this.state.wide) {
				this.state.wide = wide;
				this.render();
			}
		});
		resize.observe(this.root);
		off.push(() => resize.disconnect());
		off.push(
			this.context.on("run", (message) => {
				if (message?.sessionId !== this.chat.sessionId) return;
				this.scheduleRefresh(message.end ? 0 : 500);
			}),
		);
		off.push(
			this.context.on("review", (message) => {
				if (message?.sessionId === this.chat.sessionId) this.scheduleRefresh(0);
			}),
		);
		// Escape closes an open sheet wherever the focus went (a save redraws).
		on(window, "keydown", (event) => {
			if (event.key === "Escape" && this.sheet && !event.defaultPrevented) {
				event.preventDefault();
				this.closeSheet();
			}
		});
		on(document, "visibilitychange", () => {
			if (!document.hidden) this.scheduleRefresh(0);
		});
		this.unlisten = () => {
			for (const stop of off) stop();
		};
	}

	/** The chat changed: follow this one. @param {{ folder?: string, sessionId?: string }} chat */
	show(chat) {
		const same =
			chat?.sessionId === this.chat.sessionId &&
			chat?.folder === this.chat.folder;
		this.chat = { folder: chat?.folder, sessionId: chat?.sessionId };
		if (!same) {
			this.generation += 1;
			const known = this.readings.get(readingKey(this.chat));
			this.snapshot = known?.snapshot;
			this.snapshotText = known?.text ?? "";
			this.error = "";
			this.diffs.clear();
			Object.assign(this.state, {
				scope: "last turn",
				scopeMenuOpen: false,
				openPath: null,
				filesFoldOpen: false,
				openWorkerId: undefined,
				asking: undefined,
				ciTipKey: undefined,
			});
			this.state.openProcesses.clear();
			this.state.processOutput.clear();
			this.state.workerOutput.clear();
			this.closeSheet();
		}
		this.root.hidden = !this.chat.sessionId;
		if (!this.chat.sessionId) {
			clearTimeout(this.timer);
			this.main.replaceChildren();
			return;
		}
		if (!same) this.renderNow();
		this.scheduleRefresh(0);
	}

	/** Opens the pane on a tab, and on one file's diff when `path` is given. */
	open(/** @type {string} */ tab, /** @type {string | undefined} */ path) {
		if (path !== undefined) {
			this.state.openPath = path;
			this.state.filesFoldOpen = true;
			this.state.revealOpened = true;
			const file = this.snapshot?.changes?.files?.find(
				(entry) => entry.path === path,
			);
			if (!file?.unified) this.loadDiff(path);
		}
		this.selectTab(tab);
	}

	dispose() {
		this.generation += 1;
		clearTimeout(this.timer);
		clearTimeout(this.refreshSoon);
		this.unlisten?.();
		this.closeSheet();
	}

	// -------------------------------------------------------------------------
	// Reading.

	/** @param {string} kind @param {Record<string, unknown>} [fields] */
	request(kind, fields = {}) {
		return this.context.request(kind, {
			...(this.chat.folder ? { folder: this.chat.folder } : {}),
			sessionId: this.chat.sessionId,
			...fields,
		});
	}

	/** Keeps a chat's reading, the most recent few chats only.
	 * @param {any} snapshot @param {string} text */
	keepReading(snapshot, text) {
		const key = readingKey(this.chat);
		this.readings.delete(key);
		this.readings.set(key, { snapshot, text });
		while (this.readings.size > READINGS_KEPT) {
			const oldest = this.readings.keys().next().value;
			if (oldest === undefined) break;
			this.readings.delete(oldest);
		}
	}

	/** @param {unknown} error */
	why(error) {
		return error instanceof Error ? error.message : String(error);
	}

	/** @param {number} delay */
	scheduleRefresh(delay) {
		clearTimeout(this.refreshSoon);
		this.refreshSoon = window.setTimeout(() => void this.refresh(), delay);
	}

	async refresh() {
		if (!this.chat.sessionId) return;
		if (this.loading) {
			this.again = true;
			return;
		}
		this.loading = true;
		const generation = this.generation;
		let redraw = true;
		try {
			const snapshot = await this.request("review.snapshot", {
				scope: this.state.scope,
			});
			if (generation !== this.generation) return;
			// Nothing new: no redraw, so an open menu or a half-typed message
			// stays as it is (a minute on, it redraws for its "2m ago" times).
			const text = JSON.stringify(snapshot);
			redraw =
				Boolean(this.error) ||
				text !== this.snapshotText ||
				Date.now() - this.drawnAt > 60_000;
			this.snapshotText = text;
			this.snapshot = snapshot;
			this.error = "";
			// Only the usual view is kept: another scope is read when asked for.
			if (this.state.scope === "last turn") this.keepReading(snapshot, text);
		} catch (error) {
			if (generation !== this.generation) return;
			this.error = this.why(error);
		} finally {
			this.loading = false;
		}
		if (redraw) {
			this.render();
			this.sheet?.draw();
		}
		if (this.again) {
			this.again = false;
			this.scheduleRefresh(0);
		} else this.poll();
	}

	/** Reads again soon while anything is going, else now and then. */
	poll() {
		clearTimeout(this.timer);
		const snapshot = this.snapshot;
		const busy =
			snapshot &&
			(snapshot.state === "running" ||
				snapshot.workers?.some(
					(worker) =>
						worker.status === "running" || worker.status === "waiting",
				) ||
				snapshot.mergeRequests?.some((mr) => mr.ci?.status === "running") ||
				snapshot.servers?.length ||
				snapshot.jiraTickets?.some((ticket) => !ticket.read && !ticket.error));
		this.timer = window.setTimeout(
			() => {
				if (shown(this.root)) void this.refresh();
				else this.poll();
			},
			busy ? 4_000 : 15_000,
		);
	}

	/** A file's diff as Git has it, once read. @param {string} path */
	diffFor(path) {
		return this.diffs.get(path);
	}

	/** Reads a file's diff from Git, once. @param {string} path */
	loadDiff(path) {
		if (this.diffs.has(path)) return;
		this.diffs.set(path, { loading: true });
		const generation = this.generation;
		void this.request("review.diff", { path }).then(
			(answer) => {
				if (generation !== this.generation) return;
				this.diffs.set(path, { unified: answer.unified ?? "" });
				this.render();
				this.sheet?.draw();
			},
			(error) => {
				if (generation !== this.generation) return;
				this.diffs.set(path, { error: this.why(error) });
				this.render();
				this.sheet?.draw();
			},
		);
	}

	changesMemory() {
		const key = this.chat.sessionId ?? "";
		let memory = this.changesState.get(key);
		if (!memory) {
			memory = {
				mode: "",
				viewed: new Set(),
				folded: new Set(),
				closedDirs: new Set(),
			};
			this.changesState.set(key, memory);
		}
		return memory;
	}

	// -------------------------------------------------------------------------
	// Doing.

	/** @param {string} value */
	copy(value) {
		void navigator.clipboard?.writeText(value).then(
			() => this.context.toast("Copied"),
			() => undefined,
		);
	}

	/** @param {string} url */
	openLink(url) {
		if (/^https:\/\//.test(url))
			void this.context
				.request("app.openLink", { url })
				.catch((error) => this.context.toast(this.why(error)));
		else if (/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(url)) {
			if (inBrowserTab())
				this.context.toast(
					"That address is on the computer; open it in HitchQuill there",
				);
			else void this.act({ type: "openBrowser", url });
		}
	}

	/** A right-click menu, as the app's own dropdown.
	 * @param {string} title @param {Array<{ label: string, run: () => void }>} items */
	async contextMenu(title, items) {
		const index = await this.context.menu({
			title,
			items: items.map((item) => ({ label: item.label })),
		});
		if (typeof index === "number") items[index]?.run();
	}

	closeSheet() {
		this.sheet?.scrim.remove();
		this.sheet = undefined;
	}

	/** @param {string} id */
	selectTab(id) {
		this.state.tab = id;
		this.remember();
		this.render();
	}

	/** @param {string} mode */
	setDiffMode(mode) {
		this.state.diffMode = mode;
		this.remember();
		this.render();
	}

	remember() {
		try {
			localStorage.setItem(
				SAVED,
				JSON.stringify({ tab: this.state.tab, diffMode: this.state.diffMode }),
			);
		} catch {
			// Storage full or off: the choice lasts this session only.
		}
	}

	/** Runs what a control in the pane asks for: every action of the shell's
	 * Review panel has its counterpart here. @param {any} action */
	async act(action) {
		const state = this.state;
		const snapshot = this.snapshot;
		const done = () => this.scheduleRefresh(0);
		try {
			switch (action.type) {
				case "scope":
					state.scope = action.scope;
					state.openPath = null;
					this.diffs.clear();
					await this.refresh();
					return;
				case "openFile":
				case "revealFile":
					// From a browser tab nothing opens on the computer: the file's
					// changes open here, and Reveal copies where it is.
					if (inBrowserTab()) {
						if (action.type === "openFile") this.open("changes", action.path);
						else this.copy(action.path);
						return;
					}
					await this.request("review.openFile", {
						path: action.path,
						reveal: action.type === "revealFile",
					});
					return;
				case "openDiff":
					this.open("changes", action.path);
					return;
				case "openChangesTab":
					this.closeSheet();
					this.sheet = openChangesSheet(this, action.path);
					return;
				case "ciExpand":
					this.closeSheet();
					this.sheet = openPipelineSheet(this, action.url);
					return;
				case "editJiraTicket":
					this.closeSheet();
					this.sheet = openJiraSheet(this, action.key, action.url);
					return;
				case "connectJira":
					// Jira is read through the Atlassian connector: Library → Connectors.
					this.closeSheet();
					this.context.navigate("library", { tab: "connectors" });
					return;
				case "ciJob":
					await this.request("review.ciJob", {
						host: action.host,
						project: String(action.project),
						jobId: action.jobId,
						op: action.op,
					});
					this.context.toast(
						action.op === "retry" ? "Retrying the job" : "Starting the job",
					);
					done();
					this.sheet?.draw();
					return;
				case "removeMergeRequest":
					await this.request("review.removeMergeRequest", { url: action.url });
					done();
					return;
				case "openProcess":
					state.openProcesses.add(action.id);
					state.processOutput.set(action.id, { loading: true });
					state.tab = "terminal";
					this.render();
					try {
						const answer = await this.request("review.processOutput", {
							id: action.id,
						});
						state.processOutput.set(action.id, { output: answer.output });
					} catch (error) {
						state.processOutput.set(action.id, { error: this.why(error) });
					}
					this.render();
					return;
				case "stopWorker":
				case "dismissWorker":
				case "messageWorker":
					await this.request("review.worker", {
						id: action.id,
						// Not `kind`: that names the request itself.
						workerKind:
							action.kind ??
							snapshot?.workers?.find((worker) => worker.id === action.id)
								?.kind ??
							"agent",
						op:
							action.type === "stopWorker"
								? "stop"
								: action.type === "dismissWorker"
									? "dismiss"
									: "message",
						...(action.text ? { text: action.text } : {}),
					});
					if (action.type === "messageWorker")
						this.context.toast("Sent to the sub-agent");
					done();
					return;
				case "openWorker":
					state.openWorkerId = action.id;
					state.workerOutput.set(action.id, {
						...state.workerOutput.get(action.id),
						loading: true,
					});
					this.render();
					try {
						const answer = await this.request("review.worker", {
							id: action.id,
							workerKind:
								action.kind ??
								this.snapshot?.workers?.find(
									(worker) => worker.id === action.id,
								)?.kind ??
								"agent",
							op: "output",
						});
						state.workerOutput.set(action.id, { lines: answer.lines ?? [] });
					} catch (error) {
						state.workerOutput.set(action.id, { error: this.why(error) });
					}
					this.render();
					return;
				case "stopAllWorkers":
				case "dismissFinishedWorkers":
					await this.request("review.workers", {
						op: action.type === "stopAllWorkers" ? "stopAll" : "clearFinished",
						...(action.kind ? { workerKind: action.kind } : {}),
					});
					done();
					return;
				case "openBrowser":
					// The app's own browser (browser.js), on the address asked for
					// or this chat's newest running server. Not from a browser tab:
					// it is a window on the computer.
					if (inBrowserTab()) {
						// A public https page opens in a new tab here; a server on
						// the computer (localhost) is reachable only from there.
						const url = action.url ?? defaultBrowserUrl(snapshot);
						if (url && /^https:\/\//.test(url) && !isLocalAddress(url))
							window.open(url, "_blank", "noopener");
						else
							this.context.toast(
								"That server runs on the computer; open it in HitchQuill there",
							);
						return;
					}
					await openInBrowser(this, action.url ?? defaultBrowserUrl(snapshot));
					return;
				case "removeServer":
					await this.request("review.removeServer", { url: action.url });
					done();
					return;
				case "openDeliverable":
				case "revealDeliverable":
				case "openDeliverableLink":
					{
						// From a browser tab a published page opens here; a file
						// that is only on the computer cannot, so say where it is.
						const item = snapshot?.deliverables?.find(
							(entry) => entry.id === action.id,
						);
						const link = [item?.shared, item?.url].find(
							(value) => typeof value === "string" && /^https:\/\//.test(value),
						);
						if (
							inBrowserTab() &&
							(action.type === "revealDeliverable" ||
								(action.type === "openDeliverable" &&
									(!link || (item?.path && item?.changed))))
						) {
							if (item?.path)
								void navigator.clipboard
									?.writeText(item.path)
									.catch(() => undefined);
							this.context.toast(
								"That file is on the computer. Its path is copied; publish it to open it here.",
							);
							return;
						}
					}
					await this.request("review.deliverable", {
						id: action.id,
						op:
							action.type === "openDeliverable"
								? "open"
								: action.type === "revealDeliverable"
									? "reveal"
									: "openLink",
					});
					return;
				case "copyDeliverableLink": {
					const item = snapshot?.deliverables?.find(
						(entry) => entry.id === action.id,
					);
					const link = item?.shared ?? item?.url;
					if (link) {
						await navigator.clipboard?.writeText(link);
						this.context.toast("Link copied");
					}
					return;
				}
				case "publishDeliverable":
					await this.publish(action.id);
					return;
				case "deleteDeliverable":
					await this.request("review.deliverable", {
						id: action.id,
						op: "delete",
						page: action.page ?? "keep",
					});
					done();
					return;
				case "focusChat":
				case "openChat":
					if (this.chat.sessionId)
						this.context.navigate("workspace", {
							sessionId: this.chat.sessionId,
							...(this.chat.folder ? { folder: this.chat.folder } : {}),
						});
					// The chat draws in its own shadow root: its message box is in there.
					for (const host of [
						...document.querySelectorAll(".screen.workspace *"),
					]) {
						const box = /** @type {HTMLElement | null | undefined} */ (
							host.shadowRoot?.querySelector("textarea")
						);
						if (box && host !== this.root) {
							box.focus();
							break;
						}
					}
					return;
			}
		} catch (error) {
			this.context.toast(this.why(error));
		}
	}

	/** Publishing a file asks who can open it the first time; publishing a
	 * changed file again updates its link and keeps who can open it.
	 * @param {string} id */
	async publish(id) {
		const item = this.snapshot?.deliverables?.find((entry) => entry.id === id);
		if (!item?.path) return;
		const updating = Boolean(item.shared ?? item.url);
		let visibility;
		if (!updating) {
			const answer = await this.context.form({
				title: `Publish ${item.title}`,
				prompt:
					"Gives this file a link on the HitchQuill artifact server. People who open it can preview or download it.",
				accept: "Publish",
				fields: [
					{
						id: "visibility",
						label: "Who can open it",
						type: "select",
						value: "private",
						options: [
							{
								value: "private",
								label: "Only me",
								description: "Until you share the link",
							},
							{
								value: "org",
								label: "Anyone in your organization",
								description: "Anyone in your organization with the link",
							},
						],
					},
				],
			});
			if (!answer) return;
			visibility = answer.values.visibility;
		}
		this.state.publishing.add(id);
		this.render();
		try {
			const answer = await this.request("review.deliverable", {
				id,
				op: "publish",
				...(visibility ? { visibility } : {}),
			});
			if (answer?.url) {
				await navigator.clipboard?.writeText(answer.url).catch(() => undefined);
				this.context.toast(
					updating ? "Published the update" : "Published. Link copied",
				);
			}
		} catch (error) {
			this.context.toast(`Couldn't publish ${item.title}: ${this.why(error)}`);
		} finally {
			this.state.publishing.delete(id);
			this.scheduleRefresh(0);
		}
	}

	// -------------------------------------------------------------------------
	// Drawing.

	render() {
		if (this.pointerDown) {
			this.redrawQueued = true;
			return;
		}
		this.renderNow();
	}

	renderNow() {
		if (this.root.hidden) return;
		const snapshot = this.snapshot;
		const focused = /** @type {HTMLElement | null} */ (
			this.shadow.activeElement
		)?.id;
		const scroll = this.root.scrollTop;
		if (!snapshot) {
			this.main.replaceChildren(
				el(
					"p",
					"rv-empty",
					this.error
						? `Couldn't read this chat's review: ${this.error}`
						: "Reading this chat…",
				),
			);
			return;
		}
		const state = this.state;
		const nodes = [
			identityHeader(this, snapshot),
			renderTabs(this, Boolean(snapshot.plan)),
		];
		const panel = el("div", "rv-panel");
		panel.id = "rv-panel";
		panel.setAttribute("role", "tabpanel");
		panel.setAttribute("aria-labelledby", `rv-tab-${state.tab}`);
		if (state.tab === "plan" && snapshot.plan)
			panel.append(planPanel(this, snapshot));
		else if (state.tab === "made") panel.append(madePanel(this, snapshot));
		else if (state.tab === "files") panel.append(filesPanel(this, snapshot));
		else if (state.tab === "terminal")
			panel.append(terminalPanel(this, snapshot));
		else if (state.tab === "browser")
			panel.append(browserPanel(this, snapshot));
		else if (state.tab === "details")
			panel.append(detailsPanel(this, snapshot));
		else panel.append(changesPanel(this, snapshot));
		if (this.error)
			nodes.push(
				el("p", "rv-muted rv-stale", `Couldn't read it again: ${this.error}`),
			);
		nodes.push(panel);
		this.main.replaceChildren(...nodes);
		this.drawnAt = Date.now();
		this.root.scrollTop = scroll;
		if (focused)
			/** @type {HTMLElement | null} */ (
				this.shadow.getElementById(focused)
			)?.focus();
	}
}

/** How many chats' readings the pane keeps (ReviewPane.readings). */
const READINGS_KEPT = 30;

/** @param {{ folder?: string, sessionId?: string }} chat */
function readingKey(chat) {
	return `${chat.folder ?? ""}\u0000${chat.sessionId ?? ""}`;
}
