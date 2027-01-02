// Between the shared Library page (media/library.js) and this app's host.
// The page was written for an editor webview: it calls acquireVsCodeApi()
// for { getState, setState, postMessage } and hears the host through window
// "message" events. Here postMessage becomes a checked `library.<what>`
// request, the answer becomes the messages the page expects, and anything
// that needs the person first (a question, a name) is asked here, before the
// request goes out.

import {
	databricksToRenew,
	pasteDatabricksSignIn,
} from "../../account/databricks-paste.js";
import { LIBRARY_REFUSED } from "../../browser-limits.js";
import { policyFor, reasonFor } from "../../here.js";

/** @typedef {import("../../context.js").ScreenContext} ScreenContext */

import { SlackSection } from "./slack.js";
import { LIBRARY_TABS, normalTab } from "./tabs.js";

export { LIBRARY_TABS, normalTab };

/** Sections that are screens of their own in the app. */
const SCREENS = new Set(["orchestrations", "scheduled"]);

/** Questions asked before a request goes out: [title, detail, button]. */
const CONFIRM = {
	deleteConversation: [
		"Delete this chat?",
		"The chat and its side chats are deleted from this computer.",
		"Delete",
	],
	deleteFolder: [
		"Delete this folder?",
		"The chats in it move back to the list; none is deleted.",
		"Delete",
	],
	deleteArtifact: [
		"Take this page down?",
		"Its link stops working for everyone. The file on this computer stays.",
		"Take down",
	],
	trashArtifactFile: [
		"Move this file to the Trash?",
		"You can put it back from the Trash.",
		"Move to Trash",
	],
	trashMade: [
		"Move this file to the Trash?",
		"You can put it back from the Trash.",
		"Move to Trash",
	],
	trashCanvas: [
		"Move this canvas to the Trash?",
		"You can put it back from the Trash.",
		"Move to Trash",
	],
	memoryForgetAll: [
		"Forget everything HitchQuill learned?",
		"Every learned note is deleted. Your own notes stay.",
		"Forget everything",
	],
	signOut: [
		"Sign out of HitchQuill?",
		"Chats and files stay on this computer. Anything that needs the server stops until you sign in again.",
		"Sign out",
	],
	signinRemove: [
		"Remove this sign-in?",
		"Tasks that use it will stop with a message. HitchQuill ends it where it can and deletes what it holds.",
		"Remove",
	],
	clearTasks: [
		"Clear finished tasks?",
		"Finished and failed tasks leave the list.",
		"Clear",
	],
	cancelAgent: [
		"Stop this agent?",
		"It stops where it is; what it did so far is kept.",
		"Stop",
	],
};

export class LibraryBridge {
	/** @type {ScreenContext | undefined} */
	context = undefined;
	/** The page has loaded and said it is ready. */
	ready = false;
	/** The section the screen was opened at, sent once the page is ready. */
	/** @type {string | undefined} */
	wanted = undefined;
	/** The section showing. */
	tab = "history";
	/** The last data of each section, for actions that need a row's details. */
	data = new Map();
	/** @type {Map<string, (index: number | undefined) => void>} */
	questions = new Map();
	/** @type {(() => void) | undefined} */
	unlisten = undefined;
	/** Raised on every detach, so an answer for a screen that left is dropped. */
	visit = 0;
	/** Library → Slack: this app's own section, beside the shared page's. */
	slack = new SlackSection(this);

	api = {
		getState: () => {
			try {
				return JSON.parse(localStorage.getItem("hq.library") ?? "null");
			} catch {
				return null;
			}
		},
		/** @param {unknown} value */
		setState: (value) => {
			try {
				localStorage.setItem("hq.library", JSON.stringify(value));
			} catch {
				// A full store keeps the page working; it only forgets.
			}
			return value;
		},
		/** @param {any} message */
		postMessage: (message) => {
			void this.handle(message).catch((error) =>
				this.deliver({
					type: "notice",
					text: String(error?.message ?? error),
					tone: "error",
				}),
			);
		},
	};

	/** @param {ScreenContext} context @param {string | undefined} tab */
	attach(context, tab) {
		this.context = context;
		this.wanted = tab;
		this.unlisten?.();
		this.unlisten = context.on("library", (message) => {
			const { topic: _topic, ...payload } = message ?? {};
			if (payload.type === "data" && typeof payload.section === "string")
				this.data.set(payload.section, payload.data);
			this.deliver(payload);
			if (payload.type === "data" && payload.section === "connectors")
				this.watchConnectors();
		});
	}

	detach() {
		clearTimeout(this.connectorsTimer);
		this.unlisten?.();
		this.unlisten = undefined;
		this.visit++;
		for (const answer of this.questions.values()) answer(undefined);
		this.questions.clear();
	}

	/** The page's element is back on screen after the page had loaded. */
	shown() {
		if (!this.ready) return;
		void this.open();
	}

	/** @param {string} tab */
	showTab(tab) {
		if (SCREENS.has(tab)) {
			this.context?.navigate(tab);
			return;
		}
		if (tab === "slack") {
			this.tab = tab;
			this.slack.show();
			return;
		}
		this.slack.hide(tab);
		this.tab = tab;
		this.deliver({ type: "tab", tab });
		void this.load(tab);
	}

	/** A message to the page, as the editor would post it. @param {any} message */
	deliver(message) {
		if (!message || typeof message !== "object") return;
		window.dispatchEvent(new MessageEvent("message", { data: message }));
	}

	/** @param {string} kind @param {Record<string, unknown>} [fields] */
	request(kind, fields = {}) {
		if (!this.context)
			return Promise.reject(new Error("The Library is closed"));
		return this.context.request(kind, fields);
	}

	/** Who the page is for: its edition, whether there is a server, the sign-in. */
	async open() {
		const visit = this.visit;
		const info = await this.request("library.open");
		if (visit !== this.visit) return;
		// What the host answering this Library refuses a browser tab
		// (browser-limits.js): those buttons show disabled, with the reason.
		const policy = policyFor();
		this.refused = new Set(policy === "local" ? [] : LIBRARY_REFUSED[policy]);
		this.refusedReason = reasonFor(policy) ?? "";
		this.deliver({
			type: "edition",
			edition: info.edition,
			server: info.server,
			shell: true,
			// The app has no terminals: no buttons for them.
			terminals: false,
			refused: policy === "local" ? [] : LIBRARY_REFUSED[policy],
			refusedReason: reasonFor(policy) ?? "",
		});
		this.deliver({ type: "signedIn", value: info.signedIn === true });
		this.deliver({ type: "memoryCount", count: info.memoryCount ?? 0 });
		this.deliver({ type: "budgetStatus", status: info.budget ?? null });
		const tab = this.wanted ?? this.tab;
		this.wanted = undefined;
		this.showTab(tab);
	}

	/** Asks for one section's data and hands it to the page. */
	async load(section, refresh = false) {
		const visit = this.visit;
		let reply;
		try {
			reply = await this.request("library.data", { section, refresh });
		} catch (error) {
			reply = { error: String(error?.message ?? error) };
		}
		if (visit !== this.visit) return;
		if (reply.data !== undefined) this.data.set(section, reply.data);
		this.deliver({
			type: "data",
			section,
			data: reply.data,
			error: reply.error,
		});
	}

	/** What the host says after an action: notes, sections to redraw, messages. */
	async settle(reply) {
		if (!reply || typeof reply !== "object") return;
		for (const message of reply.messages ?? []) this.deliver(message);
		if (reply.notice)
			this.deliver({
				type: "notice",
				text: reply.notice.text,
				tone: reply.notice.tone === "error" ? "error" : "ok",
			});
		if (reply.memoryCount !== undefined)
			this.deliver({ type: "memoryCount", count: reply.memoryCount });
		if (reply.signedIn !== undefined)
			this.deliver({ type: "signedIn", value: reply.signedIn === true });
		if (reply.budget !== undefined)
			this.deliver({ type: "budgetStatus", status: reply.budget });
		if (reply.open) this.context?.navigate(reply.open.route, reply.open.arg);
		await Promise.all(
			(reply.refresh ?? []).map((section) => this.load(section, true)),
		);
		if (reply.refresh?.includes("connectors")) this.watchConnectors();
		if (typeof reply.pasteSignIn === "string")
			await this.pasteSignIn(reply.pasteSignIn);
	}

	/** A sign-in whose provider sends the browser back to a loopback
	 * address: the tab it ends in shows an error page, and its address is
	 * what finishes the sign-in. @param {string} server */
	async pasteSignIn(server) {
		const context = this.context;
		if (!context) return;
		const answer = await context.prompt({
			kind: "input",
			title: `Finish signing in to ${server}`,
			prompt:
				"Once you've signed in, the new tab shows a page that can't be reached. That's expected: copy its whole address from the address bar and paste it here.",
			placeholder: "http://127.0.0.1:…/callback?code=…",
		});
		const address = answer && "value" in answer ? answer.value.trim() : "";
		if (!address) return;
		try {
			await context.request("connectors.oauthComplete", { address });
			this.deliver({
				type: "notice",
				text: `Signed in to ${server}. Connecting…`,
				tone: "ok",
			});
		} catch (error) {
			this.deliver({
				type: "notice",
				text: String(error?.message ?? error),
				tone: "error",
			});
		}
		this.watchConnectors();
	}

	/** While a connector is connecting (after a switch, a sign-in or a
	 * retry), the connectors are asked for again every two seconds, so a row
	 * shows connected without leaving the page. Stops once none is
	 * connecting, after a minute and a half, or when the page is left. */
	watchConnectors() {
		clearTimeout(this.connectorsTimer);
		const visit = this.visit;
		let rounds = 0;
		const tick = async () => {
			if (visit !== this.visit || this.tab !== "connectors") return;
			rounds += 1;
			await this.load("connectors", true);
			const servers = this.data.get("connectors")?.servers ?? [];
			const busy = servers.some(
				(server) =>
					server?.state === "connecting" || server?.state === "starting",
			);
			// The first few rounds run anyway: a reconnect may not have begun.
			if ((busy || rounds < 3) && rounds < 45)
				this.connectorsTimer = setTimeout(tick, 2_000);
		};
		this.connectorsTimer = setTimeout(tick, 1_500);
	}

	/** A yes or no asked inside the page, as the shell asks it. */
	confirm({ title, detail, buttons, tone = "warning" }) {
		const id = `ask-${Date.now()}-${Math.random().toString(36).slice(2)}`;
		return new Promise((resolve) => {
			this.questions.set(id, resolve);
			this.deliver({ type: "inlineConfirm", id, title, detail, buttons, tone });
		});
	}

	/** @param {any} message */
	async handle(message) {
		if (!message || typeof message.type !== "string") return;
		switch (message.type) {
			case "ready":
				this.ready = true;
				return this.open();
			case "tab": {
				const tab = normalTab(message.tab);
				if (tab) this.showTab(tab);
				return;
			}
			case "refresh":
				return this.load(normalTab(message.section) ?? this.tab, true);
			case "inlineConfirmResult": {
				const answer = this.questions.get(message.id);
				this.questions.delete(message.id);
				answer?.(typeof message.index === "number" ? message.index : undefined);
				return;
			}
			case "budgetRefresh":
				return this.settle(await this.request("library.budgetRefresh"));
			case "budgetDismiss":
				if (typeof message.level === "number")
					await this.request("library.budgetDismiss", {
						level: message.level,
					});
				return;
			case "budgetRequest":
			case "budgetCancel": {
				let result = { status: 0, body: {} };
				try {
					result =
						message.type === "budgetRequest"
							? await this.request("library.budgetRequest", {
									amountMicros: message.amountMicros,
									reason: message.reason,
									idempotencyKey: message.idempotencyKey,
								})
							: await this.request("library.budgetCancel", {
									id: message.id,
									version: message.version,
								});
				} catch {
					// The page shows its "couldn't send" line for status 0.
				}
				this.deliver({
					type: "budgetRequestResult",
					requestId: message.requestId,
					result,
				});
				return;
			}
			case "action":
				if (typeof message.action === "string") return this.act(message);
				return;
		}
	}

	/** One button on the page. @param {any} message */
	async act(message) {
		const { type: _type, action, ...fields } = message;
		const context = this.context;
		if (!context) return;
		const open = (sessionId) =>
			sessionId && context.navigate("workspace", { sessionId });
		// A cloud workspace's tab signs Databricks in again itself
		// (account/databricks-paste.js), not through its host.
		const pastes =
			this.refused?.has("signinAgain") &&
			!this.refused.has("signinDatabricksPaste");
		if (
			pastes &&
			(action === "signinDatabricksPaste" || action === "signInDatabricks")
		)
			return this.databricksPaste(action, fields);
		// The page shows these disabled; should one still be asked for, say
		// where it is done instead of letting the host refuse it.
		if (this.refused?.has(action))
			return this.deliver({
				type: "notice",
				text: `${this.refusedReason}.`,
				tone: "ok",
			});
		switch (action) {
			case "openConversation":
				return open(fields.id);
			case "openSession":
			case "scheduledOpenChat":
				return open(fields.sessionId);
			case "openSignins":
				return this.showTab("signins");
			case "subagentRuns":
				return this.showTab("agents");
			case "openOrchestration":
				return context.navigate(
					"orchestrations",
					fields.id ? { id: fields.id, folder: fields.folder } : { list: true },
				);
			case "newOrchestration":
			case "newOrchestrationFromTemplate":
				return context.navigate("orchestrations", { newOrchestration: true });
			case "usageSettings":
				return this.deliver({
					type: "notice",
					text: "Model and pricing settings are in the profile menu, under Model provider.",
					tone: "ok",
				});
			case "signInDatabricks":
				try {
					await context.request("account.databricksSignIn");
				} catch (error) {
					this.deliver({
						type: "notice",
						text: String(error?.message ?? error),
						tone: "error",
					});
				}
				return this.load("usage", true);
			case "attachProcess":
				return this.attach_(fields);
			case "copyDiagnostics":
				return this.copy(fields.text, "Diagnostics copied.");
			case "copyArtifact":
				return this.copy(fields.url, "Link copied.");
			case "copyMade": {
				const made = this.data
					.get("canvases")
					?.madeInChats?.find((item) => item.path === fields.path);
				return this.copy(made?.shared, "Link copied.");
			}
			case "openArtifact":
			case "scheduledOpenLink":
			case "scheduledOpenMergeRequest":
				if (typeof fields.url === "string" && fields.url.startsWith("https://"))
					await context.request("app.openLink", { url: fields.url });
				return;
		}
		const ask = CONFIRM[action];
		if (ask) {
			const choice = await this.confirm({
				title: ask[0],
				detail: ask[1],
				buttons: [ask[2], "Cancel"],
			});
			if (choice !== 0) return this.done(action, fields);
		}
		const extra = await this.ask(action, fields);
		if (extra === undefined) return this.done(action, fields);
		// A page's row says Publishing… from the click until the host answers.
		const busy =
			action === "updateArtifact" && typeof fields.id === "string"
				? `updateArtifact:${fields.id}`
				: undefined;
		if (busy) this.deliver({ type: "busy", action: busy, busy: true });
		try {
			await this.settle(
				await this.request(`library.${action}`, { ...fields, ...extra }),
			);
		} catch (error) {
			// The opened row stops saying Loading… and offers another go.
			if (action === "usageRun")
				this.deliver({ type: "usageRun", id: fields.id, failed: true });
			this.deliver({
				type: "notice",
				text: String(error?.message ?? error),
				tone: "error",
			});
		} finally {
			if (busy) this.deliver({ type: "busy", action: busy, busy: false });
			this.done(action, fields);
		}
	}

	/** Databricks signed in again from this tab: a new tab signs in, and the
	 * address it ends at is pasted back. @param {string} action
	 * @param {Record<string, any>} fields */
	async databricksPaste(action, fields) {
		const context = this.context;
		if (!context) return;
		try {
			const signin =
				typeof fields.id === "string"
					? { id: fields.id, host: fields.host }
					: await databricksToRenew();
			if (!signin)
				return this.deliver({
					type: "notice",
					text: "There is no Databricks sign-in to renew here yet. Add one under Library → Sign-ins.",
					tone: "error",
				});
			// A renewed sign-in says so itself (account/index.js).
			await pasteDatabricksSignIn(context, signin);
		} catch (error) {
			this.deliver({
				type: "notice",
				text: String(error?.message ?? error),
				tone: "error",
			});
		} finally {
			this.done(action, fields);
		}
		await Promise.all([this.load("signins", true), this.load("usage", true)]);
	}

	/** A process's recent output, shown in a box to read and copy. */
	async attach_(fields) {
		const context = /** @type {ScreenContext} */ (this.context);
		let reply;
		try {
			reply = await this.request("library.attachProcess", { id: fields.id });
		} catch (error) {
			return this.deliver({
				type: "notice",
				text: String(error?.message ?? error),
				tone: "error",
			});
		}
		await this.settle(reply);
		if (typeof reply?.output !== "string") return;
		await context.form({
			title: reply.title ?? "Process output",
			accept: "Close",
			fields: [
				{
					id: "output",
					label: "Recent output",
					type: "textarea",
					rows: 18,
					value: reply.output || "(no output yet)",
					optional: true,
				},
			],
		});
	}

	/** A connector row says "Connecting…" from the click until this. */
	done(action, fields) {
		if (action === "manageMcp")
			this.deliver({ type: "mcpActionDone", id: fields.id, opId: fields.opId });
	}

	/** @param {unknown} text @param {string} note */
	async copy(text, note) {
		if (typeof text !== "string" || !text) return;
		try {
			await navigator.clipboard.writeText(text);
			this.deliver({ type: "notice", text: note, tone: "ok" });
		} catch {
			this.deliver({
				type: "notice",
				text: "Could not copy. Select the text and copy it yourself.",
				tone: "error",
			});
		}
	}

	/** What an action needs from the person first: a name, a choice. Returns
	 * the fields to add, or undefined when they cancel. */
	async ask(action, fields) {
		const context = /** @type {ScreenContext} */ (this.context);
		const input = async (title, value = "", prompt, placeholder) => {
			const answer = await context.prompt({
				kind: "input",
				title,
				value,
				...(prompt ? { prompt } : {}),
				...(placeholder ? { placeholder } : {}),
			});
			const text = answer && "value" in answer ? answer.value.trim() : "";
			return text || undefined;
		};
		switch (action) {
			case "addMcp": {
				// In the app the settings file opens; a tab has no editor there.
				if (policyFor() === "local") return {};
				const form = await context.form({
					title: "Add an MCP server",
					prompt:
						"A server reached over HTTPS. If it needs a sign-in or a token, its row asks for it once it's added.",
					accept: "Add",
					fields: [
						{
							id: "name",
							label: "Name",
							type: "text",
							placeholder: "my-server",
						},
						{
							id: "url",
							label: "Address",
							type: "text",
							placeholder: "https://mcp.example.com/mcp",
						},
					],
				});
				if (!form) return undefined;
				const name = String(form.values.name ?? "").trim();
				const url = String(form.values.url ?? "").trim();
				return name && url ? { name, url } : undefined;
			}
			case "renameConversation": {
				const title = await input(
					"Rename chat",
					findTitle(this.data.get("history")?.roots, fields.id),
				);
				return title === undefined ? undefined : { title };
			}
			case "newFolder": {
				const name = await input("New folder", "", undefined, "Folder name");
				return name === undefined ? undefined : { name };
			}
			case "renameFolder": {
				const name = await input(
					"Rename folder",
					findTitle(this.data.get("history")?.roots, fields.id),
				);
				return name === undefined ? undefined : { name };
			}
			case "createSkill": {
				const form = await context.form({
					title: "Create HitchQuill skill",
					prompt:
						"A skill is a Markdown file of instructions HitchQuill can load.",
					accept: "Create",
					fields: [
						{
							id: "id",
							label: "Skill id",
							hint: "Letters, numbers, '.', '_' or '-'. Used as the folder name.",
							type: "text",
						},
						{
							id: "name",
							label: "Name",
							hint: "Shown in the Library. Defaults to the id.",
							type: "text",
							optional: true,
						},
					],
				});
				if (!form) return undefined;
				return { skill: form.values.id ?? "", name: form.values.name ?? "" };
			}
			case "trustSkill": {
				const skill = this.data
					.get("skills")
					?.skills?.find((item) => item.id === fields.id);
				const answer = await context.prompt({
					kind: "choice",
					title: `Trust skill “${skill?.name ?? fields.id}”?`,
					prompt: `Review ${skill?.source ?? "the skill"} and what it lists before you trust it.`,
					buttons: ["Trust", "Block"],
					tone: "warning",
				});
				if (!answer || !("index" in answer)) return undefined;
				return { trusted: answer.index === 0 };
			}
			case "memoryEdit": {
				const entry = this.data
					.get("memory")
					?.suggestions?.find((item) => item.id === fields.id);
				const text = await input(
					"Edit, then save to Memory",
					entry?.text ?? "",
				);
				return text === undefined ? undefined : { text };
			}
			case "memoryOpenOwn": {
				const own = this.data.get("memory")?.own;
				const form = await context.form({
					title: "Your notes for HitchQuill",
					prompt:
						"What HitchQuill should always know about how you work. It reads these in every chat.",
					accept: "Save",
					fields: [
						{
							id: "rules",
							label: "Notes",
							type: "textarea",
							rows: 10,
							value: own?.text ?? "",
							optional: true,
							editor: { limit: own?.limit ?? 4000 },
						},
					],
				});
				return form ? { rules: form.values.rules ?? "" } : undefined;
			}
			case "publishMade":
			case "publishCanvas":
			case "setArtifactVisibility": {
				if (action === "setArtifactVisibility") return {};
				const choice = await context.menu({
					title: "Who can open it?",
					items: [
						{
							label: "Only me",
							description: "Private: you sign in to open it",
							icon: "lock",
						},
						{
							label: "Everyone in the workspace",
							description: "Anyone signed in to the team server",
							icon: "organization",
						},
					],
				});
				if (typeof choice !== "number") return undefined;
				return { visibility: choice === 1 ? "org" : "private" };
			}
			case "chooseArtifactVersion": {
				const versions = await this.request("library.artifactVersions", {
					id: fields.id,
				});
				if (!versions?.length) return undefined;
				const choice = await context.menu({
					title: "Which version should the link show?",
					items: versions.map((version) => ({
						label: version.label,
						...(version.description
							? { description: version.description }
							: {}),
						...(version.live ? { picked: true, badge: "Live" } : {}),
					})),
				});
				if (typeof choice !== "number") return undefined;
				return { version: versions[choice].version };
			}
			case "signinAdd": {
				if (fields.name && fields.host) return {};
				return undefined;
			}
		}
		return {};
	}
}

/** A chat's or folder's title in the Chats tree. */
function findTitle(nodes, id) {
	for (const node of nodes ?? []) {
		if (node.id === id) return node.title ?? "";
		const found = findTitle(node.children, id);
		if (found !== undefined) return found;
	}
	return undefined;
}
