import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import * as vscode from "vscode";
import { artifactServerUrl } from "./artifacts";
import { BusinessHome } from "./businessHome";
import {
	type CrashEvent,
	CrashReportLimiter,
	crashEvent,
	type ExitInfo,
	onDaemonCrash,
} from "./crashRecovery";
import { showQuickPick } from "./dialogs";
import {
	appLayoutLeftovers,
	applyCatalogToMcpConfig,
	BUSINESS_WORKBENCH_SETTINGS,
	type CatalogEntry,
	currentEdition,
	type Edition,
	initialEnabled,
	parseCatalog,
	parseEdition,
	parsePolicy,
	rememberCatalogAuthTypes,
	SAMPLE_PROMPTS,
	setEdition,
	setLearnedMemoryAllowed,
	setRoutingTable,
} from "./edition";
import {
	applyLearnedMemoryPolicy,
	onPendingMemoryChanged,
	pendingMemoryCount,
} from "./learnedMemory";
import type { DaemonClient } from "./rpc";
import { shellOn } from "./windows";

const KEY = {
	server: "hitchquill.edition.server",
	view: "hitchquill.edition.view",
	admin: "hitchquill.edition.admin",
	name: "hitchquill.edition.name",
	email: "hitchquill.edition.email",
	enabled: "hitchquill.edition.enabledConnectors",
	seen: "hitchquill.edition.seenConnectors",
	catalog: "hitchquill.edition.catalog",
	routing: "hitchquill.edition.routing",
	learned: "hitchquill.edition.learnedMemory",
	restore: "hitchquill.edition.restoreSettings",
	welcomed: "hitchquill.edition.welcomed",
	layout: "hitchquill.edition.layout",
} as const;

/** Settings only the business view changes; the developer view keeps its own. */
const BUSINESS_ONLY_SETTINGS = new Set(["hitchquill.harness.default"]);

export type ConnectorRow = CatalogEntry & { enabled: boolean };
export type ConnectorsSnapshot = {
	edition: Edition;
	entries: ConnectorRow[];
	signedIn: boolean;
	error?: string;
};

const SKILL_MARKER = ".hitchquill-catalog";
const SKILL_REFRESH_MS = 60 * 60_000;
const MAX_SKILL_BYTES = 200_000;

/**
 * Knows which edition this window is in. The control plane decides it at
 * sign-in (an Entra group maps to business or developer); developers may also
 * switch the window to the business view. The edition only changes what the
 * window shows: the agent keeps every tool either way.
 */
export class EditionService implements vscode.Disposable {
	private readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChange = this.changed.event;
	private catalog: CatalogEntry[] = [];
	private token: string | undefined;
	private error: string | undefined;
	/** The edition and layout last applied, as "edition|app" or "edition|classic". */
	private applied: string | undefined;
	private disposables: vscode.Disposable[] = [];
	private readonly crashLimiter = new CrashReportLimiter();

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly daemon: DaemonClient,
		private readonly output: vscode.OutputChannel,
	) {
		const cached = context.globalState.get<string>(KEY.server);
		this.catalog = parseCatalog(context.globalState.get(KEY.catalog));
		rememberCatalogAuthTypes(this.catalog);
		setRoutingTable(
			parsePolicy({
				routingTable: context.globalState.get(KEY.routing),
				edition: cached,
			}).routingTable,
		);
		void this.applyLearnedMemory(
			parsePolicy({
				edition: cached,
				learnedMemory: context.globalState.get(KEY.learned),
			}).learnedMemory,
		);
		setEdition(this.effective());
	}

	/** Remembers and applies whether the organisation allows suggested memory:
	 * the tile and command follow it, and while it is off the learner reads
	 * nothing. */
	private async applyLearnedMemory(allowed: boolean): Promise<void> {
		setLearnedMemoryAllowed(allowed);
		await applyLearnedMemoryPolicy(allowed).catch((error) =>
			this.output.appendLine(
				`[edition] learned memory policy: ${String(error)}`,
			),
		);
	}

	/** The edition from the control plane, as last seen. */
	get serverEdition(): Edition {
		return parseEdition(this.context.globalState.get(KEY.server));
	}

	/** Whether the control plane says this person is an admin, as last seen. */
	get isAdmin(): boolean {
		return this.context.globalState.get(KEY.admin) === true;
	}

	/** The person's name (or email) from the control plane, as last seen. */
	get displayName(): string | undefined {
		const name = this.context.globalState.get(KEY.name);
		return typeof name === "string" ? name : undefined;
	}

	/** The person's email from the control plane, for the profile menu only. */
	get email(): string | undefined {
		const email = this.context.globalState.get(KEY.email);
		return typeof email === "string" ? email : undefined;
	}

	/** Admins can look at either view; other business users cannot leave theirs. */
	get canSwitchView(): boolean {
		return (
			this.serverEdition !== "business" ||
			this.context.globalState.get(KEY.admin) === true
		);
	}

	/** What this window shows: business users always, developers and admins by choice. */
	effective(): Edition {
		if (!this.canSwitchView) return "business";
		const view = this.context.globalState.get(KEY.view);
		return view === "business" || view === "developer"
			? view
			: this.serverEdition;
	}

	start(): void {
		this.disposables.push(
			this.changed,
			{
				dispose: onDaemonCrash((exit, attempt) =>
					this.reportCrash("daemon-crash", exit, attempt),
				),
			},
			this.signInChanges,
			this.daemon.onArtifactAuthChanged((update) => {
				this.token = update.token ?? undefined;
				this.signInChanges.fire();
				if (this.token) void this.refresh();
			}),
		);
		void this.applyShell();
		void this.daemon.storedArtifactToken().then((token) => {
			this.token = token;
			this.signInChanges.fire();
			if (token) void this.refresh();
		});
	}

	dispose(): void {
		for (const disposable of this.disposables) disposable.dispose();
	}

	/**
	 * Tells the server a daemon stopped: codes and counts only, no log text and
	 * no chat content, at most ten a hour. Never throws and never waits on the
	 * network, so a crash is not made worse by reporting it.
	 */
	reportCrash(
		type: CrashEvent["type"],
		exit?: ExitInfo,
		attempt?: number,
		errorCode?: string,
	): void {
		if (!this.token || !this.crashLimiter.allow()) return;
		const body = crashEvent({
			type,
			appVersion: String(this.context.extension.packageJSON.version ?? ""),
			edition: this.effective(),
			os: `${process.platform}${process.arch}`,
			exit,
			errorCode,
			attempt,
		});
		void fetch(`${artifactServerUrl()}/v1/client-events`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${this.token}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(body),
			redirect: "manual",
			signal: AbortSignal.timeout(10_000),
		}).catch(() => undefined);
	}

	/** Sends a note the person wrote to the team. Nothing from the chats goes with it. */
	/** Opens the Send feedback section of the Library. */
	async sendFeedback(): Promise<void> {
		await vscode.commands.executeCommand("hitchquill.openLibrary", "feedback");
	}

	/** Sends one piece of feedback with any attached files. Throws with a readable message. */
	async submitFeedback(
		text: string,
		files: Array<{ name: string; contentType: string; base64: string }>,
	): Promise<void> {
		const token = this.token ?? (await this.daemon.storedArtifactToken());
		if (!token)
			throw new Error("Sign in to HitchQuill first, then send feedback");
		const response = await fetch(`${artifactServerUrl()}/v1/feedback`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				text,
				appVersion: String(this.context.extension.packageJSON.version ?? ""),
				...(files.length ? { attachments: files } : {}),
			}),
			redirect: "manual",
			signal: AbortSignal.timeout(60_000),
		});
		if (response.status === 413)
			throw new Error(
				"The files are too large (5 files, 5 MB each, 8 MB total)",
			);
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
	}

	/** Adds a message to one of this person's own feedback items: more detail,
	 * or an answer to the team's reply. Throws with a readable message. */
	async replyToFeedback(id: string, text: string): Promise<void> {
		const token = this.token ?? (await this.daemon.storedArtifactToken());
		if (!token) throw new Error("Sign in to HitchQuill first");
		const response = await fetch(
			`${artifactServerUrl()}/v1/feedback/${encodeURIComponent(id)}/replies`,
			{
				method: "POST",
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({ text }),
				redirect: "manual",
				signal: AbortSignal.timeout(15_000),
			},
		);
		if (response.status === 429) throw new Error("Too many messages at once");
		if (response.status === 404)
			throw new Error("That feedback is no longer there");
		if (response.status === 409)
			throw new Error("This conversation is full; send new feedback instead");
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
	}

	/** What this person sent, with the team's status and replies. Never throws;
	 * `error` says what went wrong so the tab can show it. */
	async myFeedback(): Promise<MyFeedback> {
		const token = this.token ?? (await this.daemon.storedArtifactToken());
		if (!token) return { signedIn: false, items: [] };
		try {
			const { feedback } = await this.get<{ feedback: MyFeedbackItem[] }>(
				"/v1/feedback/mine",
				token,
			);
			return { signedIn: true, items: feedback };
		} catch {
			return {
				signedIn: true,
				items: [],
				error: "Couldn't load your feedback. Try again in a moment.",
			};
		}
	}

	get signedIn(): boolean {
		return Boolean(this.token);
	}

	/** Reads the stored sign-in again, for when its arrival was not announced. */
	async syncSignIn(): Promise<void> {
		const token = await this.daemon.storedArtifactToken();
		const changed = Boolean(token) !== Boolean(this.token);
		this.token = token ?? undefined;
		if (changed) this.signInChanges.fire();
		if (token) await this.refresh();
	}

	private readonly signInChanges = new vscode.EventEmitter<void>();
	/** Fires when someone signs in or out. */
	readonly onSignInChanged = this.signInChanges.event;

	/** Work that writes the MCP config and installed skills runs one at a time:
	 * refreshes arrive from start-up, sign-in changes, the connectors tab and
	 * the toggles, and used to overlap. */
	private work: Promise<unknown> = Promise.resolve();

	private serial<T>(operation: () => Promise<T>): Promise<T> {
		const run = this.work.then(operation, operation);
		this.work = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	/** Reads identity, routing and the connector catalog from the control plane. */
	refresh(): Promise<void> {
		return this.serial(() => this.refreshNow());
	}

	private async refreshNow(): Promise<void> {
		const token = this.token ?? (await this.daemon.storedArtifactToken());
		this.token = token;
		if (!token) return;
		try {
			const me = await this.get<{
				edition?: string;
				roles?: string[];
				name?: string;
				email?: string;
			}>("/auth/me", token);
			const edition = parseEdition(me.edition);
			await this.context.globalState.update(KEY.server, edition);
			await this.context.globalState.update(
				KEY.admin,
				Array.isArray(me.roles) && me.roles.includes("admin"),
			);
			// Only for the initials on the account button; never sent anywhere.
			await this.context.globalState.update(
				KEY.name,
				typeof me.name === "string" && me.name.trim()
					? me.name.trim()
					: typeof me.email === "string"
						? me.email
						: undefined,
			);
			await this.context.globalState.update(
				KEY.email,
				typeof me.email === "string" && me.email.trim()
					? me.email.trim()
					: undefined,
			);
			this.error = undefined;
			try {
				const policy = parsePolicy(await this.get("/v1/me/policy", token));
				setRoutingTable(policy.routingTable);
				await this.context.globalState.update(
					KEY.learned,
					policy.learnedMemory,
				);
				await this.applyLearnedMemory(policy.learnedMemory);
				await this.context.globalState.update(
					KEY.routing,
					policy.routingTable ?? undefined,
				);
				this.catalog = parseCatalog(await this.get("/v1/mcp-servers", token));
				await this.context.globalState.update(KEY.catalog, this.catalog);
				await this.updateHomeKeys();
			} catch (error) {
				// Tokens issued before the catalog scope existed can't read it.
				this.error = /\b403\b/.test(String(error))
					? "Sign in again to load your team's connectors."
					: `Couldn't load connectors. ${String(error)}`;
			}
			const stored = this.context.globalState.get<string[]>(KEY.enabled);
			const next = initialEnabled(
				this.catalog,
				stored,
				this.context.globalState.get<string[]>(KEY.seen) ?? [],
			);
			await this.context.globalState.update(KEY.enabled, next.enabled);
			await this.context.globalState.update(KEY.seen, next.seen);
			await this.syncConnectors();
		} catch (error) {
			this.output.appendLine(`[edition] ${String(error)}`);
			this.error = "Couldn't reach HitchQuill to load your settings.";
		}
		setEdition(this.effective());
		await this.applyShell();
		this.changed.fire();
	}

	snapshot(): ConnectorsSnapshot {
		const enabled = new Set(
			this.context.globalState.get<string[]>(KEY.enabled) ?? [],
		);
		return {
			edition: this.effective(),
			signedIn: this.signedIn,
			entries: this.catalog.map((entry) => ({
				...entry,
				enabled: enabled.has(entry.id),
			})),
			...(this.error ? { error: this.error } : {}),
		};
	}

	/** The one thing a business user can do to a connector: switch it on or off. */
	setEnabled(id: string, on: boolean): Promise<void> {
		return this.serial(() => this.setEnabledNow(id, on));
	}

	private async setEnabledNow(id: string, on: boolean): Promise<void> {
		if (!this.catalog.some((entry) => entry.id === id)) return;
		const enabled = new Set(
			this.context.globalState.get<string[]>(KEY.enabled) ?? [],
		);
		if (on) enabled.add(id);
		else enabled.delete(id);
		await this.context.globalState.update(KEY.enabled, [...enabled]);
		await this.syncConnectors();
		this.changed.fire();
	}

	/** Developers and admins may open either view; other business users cannot leave theirs. */
	/** Whether the window uses the app layout (the top bar's screens, no editor
	 * tabs). The business view always does; a developer can go back to the
	 * classic editor layout. */
	get appLayout(): boolean {
		return (
			this.effective() === "business" ||
			this.context.globalState.get<string>(KEY.layout) !== "classic"
		);
	}

	/** A developer's choice of layout: the app, or the classic editor window. */
	async setLayout(layout: "app" | "classic"): Promise<void> {
		await this.context.globalState.update(KEY.layout, layout);
		await this.applyShell();
		this.changed.fire();
	}

	async setView(view: Edition): Promise<boolean> {
		if (view === "developer" && !this.canSwitchView) return false;
		await this.context.globalState.update(KEY.view, view);
		setEdition(this.effective());
		await this.applyShell();
		this.changed.fire();
		return true;
	}

	/** Writes the enabled MCP entries into the user's MCP config and installs skills. */
	private async syncConnectors(): Promise<void> {
		rememberCatalogAuthTypes(this.catalog);
		const enabled = new Set(
			this.context.globalState.get<string[]>(KEY.enabled) ?? [],
		);
		const path = join(
			process.env.HITCHQUILL_STATE_HOME ?? homedir(),
			".hitchquill",
			"mcp.json",
		);
		let existing: { mcpServers?: Record<string, Record<string, unknown>> } = {};
		try {
			existing = JSON.parse(await readFile(path, "utf8"));
		} catch {
			/* a missing or unreadable file starts empty; the user's own entries are only ever kept */
		}
		const next = applyCatalogToMcpConfig(existing, this.catalog, enabled);
		if (JSON.stringify(next) !== JSON.stringify(existing)) {
			await mkdir(dirname(path), { recursive: true });
			const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
			try {
				await writeFile(
					temporary,
					`${JSON.stringify(next, null, 2)}\n`,
					"utf8",
				);
				await rename(temporary, path);
			} catch (error) {
				await rm(temporary, { force: true }).catch(() => undefined);
				throw error;
			}
		}
		for (const entry of this.catalog)
			if (entry.kind === "skill")
				await this.syncSkill(entry, enabled.has(entry.id)).catch((error) =>
					this.output.appendLine(
						`[edition] skill ${entry.id}: ${String(error)}`,
					),
				);
	}

	private async syncSkill(entry: CatalogEntry, on: boolean): Promise<void> {
		const directory = join(
			homedir(),
			".hitchquill",
			"skills",
			`catalog-${entry.id}`,
		);
		if (!on) {
			// Only remove what the catalog installed, never a skill the user wrote.
			try {
				await readFile(join(directory, SKILL_MARKER), "utf8");
				await rm(directory, { recursive: true, force: true });
			} catch {
				/* not ours */
			}
			return;
		}
		if (!entry.url?.startsWith("https://")) return;
		// Installed an hour ago or less: it is current enough.
		const installed = await stat(join(directory, SKILL_MARKER)).catch(
			() => undefined,
		);
		if (installed && Date.now() - installed.mtimeMs < SKILL_REFRESH_MS) return;
		const response = await fetch(entry.url, {
			signal: AbortSignal.timeout(15_000),
			redirect: "follow",
		});
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		const text = await response.text();
		if (text.length > MAX_SKILL_BYTES) throw new Error("skill is too large");
		await mkdir(directory, { recursive: true });
		const current = await readFile(join(directory, "SKILL.md"), "utf8").catch(
			() => undefined,
		);
		// Only rewrite what changed; the marker is rewritten either way, which is
		// what dates the last check.
		if (current !== text)
			await writeFile(join(directory, "SKILL.md"), text, "utf8");
		await writeFile(join(directory, SKILL_MARKER), entry.id, "utf8");
	}

	/**
	 * Chat-first window: no activity bar, status bar or panel, with the
	 * Library rail on the left. The previous values of the settings it changes
	 * are kept and restored when the window leaves the business view.
	 */
	private shellWork: Promise<unknown> = Promise.resolve();
	private sidebarTimer?: ReturnType<typeof setTimeout>;

	/** Two view changes in quick succession must not interleave: the second
	 * would see the view as already applied while the first was still saving
	 * what to restore, and leave the developer view with business settings. */
	private applyShell(): Promise<void> {
		const run = this.shellWork.then(
			() => this.applyShellNow(),
			() => this.applyShellNow(),
		);
		this.shellWork = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	private async applyShellNow(): Promise<void> {
		const edition = this.effective();
		await vscode.commands.executeCommand(
			"setContext",
			"hitchquill.edition",
			edition,
		);
		await vscode.commands.executeCommand(
			"setContext",
			"hitchquill.canSwitchToDeveloper",
			this.canSwitchView,
		);
		await vscode.commands.executeCommand(
			"setContext",
			"hitchquill.canSwitchView",
			this.canSwitchView,
		);
		const app = this.appLayout;
		await vscode.commands.executeCommand(
			"setContext",
			"hitchquill.appLayout",
			app,
		);
		await this.updateHomeKeys();
		const state = `${edition}|${app ? "app" : "classic"}`;
		if (this.applied === state) return;
		const first = this.applied === undefined;
		this.applied = state;
		const configuration = vscode.workspace.getConfiguration();
		let restore = this.context.globalState.get<Record<string, unknown>>(
			KEY.restore,
		);
		if (restore) {
			// A setting the business view started to change after the snapshot was
			// taken has no saved original; its default is the best to go back to.
			const missing = Object.keys(BUSINESS_WORKBENCH_SETTINGS).filter(
				(key) => !(key in (restore as Record<string, unknown>)),
			);
			if (missing.length) {
				restore = {
					...restore,
					...Object.fromEntries(missing.map((key) => [key, null])),
				};
				await this.context.globalState.update(KEY.restore, restore);
			}
		}
		if (app) {
			const fresh = !restore;
			if (!restore) {
				const snapshot: Record<string, unknown> = {};
				for (const key of Object.keys(BUSINESS_WORKBENCH_SETTINGS))
					snapshot[key] = configuration.inspect(key)?.globalValue ?? null;
				await this.context.globalState.update(KEY.restore, snapshot);
				restore = snapshot;
			}
			for (const [key, value] of Object.entries(BUSINESS_WORKBENCH_SETTINGS)) {
				// The developer view keeps its own choice of these (as it was before
				// the app layout changed anything).
				const own = edition !== "business" && BUSINESS_ONLY_SETTINGS.has(key);
				const saved = (restore ?? {})[key];
				await configuration
					.update(
						key,
						own ? (saved === null ? undefined : saved) : value,
						vscode.ConfigurationTarget.Global,
					)
					.then(undefined, () => undefined);
			}
			if (!first || fresh) {
				await vscode.commands.executeCommand("workbench.action.closePanel");
				await vscode.commands.executeCommand(
					"workbench.action.closeAuxiliaryBar",
				);
			}
			// Every launch opens on the chat navigator, not whatever sidebar the
			// window was last left on (usually the file Explorer). With the app
			// shell on, the screen showing decides: full-width screens keep no
			// sidebar (shell.ts hitchquill.shell.layout).
			const navigator = () =>
				vscode.commands.executeCommand(
					shellOn()
						? "hitchquill.shell.layout"
						: "workbench.view.extension.hitchquill",
				);
			await navigator().then(undefined, () => undefined);
			// The window restores its last sidebar around now too; look once more
			// after it has settled so the chat navigator is what stays.
			// A view switch restyles the window the same way, so it gets the same
			// second look.
			if (this.sidebarTimer) clearTimeout(this.sidebarTimer);
			this.sidebarTimer = setTimeout(
				() => {
					this.sidebarTimer = undefined;
					// Switched to the classic layout meanwhile: leave the sidebar be.
					if (!this.appLayout) return;
					void navigator().then(undefined, () => undefined);
				},
				first ? 2500 : 600,
			);
			this.sidebarTimer.unref?.();
		} else {
			// Lost or never saved: reset what still holds the app layout's values.
			const back =
				restore ??
				appLayoutLeftovers(
					(key) => configuration.inspect(key)?.globalValue,
					edition === "business" ? undefined : BUSINESS_ONLY_SETTINGS,
				);
			if (!Object.keys(back).length) return;
			if (this.sidebarTimer) clearTimeout(this.sidebarTimer);
			this.sidebarTimer = undefined;
			for (const [key, value] of Object.entries(back))
				await configuration
					.update(
						key,
						value === null ? undefined : value,
						vscode.ConfigurationTarget.Global,
					)
					.then(undefined, () => undefined);
			await this.context.globalState.update(KEY.restore, undefined);
		}
	}

	/** The first-run introduction is a card on the Home tab, not a dialog. */
	introVisible(): boolean {
		return !this.context.globalState.get(KEY.welcomed);
	}

	/** Whether there are connectors to offer in the introduction. */
	hasConnectors(): boolean {
		return this.catalog.length > 0;
	}

	/** What the editor's empty screen needs to know to draw the intro card. */
	private async updateHomeKeys(): Promise<void> {
		await vscode.commands.executeCommand(
			"setContext",
			"hitchquill.homeIntro",
			this.effective() === "business" && this.introVisible(),
		);
		await vscode.commands.executeCommand(
			"setContext",
			"hitchquill.homeIntroConnectors",
			this.hasConnectors(),
		);
		await vscode.commands.executeCommand(
			"setContext",
			"hitchquill.memoryPending",
			pendingMemoryCount(),
		);
	}

	async dismissIntro(): Promise<void> {
		if (!this.introVisible()) return;
		await this.context.globalState.update(KEY.welcomed, true);
		await this.updateHomeKeys();
		this.changed.fire();
	}

	/** Brings the introduction card back. */
	async showWelcome(): Promise<boolean> {
		// The introduction is part of the business view; the developer view has
		// none, and resetting the flag there would make it pop up later.
		if (this.effective() !== "business") return false;
		await this.context.globalState.update(KEY.welcomed, false);
		await this.updateHomeKeys();
		this.changed.fire();
		return true;
	}

	async sampleChat(): Promise<void> {
		const pick = await showQuickPick(
			SAMPLE_PROMPTS.map((label) => ({ label })),
			{ title: "Pick something to try", placeHolder: "Choose a sample" },
		);
		// Closing the picker means "not now": it must not start a chat.
		if (!pick) return;
		await vscode.commands.executeCommand("hitchquill.newChat");
		await vscode.env.clipboard.writeText(pick.label);
		void vscode.window.showInformationMessage(
			"The sample is on your clipboard. Paste it into the message box and press Enter.",
		);
	}

	private async get<T>(path: string, token: string): Promise<T> {
		const response = await fetch(`${artifactServerUrl()}${path}`, {
			headers: { authorization: `Bearer ${token}`, accept: "application/json" },
			redirect: "manual",
			signal: AbortSignal.timeout(10_000),
		});
		if (!response.ok) throw new Error(`HTTP ${response.status} for ${path}`);
		return (await response.json()) as T;
	}
}

export type MyFeedbackItem = {
	id: string;
	text: string;
	status: "open" | "in_progress" | "resolved" | "wont_fix";
	attachments: Array<{ id: string; name: string; sizeBytes: number }>;
	replies: Array<{
		id: string;
		name?: string;
		/** Who wrote it: the sender (you) or the team. */
		author: "user" | "team";
		text: string;
		createdAt: string;
	}>;
	createdAt: string;
	lastActivityAt: string;
};
export type MyFeedback = {
	signedIn: boolean;
	items: MyFeedbackItem[];
	error?: string;
};

/** Registers the edition commands. */
export function registerEditionCommands(
	context: vscode.ExtensionContext,
	service: EditionService,
): void {
	const home = new BusinessHome(context, service);
	home.start();
	context.subscriptions.push(
		// The Menu button opens the Home as a tab. When no editor is open the
		// window shows the same Home as its default screen, drawn by the editor.
		home,
		// The editor's empty screen draws the waiting count from this key.
		onPendingMemoryChanged(() => {
			void vscode.commands.executeCommand(
				"setContext",
				"hitchquill.memoryPending",
				pendingMemoryCount(),
			);
		}),
		vscode.commands.registerCommand("hitchquill.businessMenu", () =>
			home.show(),
		),
		// Bound to the shortcuts business users never need (terminal, explorer…).
		vscode.commands.registerCommand("hitchquill.noop", () => undefined),
		vscode.commands.registerCommand("hitchquill.refreshCatalog", () =>
			service.refresh(),
		),
		vscode.commands.registerCommand("hitchquill.openDashboard", () =>
			vscode.env.openExternal(vscode.Uri.parse(artifactServerUrl(), true)),
		),
		vscode.commands.registerCommand("hitchquill.sendFeedback", () =>
			service.sendFeedback(),
		),
		vscode.commands.registerCommand("hitchquill.showWelcome", async () => {
			if (!(await service.showWelcome())) {
				void vscode.window.showInformationMessage(
					"The welcome introduction is part of the business view.",
				);
				return;
			}
			// The empty screen shows the card by itself; with editors open, bring
			// the Home tab forward instead.
			if (vscode.window.tabGroups.all.some((group) => group.tabs.length))
				home.show();
		}),
		// The intro card on the editor's empty screen. Nothing here starts a
		// chat unless a sample was actually picked.
		vscode.commands.registerCommand("hitchquill.homeIntro.dismiss", () =>
			service.dismissIntro(),
		),
		vscode.commands.registerCommand(
			"hitchquill.homeIntro.connectors",
			async () => {
				await service.dismissIntro();
				await vscode.commands.executeCommand(
					"hitchquill.openLibrary",
					"connectors",
				);
			},
		),
		vscode.commands.registerCommand("hitchquill.homeIntro.sample", async () => {
			await service.dismissIntro();
			await service.sampleChat();
		}),
		vscode.commands.registerCommand("hitchquill.useClassicLayout", () =>
			service.setLayout("classic"),
		),
		vscode.commands.registerCommand("hitchquill.useAppLayout", () =>
			service.setLayout("app"),
		),
		vscode.commands.registerCommand("hitchquill.switchToBusinessView", () =>
			service.setView("business"),
		),
		vscode.commands.registerCommand(
			"hitchquill.switchToDeveloperView",
			async () => {
				if (!(await service.setView("developer")))
					void vscode.window.showInformationMessage(
						"Your account uses the business view.",
					);
			},
		),
	);
	void currentEdition;
}
