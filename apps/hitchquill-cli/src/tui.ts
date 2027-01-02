import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { emitKeypressEvents, type Interface } from "node:readline";
import { createInterface } from "node:readline/promises";
import type { HitchQuillClient, RunHandle } from "@hitchquill/client";
import { discoverRuntimeHooks } from "@hitchquill/core/hook-runtime";
import {
	acceptEntry,
	dismissEntry,
	learnedMemoryPath,
	pendingSuggestions,
	pruneLearned,
	readLearnedMemory,
	updateLearnedMemory,
} from "@hitchquill/core/learned-memory";
import type { AgentEvent, ClarificationQuestion } from "@hitchquill/protocol";
import {
	type Attachment,
	CHAT_MODES,
	chatSlash,
	describeTurns,
	PERMISSION_MODES,
	rewindToTurn,
	transcriptOf,
	userTurns,
} from "./commands/chat.js";
import { addMemory, listMemory } from "./commands/memory.js";
import {
	loadReviewInstructions,
	parseReviewArgs,
	reviewPrompt,
} from "./review.js";
import {
	chatChanges,
	clipboardImage,
	type FileChange,
	failureOf,
	type ImageAttachment,
	isImagePath,
	jsonOf,
	notifyDesktop,
	openExternal,
	readImage,
	revertHunks,
	runCli,
} from "./tui/app.js";
import { LineEditor } from "./tui/editor.js";
import { inline } from "./tui/markdown.js";
import { besideMascot, MASCOT_WIDTH } from "./tui/mascot.js";
import { LiveScreen } from "./tui/screen.js";
import {
	type CliSettings,
	loadSettings,
	runStatusLine,
	saveSettings,
	settingsPath,
} from "./tui/settings.js";
import {
	fileSuggestions,
	SLASH_COMMANDS,
	type Suggestion,
	slashSuggestions,
	workspaceFiles,
} from "./tui/suggest.js";
import {
	compactNumber,
	displayWidth,
	type Palette,
	palette,
	plural,
	stripAnsi,
	truncate,
} from "./tui/text.js";
import {
	type BusyView,
	colorDiffLine,
	type DialogView,
	entryRows,
	hang,
	type LiveView,
	liveRows,
	StreamedAnswer,
	type TodoItem,
	todoText,
} from "./tui/view.js";
import { type VimState, vimKey } from "./tui/vim.js";

export { LineEditor } from "./tui/editor.js";

export type TuiState = {
	sessionId: string;
	mode: string;
	model?: string;
	permission: string;
	/** The chat's permission mode (`/perm`); unset until the user picks one. */
	permissionMode?: string;
	/** Files and skills for the next message (`/attach`, `/skill`). */
	attachments?: Attachment[];
	contextPercent?: number;
	queueDepth: number;
	version?: string;
	cwd?: string;
	effort?: string;
	transcript: string[];
	input: string;
	cursor: number;
	status: string;
};

export type TuiPreferences = {
	flat: boolean;
	color: boolean;
	reducedMotion: boolean;
	columns: number;
	rows: number;
};

export const EFFORTS = [
	"none",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const;

/** The transcript line for a tool call. A command says what it does in a few
 * words (its description); the approval and its reason still show the command
 * itself. Every other tool shows its reason. A target (the file read, the
 * command run) goes in brackets after the tool's name. */
export function toolLine(
	request: { tool: string; description?: string },
	reason: string,
	target?: string,
): string {
	const said =
		request.tool === "run" && request.description
			? request.description
			: reason;
	return `tool ${request.tool}${target ? `(${target})` : ""}: ${said}`;
}

/** An argument as a shell would need it typed: bare when it is plain,
 * otherwise in single quotes, so `python3 -c 'a; b'` reads as one command. */
export function shellArg(arg: string): string {
	if (arg !== "" && /^[\w@%+=:,./-]+$/.test(arg)) return arg;
	return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** A command and its arguments as one line someone could paste. */
export function shellLine(command: string, args: readonly string[]): string {
	return [command, ...args.map(shellArg)].join(" ");
}

/** What a tool call is about, for its title: the file, the command, the
 * search. Cut to one short line. */
export function toolTarget(
	request: Record<string, unknown>,
): string | undefined {
	const pick = (key: string) =>
		typeof request[key] === "string" ? (request[key] as string) : undefined;
	let target: string | undefined;
	if (request.tool === "run") {
		const args = Array.isArray(request.args) ? (request.args as string[]) : [];
		const command = pick("command");
		target = command ? shellLine(command, args) : undefined;
	} else
		target =
			pick("path") ??
			pick("pattern") ??
			pick("query") ??
			pick("url") ??
			pick("name") ??
			pick("description");
	if (!target) return undefined;
	const line = target.replace(/\s+/g, " ").replaceAll(")", "\u2009)").trim();
	return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

/** Tools whose call is shown some other way (a dialog, the to-do list) or
 * is not worth a line. */
const QUIET_TOOLS = new Set([
	"askUser",
	"updatePlan",
	"proposePlan",
	"showMockup",
]);

const VERBS: Record<string, string> = {
	run: "Running",
	readFile: "Reading",
	readDocument: "Reading",
	writeFile: "Writing",
	applyPatch: "Editing",
	searchReplace: "Editing",
	editBatch: "Editing",
	grepSearch: "Searching",
	glob: "Searching",
	semanticSearch: "Searching",
	webSearch: "Searching",
	webFetch: "Fetching",
	task: "Delegating",
	chatTask: "Delegating",
	waitFor: "Waiting",
};

/** Said to the model when the person turns an approval down from the
 * terminal: they will type what to do instead. */
export const TERMINAL_DENIAL =
	"The person declined this in the terminal. Do not retry it; stop and wait for their next message, which says what to do instead.";

type Dialog = {
	title: string;
	body: string[];
	items: Array<{ label: string; detail?: string }>;
	selected: number;
	checked?: Set<number>;
	hint: string;
	tone?: "warning" | "normal";
	/** Set for a box whose body scrolls (pgup/pgdn): the first row shown. */
	bodyOffset?: number;
	/** Index of an item that opens a text answer instead of choosing. */
	typeItem?: number;
	typing?: { prompt: string; editor: LineEditor };
	choose(index: number): void | Promise<void>;
	type?(text: string): void | Promise<void>;
	cancel(): void | Promise<void>;
};

type Options = {
	client: HitchQuillClient;
	workspace: string;
	sessionId: string;
	mode: string;
	model?: string;
	permission: string;
	version?: string;
	effort?: string;
	screenReader?: boolean;
	noColor?: boolean;
	reducedMotion?: boolean;
	/** Load this chat's messages first (`--resume`, `--continue`). */
	resume?: boolean;
	/** Open the resume picker first (`--resume` without an id). */
	pickResume?: boolean;
	/** Sent as the first message (`hqai chat "fix the build"`). */
	initialPrompt?: string;
	/** Where a new chat works: its own worktree (the app's default) or the
	 * folder the chat was opened in. */
	worktree?: "new" | "shared";
	/** The CLI's entry file, for running its own commands (cloud, schedule). */
	cliEntry?: string;
	/** The models the person can pick (`/model`). */
	listModels?: () => Promise<Array<{ id: string; detail?: string }>>;
	/** Desktop notification when a long run ends. */
	notify?: boolean;
};

/** The agent changes (or asks to describe changing) a scheduled task. */
type ScheduledEvent = Extract<AgentEvent, { action: string; task: string }>;

type MadeItem = {
	kind: "canvas" | "mockup" | "image" | "artifact" | "cloud task" | "file";
	label: string;
	target: string;
};

type WorkPlace = {
	mode: "new" | "existing" | "shared";
	path: string;
	branch: string;
	baseCommit: string;
};

export async function runPersistentTui(options: Options): Promise<number> {
	const chat = new Chat(options, await loadSettings());
	return chat.run();
}

class Chat {
	readonly state: TuiState;
	private readonly prefs: TuiPreferences;
	private readonly paint: Palette;
	private readonly screen = new LiveScreen(process.stdout);
	private readonly history: string[] = [];
	private readonly historyPath = resolve(
		homedir(),
		".hitchquill",
		"cli-history",
	);
	private editor: LineEditor;
	private files: string[] = [];
	// Transcript printing: entries fully in scrollback, and rows printed of
	// the entry after them (an answer still streaming).
	private committed = 0;
	private partialRows = 0;
	private answer?: StreamedAnswer;
	private streamingOpen = false;
	private streamingRun?: string;
	private flatPrinted = 0;
	// Runs: the ones streaming now, and follow-ups not started yet.
	private readonly active = new Set<string>();
	private readonly followed = new Set<string>();
	private queued: Array<{ runId: string; text: string }> = [];
	private busy?: BusyView;
	private todos?: TodoItem[];
	private outputTail: string[] = [];
	private tokens = 0;
	private spentUsd?: number;
	private budgetUsd?: number;
	private dialogs: Dialog[] = [];
	private suggestions?: { items: Suggestion[]; selected: number; key: string };
	private dismissedSuggestions?: string;
	private search?: { query: string; match?: string; before: number };
	private shortcuts = false;
	private notice?: string;
	private noticeTimer?: NodeJS.Timeout;
	private expanded = false;
	private lastCtrlC = 0;
	private lastEscape = 0;
	private frame = 0;
	private ticker?: NodeJS.Timeout;
	private pasting?: string;
	private shellContext: Attachment[] = [];
	private closed = false;
	private images: ImageAttachment[] = [];
	private workPlace?: WorkPlace;
	private worktree: "new" | "shared";
	/** /worktree was used: the choice is sent outright, not as a default. */
	private worktreeChosen = false;
	private notify: boolean;
	/** Files HitchQuill changed, newest last: what /undo restores. */
	private checkpoints: Array<{ id: string; paths: string[] }> = [];
	private finish?: () => void;
	private lastPrompt?: string;
	private madeItems: MadeItem[] = [];
	private unsubscribe: Array<() => void> = [];

	/** What /config saves (~/.hitchquill/cli-settings.json). */
	private settings: CliSettings;
	/** Vim mode's state, while /vim is on. */
	private vim?: VimState;
	/** The status line command's last output, and whether one is running. */
	private statusLine?: string;
	private statusLineRunning = false;
	private statusLineAgain = false;

	constructor(
		private readonly options: Options,
		settings: CliSettings = {},
	) {
		this.settings = settings;
		const flat =
			options.screenReader ||
			process.env.HITCHQUILL_SCREEN_READER === "true" ||
			process.env.TERM === "dumb";
		this.prefs = {
			flat: Boolean(flat),
			color: !options.noColor && !process.env.NO_COLOR,
			reducedMotion:
				Boolean(options.reducedMotion) ||
				process.env.HITCHQUILL_REDUCED_MOTION === "true" ||
				settings.reducedMotion === true,
			columns: process.stdout.columns ?? 80,
			rows: process.stdout.rows ?? 24,
		};
		this.paint = palette(this.prefs.color && !this.prefs.flat);
		this.state = {
			sessionId: options.sessionId,
			mode: options.mode,
			model: options.model,
			permission: options.permission,
			queueDepth: 0,
			version: options.version,
			effort: options.effort,
			cwd: displayPath(options.workspace),
			transcript: [],
			input: "",
			cursor: 0,
			status: "ready",
		};
		this.editor = new LineEditor(this.history);
		this.worktree = options.worktree ?? "new";
		this.notify = (options.notify ?? true) && settings.notify !== false;
		if (settings.vim) this.vim = { mode: "insert" };
	}

	/** Where this chat works: its worktree once it has one. */
	private get cwd(): string {
		return this.workPlace?.path ?? this.options.workspace;
	}

	private setWorkPlace(place: WorkPlace | null | undefined): void {
		const before = this.workPlace?.path;
		this.workPlace = place ?? undefined;
		this.state.cwd = displayPath(this.cwd);
		if (place && place.path !== before) {
			if (place.mode !== "shared")
				this.say(
					`notice: Working in its own worktree on branch ${this.paint.bold(place.branch)} · ${displayPath(place.path)} · /changes reviews what it changes`,
				);
			void workspaceFiles(place.path).then((files) => {
				this.files = files;
			});
		}
	}

	private get width(): number {
		return Math.max(20, this.prefs.columns);
	}

	async run(): Promise<number> {
		this.history.push(...(await readHistory(this.historyPath)));
		this.editor = new LineEditor(this.history);
		void workspaceFiles(this.options.workspace).then((files) => {
			this.files = files;
		});
		const { client } = this.options;
		this.unsubscribe.push(
			client.onChildApprovalRequest((sessionId, runId, event) => {
				if (sessionId === this.state.sessionId)
					this.approval(event, runId, true);
			}),
			client.onWorkLocationChanged((sessionId, location) => {
				if (sessionId === this.state.sessionId) {
					this.setWorkPlace(location);
					this.render();
				}
			}),
			client.onUnfollowedRunStart((sessionId, runId) => {
				if (sessionId !== this.state.sessionId || this.followed.has(runId))
					return;
				void client
					.followRun({ sessionId, runId })
					.then((handle) => this.follow(handle))
					.catch(() => undefined);
			}),
		);
		if (this.options.resume) await this.load(this.state.sessionId, false);
		else await this.loadWorkPlace();
		this.refreshStatusLine();
		const done = new Promise<void>((resolveDone) => {
			this.finish = resolveDone;
		});
		if (this.prefs.flat) this.startFlat();
		else this.startRaw();
		this.printWelcome();
		if (this.prefs.flat) {
			this.render();
			process.stdout.write("> ");
		}
		void this.memorySuggestions(true).catch(() => undefined);
		if (this.options.pickResume)
			await this.resumePicker().catch(() => undefined);
		if (this.options.initialPrompt)
			void this.submit(this.options.initialPrompt);
		await done;
		return 0;
	}

	// -------------------------------------------------------------------
	// Terminal set-up and teardown

	private startRaw(): void {
		const stdin = process.stdin;
		// A lone Esc is told apart from an arrow key's escape sequence by a
		// pause; readline's default (500 ms) makes Esc feel stuck.
		emitKeypressEvents(stdin, {
			escapeCodeTimeout: 40,
		} as unknown as Interface);
		stdin.setRawMode?.(true);
		stdin.resume();
		// Bracketed paste: a pasted newline is text, not Enter.
		process.stdout.write("\u001b[?2004h");
		stdin.on("keypress", this.keypress);
		process.stdout.on("resize", this.resize);
		process.on("SIGCONT", this.resume);
		this.render();
	}

	private startFlat(): void {
		const input = createInterface({
			input: process.stdin,
			output: process.stdout,
			terminal: false,
		});
		input.on("line", (line) => void this.flatLine(line));
		input.on("close", () => this.close());
	}

	private resize = (): void => {
		this.prefs.columns = process.stdout.columns ?? this.prefs.columns;
		this.prefs.rows = process.stdout.rows ?? this.prefs.rows;
		// The terminal re-flowed what was on screen; print it again at the
		// new width, like Claude Code.
		clearTimeout(this.resizeTimer);
		this.resizeTimer = setTimeout(() => this.reprint(), 60);
	};
	private resizeTimer?: NodeJS.Timeout;

	private resume = (): void => {
		process.stdin.setRawMode?.(true);
		process.stdout.write("\u001b[?2004h");
		this.reprint();
	};

	private close(): void {
		if (this.closed) return;
		for (const stop of this.unsubscribe) stop();
		clearInterval(this.ticker);
		clearTimeout(this.doneTimer);
		this.done = undefined;
		this.streamingOpen = false;
		this.dialogs = [];
		this.busy = undefined;
		this.render();
		this.closed = true;
		if (!this.prefs.flat) {
			process.stdin.off("keypress", this.keypress);
			process.stdout.off("resize", this.resize);
			process.off("SIGCONT", this.resume);
			this.screen.release();
			process.stdout.write("\u001b[?2004l");
			process.stdin.setRawMode?.(false);
			process.stdin.pause();
		}
		const cost = this.spentUsd ? ` · spent $${this.spentUsd.toFixed(2)}` : "";
		const resume = this.paint.dim(
			`Resume this chat with: hqai chat --resume ${this.state.sessionId}${cost}`,
		);
		process.stdout.write(
			this.prefs.flat || this.width < MASCOT_WIDTH + 30
				? `${resume}\n`
				: `${besideMascot("resting", this.paint, ["", resume]).join("\n")}\n`,
		);
		this.finish?.();
	}

	// -------------------------------------------------------------------
	// Drawing

	private printWelcome(): void {
		const { paint } = this;
		const inner = Math.min(this.width - 4, 64);
		const line = (text: string) =>
			`${paint.accent("│")} ${padEnd(text, inner)} ${paint.accent("│")}`;
		const model = this.state.model ?? "Auto";
		const welcome = [
			paint.accent(`╭${"─".repeat(inner + 2)}╮`),
			...(inner >= MASCOT_WIDTH + 24
				? besideMascot("ready", paint, [
						"",
						`Welcome to ${paint.bold("HitchQuill")}${this.state.version ? paint.dim(` v${this.state.version}`) : ""}`,
						paint.dim("/help for help, ? for shortcuts"),
					]).map(line)
				: [
						line(
							`${paint.accent("✻")} Welcome to ${paint.bold("HitchQuill")}${this.state.version ? paint.dim(` v${this.state.version}`) : ""}`,
						),
						line(""),
						line(paint.dim(`  /help for help, ? for shortcuts`)),
					]),
			line(""),
			line(paint.dim(`  cwd: ${truncate(this.state.cwd ?? "", inner - 7)}`)),
			line(
				paint.dim(
					`  ${model} · ${this.state.effort ?? "default"} effort · ${this.state.mode} mode`,
				),
			),
			paint.accent(`╰${"─".repeat(inner + 2)}╯`),
		];
		if (this.prefs.flat) {
			process.stdout.write(
				`HitchQuill${this.state.version ? ` v${this.state.version}` : ""} · ${model} · ${this.state.mode} mode · ${this.state.cwd}\nEnter sends. Type /help for commands; answer a question by its number.\n`,
			);
			return;
		}
		this.welcome = welcome;
		this.reprint();
	}
	private welcome: string[] = [];

	/** Clears the screen and prints the whole transcript again. */
	private reprint(): void {
		if (this.prefs.flat) {
			this.render();
			return;
		}
		this.screen.reset();
		this.committed = 0;
		this.partialRows = 0;
		this.render(this.welcome);
	}

	private renderOptions() {
		return { width: this.width, paint: this.paint, expanded: this.expanded };
	}

	render(prefix: string[] = []): void {
		if (this.closed && !this.prefs.flat) return;
		if (this.prefs.flat) {
			this.renderFlat();
			return;
		}
		const transcript = this.state.transcript;
		if (transcript.length < this.committed) {
			// The transcript was replaced (rewind, /clear, resume).
			this.reprint();
			return;
		}
		const options = this.renderOptions();
		const rows = [...prefix];
		while (this.committed < transcript.length) {
			const entry = transcript[this.committed] as string;
			const streaming =
				this.streamingOpen &&
				this.committed === transcript.length - 1 &&
				entry.startsWith("assistant: ");
			if (streaming) {
				if (!this.partialRows || !this.answer?.continues(entry, options)) {
					// From the top, less what is already on the screen.
					this.answer = new StreamedAnswer(options);
					const all = this.answer.next(entry);
					rows.push(...all.slice(this.partialRows));
					this.partialRows = all.length;
				} else {
					const added = this.answer.next(entry);
					rows.push(...added);
					this.partialRows += added.length;
				}
				break;
			}
			rows.push(...entryRows(entry, options).slice(this.partialRows));
			this.partialRows = 0;
			this.answer = undefined;
			this.committed += 1;
		}
		const { rows: live, cursor } = liveRows(
			this.liveView(),
			this.width,
			this.prefs.rows,
			this.paint,
		);
		this.screen.draw(rows, live, cursor);
	}

	private renderFlat(): void {
		const transcript = this.state.transcript;
		if (transcript.length < this.flatPrinted) this.flatPrinted = 0;
		const ready = this.streamingOpen
			? transcript.length - 1
			: transcript.length;
		const pending = transcript.slice(this.flatPrinted, ready);
		if (pending.length)
			process.stdout.write(`${pending.map(flatEntry).join("\n")}\n`);
		this.flatPrinted = Math.max(this.flatPrinted, ready);
	}

	private liveView(): LiveView {
		const dialog = this.dialogs[0];
		const entry = this.state.transcript.at(-1);
		let streaming: string[] | undefined;
		if (this.streamingOpen && entry?.startsWith("assistant: ")) {
			const tail = entry.slice(Math.max(11, entry.lastIndexOf("\n") + 1));
			if (tail)
				streaming = this.partialRows
					? hang("  ", [inline(tail, this.paint)], this.width)
					: ["", ...hang("⏺ ", [inline(tail, this.paint)], this.width)];
		}
		const mode = this.state.permissionMode ?? "review";
		const label =
			PERMISSION_MODES.find((item) => item.id === mode)?.label ?? mode;
		const right = [
			...(this.state.mode !== "agent" ? [`${this.state.mode} mode`] : []),
			...(this.state.contextPercent !== undefined &&
			this.state.contextPercent >= 50
				? [`context ${this.state.contextPercent.toFixed(0)}%`]
				: []),
			...(this.spentUsd
				? [
						`$${this.spentUsd.toFixed(2)}${this.budgetUsd ? ` of $${this.budgetUsd}` : ""}`,
					]
				: []),
			...(this.workPlace && this.workPlace.mode !== "shared"
				? [`⎇ ${this.workPlace.branch}`]
				: []),
			this.state.model ?? "Auto",
		].join(" · ");
		const attached = [
			...(this.state.attachments?.length
				? [plural(this.state.attachments.length, "attachment")]
				: []),
			...(this.images.length ? [plural(this.images.length, "image")] : []),
		]
			.map((part) => ` · ${part}`)
			.join("");
		return {
			streaming,
			outputTail: this.outputTail,
			todos: this.busy ? this.todos : undefined,
			busy: this.busy,
			...(this.done && this.done.until > Date.now()
				? { done: { took: this.done.took } }
				: {}),
			queued: this.queued.map((item) => item.text),
			dialog: dialog ? dialogView(dialog) : undefined,
			input: this.editor.value,
			cursor: this.editor.cursor,
			placeholder: this.busy
				? "Type to steer HitchQuill while it works"
				: undefined,
			suggestions: this.suggestions
				? {
						items: this.suggestions.items.map((item) => ({
							label: item.label,
							detail: item.detail,
						})),
						selected: this.suggestions.selected,
					}
				: undefined,
			search: this.search
				? { query: this.search.query, match: this.search.match }
				: undefined,
			shortcuts: this.shortcuts,
			notice: this.notice,
			footerLeft: `${this.vim ? `-- ${this.vim.mode.toUpperCase()} -- · ` : ""}${mode === "review" ? "? for shortcuts" : `⏵⏵ ${label.toLowerCase()} on`} (shift+tab to cycle)${attached}`,
			footerRight: right,
			footerWarning: mode === "unrestricted",
			...(this.statusLine ? { statusLine: this.statusLine } : {}),
			frame: this.frame,
		};
	}

	private say(...lines: string[]): void {
		this.closeStream();
		this.state.transcript.push(...lines);
		if (this.state.transcript.length > 10_000) {
			const drop = this.state.transcript.length - 10_000;
			this.state.transcript.splice(0, drop);
			this.committed = Math.max(0, this.committed - drop);
			this.flatPrinted = Math.max(0, this.flatPrinted - drop);
		}
	}

	private closeStream(): void {
		this.streamingOpen = false;
	}

	private flash(text: string, ms = 2_500): void {
		this.notice = text;
		clearTimeout(this.noticeTimer);
		this.noticeTimer = setTimeout(() => {
			this.notice = undefined;
			this.render();
		}, ms);
	}

	// -------------------------------------------------------------------
	// Keys

	private keypress = (
		text: string | undefined,
		key: {
			name?: string;
			ctrl?: boolean;
			meta?: boolean;
			shift?: boolean;
			sequence?: string;
		} = {},
	): void => {
		try {
			this.handleKey(text, key);
		} catch (error) {
			this.say(
				`error: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		this.render();
	};

	private handleKey(
		text: string | undefined,
		key: {
			name?: string;
			ctrl?: boolean;
			meta?: boolean;
			shift?: boolean;
			sequence?: string;
		},
	): void {
		if (key.name === "paste-start") {
			this.pasting = "";
			return;
		}
		if (key.name === "paste-end") {
			const pasted = this.pasting ?? "";
			this.pasting = undefined;
			const dialog = this.dialogs[0];
			if (dialog?.typing)
				dialog.typing.editor.insert(pasted.replace(/\s+/g, " "));
			else if (!dialog && looksLikeImagePath(pasted))
				// A dragged-in image file arrives as its path: attach it.
				void this.attachImage(unquotePath(pasted.trim()));
			else if (!dialog) this.editor.paste(pasted);
			this.refreshSuggestions();
			return;
		}
		if (this.pasting !== undefined) {
			this.pasting +=
				key.name === "return" || key.name === "enter" ? "\n" : (text ?? "");
			return;
		}
		if (key.ctrl && key.name === "c") {
			this.ctrlC();
			return;
		}
		if (key.ctrl && key.name === "z") {
			this.suspend();
			return;
		}
		if (key.ctrl && key.name === "l") {
			this.reprint();
			return;
		}
		if (key.ctrl && key.name === "o") {
			this.expanded = !this.expanded;
			this.flash(
				this.expanded
					? "Showing full tool output (ctrl+o to fold)"
					: "Folded tool output",
			);
			this.reprint();
			return;
		}
		const dialog = this.dialogs[0];
		if (dialog) {
			this.dialogKey(dialog, text, key);
			return;
		}
		if (this.search) {
			this.searchKey(text, key);
			return;
		}
		// Vim mode: Esc goes to normal mode, where keys move and edit. With a
		// menu open, or nothing typed while a run works, Esc keeps its usual
		// meaning (close the menu, interrupt).
		if (
			this.vim &&
			!this.suggestions &&
			!this.shortcuts &&
			!(
				key.name === "escape" &&
				this.vim.mode === "insert" &&
				!this.editor.value &&
				this.active.size
			) &&
			vimKey(this.editor, this.vim, text, key) === "handled"
		) {
			this.refreshSuggestions();
			return;
		}
		if (key.name === "escape") {
			this.escape();
			return;
		}
		if (key.shift && key.name === "tab") {
			this.cyclePermission();
			return;
		}
		if (key.ctrl && key.name === "d") {
			if (!this.editor.value) {
				this.close();
				return;
			}
			this.editor.deleteForward();
			return;
		}
		if (key.ctrl && key.name === "r") {
			this.search = { query: "", before: this.history.length };
			return;
		}
		if (key.ctrl && key.name === "v") {
			void this.attachImage();
			return;
		}
		const menu = this.suggestions;
		if (menu && (key.name === "up" || key.name === "down")) {
			const count = menu.items.length;
			menu.selected =
				(menu.selected + (key.name === "up" ? -1 : 1) + count) % count;
			return;
		}
		if (menu && key.name === "tab") {
			this.acceptSuggestion(menu);
			return;
		}
		if (key.name === "return") {
			if (
				menu &&
				this.editor.token()?.text !== menu.items[menu.selected]?.value
			) {
				// Enter on a menu takes the highlighted entry; a command with
				// nothing more to type runs straight away.
				const choice = menu.items[menu.selected];
				this.acceptSuggestion(menu);
				const command = SLASH_COMMANDS.find(
					(item) => item.name === choice?.value,
				);
				if (!command || command.args) return;
			}
			if (key.meta || key.shift) {
				this.editor.insert("\n");
				return;
			}
			const before = this.editor.value.slice(0, this.editor.cursor);
			if (before.endsWith("\\")) {
				this.editor.backspace();
				this.editor.insert("\n");
				return;
			}
			const value = this.editor.expanded();
			this.editor.clear();
			this.suggestions = undefined;
			this.shortcuts = false;
			void this.submit(value);
			return;
		}
		if (key.name === "enter" || (key.ctrl && key.name === "j"))
			this.editor.insert("\n");
		else if (key.name === "backspace") {
			if (key.meta || key.ctrl) this.editor.deleteWordBack();
			else this.editor.backspace();
		} else if (key.name === "delete") this.editor.deleteForward();
		else if (key.ctrl && key.name === "a") this.editor.lineStart();
		else if (key.ctrl && key.name === "e") this.editor.lineEnd();
		else if (key.name === "home") this.editor.lineStart();
		else if (key.name === "end") this.editor.lineEnd();
		else if (key.ctrl && key.name === "k") this.editor.killToLineEnd();
		else if (key.ctrl && key.name === "u") this.editor.killToLineStart();
		else if (key.ctrl && key.name === "w") this.editor.deleteWordBack();
		else if (key.ctrl && key.name === "b") this.editor.move(-1);
		else if (key.ctrl && key.name === "f") this.editor.move(1);
		else if (
			(key.meta && key.name === "b") ||
			((key.meta || key.ctrl) && key.name === "left")
		)
			this.editor.wordLeft();
		else if (
			(key.meta && key.name === "f") ||
			((key.meta || key.ctrl) && key.name === "right")
		)
			this.editor.wordRight();
		else if (key.meta && key.name === "d") {
			const start = this.editor.cursor;
			this.editor.wordRight();
			const end = this.editor.cursor;
			this.editor.value =
				this.editor.value.slice(0, start) + this.editor.value.slice(end);
			this.editor.cursor = start;
		} else if (key.name === "left") this.editor.move(-1);
		else if (key.name === "right") this.editor.move(1);
		else if (key.name === "up" || (key.ctrl && key.name === "p")) {
			if (!this.editor.lineUp()) this.editor.historyMove(-1);
		} else if (key.name === "down" || (key.ctrl && key.name === "n")) {
			if (!this.editor.lineDown()) this.editor.historyMove(1);
		} else if (key.name === "tab") {
			// Nothing to complete: Tab is not a character in the prompt.
		} else if (text === "?" && !this.editor.value) {
			this.shortcuts = !this.shortcuts;
			return;
		} else if (
			text &&
			!key.ctrl &&
			!(key.meta && text.length === 1 && key.name)
		) {
			this.editor.insert(text.replace(/\r/g, "\n"));
		}
		this.shortcuts = false;
		this.refreshSuggestions();
	}

	private refreshSuggestions(): void {
		const token = this.editor.token();
		const key = token ? `${token.kind}${token.text}` : "";
		if (!token || this.dismissedSuggestions === key) {
			this.suggestions = undefined;
			return;
		}
		this.dismissedSuggestions = undefined;
		const items =
			token.kind === "/"
				? slashSuggestions(token.text)
				: fileSuggestions(token.text, this.files);
		if (
			!items.length ||
			(items.length === 1 &&
				items[0]?.value === token.text &&
				token.kind === "@")
		) {
			this.suggestions = undefined;
			return;
		}
		const previous =
			this.suggestions?.key === key ? this.suggestions.selected : 0;
		this.suggestions = {
			items,
			selected: Math.min(previous, items.length - 1),
			key,
		};
	}

	private acceptSuggestion(menu: {
		items: Suggestion[];
		selected: number;
	}): void {
		const choice = menu.items[menu.selected];
		if (!choice) return;
		this.editor.accept(choice.value);
		this.suggestions = undefined;
		this.refreshSuggestions();
	}

	private searchKey(
		text: string | undefined,
		key: { name?: string; ctrl?: boolean; meta?: boolean },
	): void {
		const search = this.search;
		if (!search) return;
		const find = (before: number) => {
			const probe = new LineEditor(this.history);
			const match = search.query
				? probe.reverseSearch(search.query, before)
				: undefined;
			search.match = match;
			if (match !== undefined) search.before = probe.lastSearchIndex;
		};
		if (key.name === "escape" || (key.ctrl && key.name === "g")) {
			this.search = undefined;
			return;
		}
		if (key.ctrl && key.name === "r") {
			find(search.before);
			return;
		}
		if (
			key.name === "return" ||
			key.name === "tab" ||
			key.name === "left" ||
			key.name === "right"
		) {
			if (search.match !== undefined) this.editor.set(search.match);
			this.search = undefined;
			return;
		}
		if (key.name === "backspace") search.query = search.query.slice(0, -1);
		else if (text && !key.ctrl && !key.meta) search.query += text;
		else return;
		find(this.history.length);
	}

	private dialogKey(
		dialog: Dialog,
		text: string | undefined,
		key: { name?: string; ctrl?: boolean; meta?: boolean },
	): void {
		if (dialog.typing) {
			const editor = dialog.typing.editor;
			if (key.name === "escape") {
				dialog.typing = undefined;
				return;
			}
			if (key.name === "return") {
				const value = editor.value.trim();
				if (!value) return;
				dialog.typing = undefined;
				this.closeDialog(dialog);
				void dialog.type?.(value);
				return;
			}
			if (key.name === "backspace") editor.backspace();
			else if (key.name === "left") editor.move(-1);
			else if (key.name === "right") editor.move(1);
			else if (key.ctrl && key.name === "u") editor.killToLineStart();
			else if (key.ctrl && key.name === "w") editor.deleteWordBack();
			else if (text && !key.ctrl && !key.meta) editor.insert(text);
			return;
		}
		const count = dialog.items.length;
		if (dialog.bodyOffset !== undefined) {
			const page = Math.max(4, this.prefs.rows - count * 2 - 14);
			if (key.name === "pagedown" || (text === " " && !dialog.checked)) {
				const lines = dialog.body.join("\n").split("\n").length;
				dialog.bodyOffset = Math.min(
					dialog.bodyOffset + page,
					Math.max(0, lines - page),
				);
				return;
			}
			if (key.name === "pageup") {
				dialog.bodyOffset = Math.max(0, dialog.bodyOffset - page);
				return;
			}
		}
		if (key.name === "up" || (key.ctrl && key.name === "p") || text === "k")
			dialog.selected = (dialog.selected - 1 + count) % count;
		else if (
			key.name === "down" ||
			(key.ctrl && key.name === "n") ||
			key.name === "tab" ||
			text === "j"
		)
			dialog.selected = (dialog.selected + 1) % count;
		else if (key.name === "escape") {
			this.closeDialog(dialog);
			void dialog.cancel();
		} else if (text === " " && dialog.checked) {
			if (dialog.checked.has(dialog.selected))
				dialog.checked.delete(dialog.selected);
			else dialog.checked.add(dialog.selected);
		} else if (key.name === "return") this.pick(dialog, dialog.selected);
		else if (text && /^[1-9]$/.test(text) && Number(text) <= count) {
			dialog.selected = Number(text) - 1;
			if (!dialog.checked) this.pick(dialog, dialog.selected);
		}
	}

	private pick(dialog: Dialog, index: number): void {
		if (index === dialog.typeItem) {
			dialog.typing = {
				prompt: dialog.items[index]?.label.replace(/…$/, ":") ?? ">",
				editor: new LineEditor([]),
			};
			return;
		}
		this.closeDialog(dialog);
		void Promise.resolve(dialog.choose(index)).catch((error: unknown) => {
			this.say(
				`error: ${error instanceof Error ? error.message : String(error)}`,
			);
			this.render();
		});
	}

	private openDialog(dialog: Dialog): void {
		this.dialogs.push(dialog);
		if (this.prefs.flat) this.printFlatDialog(dialog);
		// Ring the bell: the run is waiting for the person.
		else if (this.dialogs.length === 1) process.stdout.write("\u0007");
		this.render();
	}

	private closeDialog(dialog: Dialog): void {
		this.dialogs = this.dialogs.filter((item) => item !== dialog);
		const next = this.dialogs[0];
		if (next && this.prefs.flat) this.printFlatDialog(next);
		this.render();
	}

	private ctrlC(): void {
		const dialog = this.dialogs[0];
		if (dialog) {
			this.closeDialog(dialog);
			void dialog.cancel();
			return;
		}
		if (this.search) {
			this.search = undefined;
			return;
		}
		if (this.editor.value) {
			this.editor.clear();
			this.suggestions = undefined;
			return;
		}
		if (this.active.size) {
			void this.interrupt();
			return;
		}
		const now = Date.now();
		if (now - this.lastCtrlC < 1_500) {
			this.close();
			return;
		}
		this.lastCtrlC = now;
		this.flash("Press Ctrl-C again to exit", 1_500);
	}

	private escape(): void {
		if (this.suggestions) {
			this.dismissedSuggestions = this.suggestions.key;
			this.suggestions = undefined;
			return;
		}
		if (this.shortcuts) {
			this.shortcuts = false;
			return;
		}
		if (this.active.size) {
			void this.interrupt();
			return;
		}
		const now = Date.now();
		if (this.editor.value) {
			if (now - this.lastEscape < 800) this.editor.clear();
			else this.flash("Esc again to clear", 800);
			this.lastEscape = now;
			return;
		}
		if (now - this.lastEscape < 800) {
			this.lastEscape = 0;
			void this.rewindPicker();
			return;
		}
		this.lastEscape = now;
	}

	private suspend(): void {
		this.screen.release();
		process.stdout.write("\u001b[?2004l");
		process.stdin.setRawMode?.(false);
		process.kill(process.pid, "SIGTSTP");
	}

	private cyclePermission(): void {
		const ids = PERMISSION_MODES.map((mode) => mode.id as string);
		const next =
			ids[
				(ids.indexOf(this.state.permissionMode ?? "review") + 1) % ids.length
			];
		if (!next) return;
		const length = this.state.transcript.length;
		void chatSlash(
			"/perm",
			[next],
			this.state,
			this.options.client,
			this.options.workspace,
		).then(() => {
			// The footer shows the mode; the transcript line is noise.
			this.state.transcript.splice(length);
			this.render();
		});
	}

	// -------------------------------------------------------------------
	// Flat mode (screen readers, TERM=dumb): one line in, plain lines out.

	private async flatLine(line: string): Promise<void> {
		const dialog = this.dialogs[0];
		if (dialog) {
			const answer = line.trim();
			const number = Number(answer);
			if (dialog.typing) {
				dialog.typing = undefined;
				this.closeDialog(dialog);
				await dialog.type?.(answer);
			} else if (!answer) {
				this.closeDialog(dialog);
				await dialog.cancel();
			} else if (
				Number.isInteger(number) &&
				number >= 1 &&
				number <= dialog.items.length
			) {
				if (number - 1 === dialog.typeItem) {
					dialog.typing = { prompt: "", editor: new LineEditor([]) };
					process.stdout.write("Type your answer: ");
					return;
				}
				this.pick(dialog, number - 1);
			} else if (dialog.type) {
				this.closeDialog(dialog);
				await dialog.type(answer);
			} else
				process.stdout.write(
					`Choose 1 to ${dialog.items.length}, or press Enter to cancel.\n`,
				);
			return;
		}
		await this.submit(line);
		if (!this.closed && !this.active.size) process.stdout.write("> ");
	}

	private printFlatDialog(dialog: Dialog): void {
		process.stdout.write(
			[
				"",
				stripAnsi(dialog.title),
				...dialog.body.map(stripAnsi),
				...dialog.items.map(
					(item, index) =>
						`  ${index + 1}. ${stripAnsi(item.label)}${item.detail ? ` (${stripAnsi(item.detail)})` : ""}`,
				),
				"Type a number, or press Enter to cancel.",
				"",
			].join("\n"),
		);
	}

	// -------------------------------------------------------------------
	// Sending

	async submit(raw: string): Promise<void> {
		const prompt = raw.trim();
		if (!prompt) return;
		if (!/^\[Pasted text/.test(prompt)) {
			this.history.push(raw.trimEnd());
			if (this.history.length > 2_000)
				this.history.splice(0, this.history.length - 2_000);
			void persistHistory(this.historyPath, raw.trimEnd()).catch(
				() => undefined,
			);
		}
		try {
			if (prompt.startsWith("/") && !prompt.startsWith("//"))
				await this.slash(prompt);
			else if (prompt.startsWith("!")) await this.shell(prompt.slice(1).trim());
			else if (prompt.startsWith("#") && !prompt.startsWith("##"))
				await this.remember(prompt.slice(1).trim());
			else await this.send(prompt);
		} catch (error) {
			this.say(
				`error: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		this.render();
	}

	private async send(
		prompt: string,
		as: { shown?: string; mode?: string } = {},
	): Promise<void> {
		const { client } = this.options;
		const attachments = [
			...(this.state.attachments ?? []),
			...this.shellContext,
			...(await mentionedFiles(prompt, this.cwd)),
		];
		const images = this.images;
		this.state.attachments = [];
		this.shellContext = [];
		this.images = [];
		// A plan waiting for an answer reads a typed message as a reply to it.
		if (this.pendingPlan) {
			const plan = this.pendingPlan;
			this.pendingPlan = undefined;
			await plan.reply(prompt);
			return;
		}
		const followUp = this.active.size > 0;
		this.lastPrompt = prompt;
		if (!followUp)
			this.say(
				`you: ${as.shown ?? prompt}${images.length ? `\n${images.map((image) => `[image: ${image.name ?? "pasted"}]`).join(" ")}` : ""}`,
			);
		const handle = await client.prompt({
			sessionId: this.state.sessionId,
			prompt,
			mode: as.mode ?? this.state.mode,
			model: this.state.model,
			...(this.state.effort &&
			(EFFORTS as readonly string[]).includes(this.state.effort)
				? { reasoningEffort: this.state.effort as (typeof EFFORTS)[number] }
				: {}),
			context: attachments,
			images,
			criteria: [],
			maxFixIterations: 0,
			unattendedEligible: false,
			permissionMode: (this.state.permissionMode ?? "auto") as "auto",
			// Like the app: a new chat gets a worktree of its own (a chat that
			// already works somewhere stays there).
			worktreeDefault: this.worktree,
			branchPrefix: "hitchquill/",
			...(this.worktreeChosen && !this.workPlace
				? { workLocationMode: this.worktree }
				: {}),
			...(followUp ? { delivery: "auto" as const } : {}),
		});
		if (followUp) {
			if (handle.route === "subagent" || handle.route === "side_question") {
				this.say(
					`you: ${prompt}`,
					`notice: ${handle.route === "subagent" ? `Handed to a background helper${handle.taskTitle ? `: ${handle.taskTitle}` : ""}` : "Answering on the side while the run carries on"}`,
				);
				return;
			}
			this.queued.push({ runId: handle.runId, text: prompt });
		}
		this.state.status = "working";
		if (!followUp) {
			// Working (and Esc-able) at once, before the first event arrives.
			this.active.add(handle.runId);
			this.startBusy();
		}
		void this.follow(handle, followUp);
	}

	/** Streams one run's events into the transcript. A follow-up's run only
	 * counts as working once its first event arrives (until then it waits
	 * behind the run in progress, or is delivered into it). */
	private async follow(handle: RunHandle, followUp = false): Promise<void> {
		this.followed.add(handle.runId);
		let started = !followUp && this.active.has(handle.runId);
		try {
			for await (const event of handle.events) {
				if (!started) {
					started = true;
					this.active.add(handle.runId);
					this.startBusy();
					const waiting = this.queued.findIndex(
						(item) => item.runId === handle.runId,
					);
					if (waiting !== -1) {
						const [item] = this.queued.splice(waiting, 1);
						if (item) this.say(`you: ${item.text}`);
					}
				}
				await this.onEvent(event, handle);
				this.render();
			}
		} catch (error) {
			this.say(
				`error: ${error instanceof Error ? error.message : String(error)}`,
			);
		} finally {
			this.active.delete(handle.runId);
			if (!followUp || started)
				this.queued = this.queued.filter((item) => item.runId !== handle.runId);
			if (this.active.size === 0) this.stopBusy();
			this.render();
		}
	}

	/** A turn that just ended, while the mascot shows it. */
	private done?: { took: number; until: number };
	private doneTimer?: ReturnType<typeof setTimeout>;

	private startBusy(): void {
		if (this.busy) return;
		this.done = undefined;
		this.busy = { since: Date.now(), verb: "Thinking" };
		this.tokens = 0;
		this.todos = undefined;
		if (this.prefs.flat) return;
		clearInterval(this.ticker);
		this.ticker = setInterval(
			() => {
				this.frame += 1;
				this.render();
			},
			this.prefs.reducedMotion ? 1_000 : 120,
		);
	}

	/** Runs the status line command (`/statusline`) and shows its first line
	 * under the footer. One at a time; a refresh asked for meanwhile runs once
	 * after it. */
	private refreshStatusLine(): void {
		const command = this.settings.statusLine?.command;
		if (!command || this.prefs.flat) {
			this.statusLine = undefined;
			return;
		}
		if (this.statusLineRunning) {
			this.statusLineAgain = true;
			return;
		}
		this.statusLineRunning = true;
		void runStatusLine(
			command,
			{
				session_id: this.state.sessionId,
				cwd: this.cwd,
				model: {
					id: this.state.model ?? "auto",
					display_name: this.state.model ?? "Auto",
				},
				workspace: {
					current_dir: this.cwd,
					project_dir: this.options.workspace,
				},
				cost: { total_cost_usd: this.spentUsd ?? 0 },
				mode: this.state.mode,
				...(this.state.permissionMode
					? { permission_mode: this.state.permissionMode }
					: {}),
				version: this.state.version ?? "",
			},
			{ cwd: this.cwd },
		).then((line) => {
			this.statusLineRunning = false;
			if (line !== this.statusLine) {
				this.statusLine = line;
				if (!this.closed) this.render();
			}
			if (this.statusLineAgain) {
				this.statusLineAgain = false;
				this.refreshStatusLine();
			}
		});
	}

	/** Saves /config's settings; says so when the file cannot be written. */
	private async saveSettings(change: Partial<CliSettings>): Promise<void> {
		this.settings = { ...this.settings, ...change };
		for (const [key, value] of Object.entries(change))
			if (value === undefined)
				delete (this.settings as Record<string, unknown>)[key];
		await saveSettings(this.settings).catch((error: unknown) =>
			this.say(
				`error: Couldn't save ${displayPath(settingsPath())}: ${error instanceof Error ? error.message : String(error)}`,
			),
		);
	}

	private stopBusy(): void {
		clearInterval(this.ticker);
		this.ticker = undefined;
		this.refreshStatusLine();
		this.closeStream();
		if (this.todos?.length) this.say(`todo:\n${todoText(this.todos)}`);
		const took = this.busy ? Date.now() - this.busy.since : 0;
		if (took > 60_000 && !this.prefs.flat)
			// Long runs ring the bell when they finish, like a build would.
			process.stdout.write("\u0007");
		if (took > 30_000 && this.notify && !this.closed) {
			// And, like the app, say so on the desktop.
			const waiting = this.dialogs.length > 0;
			notifyDesktop(
				"HitchQuill",
				waiting
					? "HitchQuill needs your answer"
					: `HitchQuill finished "${truncate(this.lastPrompt ?? "your message", 80)}".`,
			);
		}
		if (this.busy && !this.prefs.flat && !this.closed) {
			// The mascot looks pleased for a moment when a turn ends.
			const until = Date.now() + 4_000;
			this.done = { took, until };
			clearTimeout(this.doneTimer);
			this.doneTimer = setTimeout(() => {
				if (this.done?.until === until) this.done = undefined;
				if (!this.closed) this.render();
			}, 4_000);
		}
		this.busy = undefined;
		this.todos = undefined;
		this.outputTail = [];
		this.state.status = "ready";
		if (this.prefs.flat && !this.closed) {
			this.render();
			process.stdout.write("> ");
		}
	}

	private async interrupt(): Promise<void> {
		const { client } = this.options;
		const force = Boolean(this.busy?.interrupting);
		if (this.busy) this.busy.interrupting = true;
		// An approval or question waiting on this run goes too.
		for (const dialog of [...this.dialogs]) {
			this.closeDialog(dialog);
			await dialog.cancel();
		}
		await Promise.all(
			[...this.active].map((runId) =>
				client
					.interruptNow(
						this.state.sessionId,
						runId,
						force ? { force: true } : {},
					)
					.catch(() => undefined),
			),
		);
		this.render();
	}

	// -------------------------------------------------------------------
	// Events

	private async onEvent(event: AgentEvent, handle: RunHandle): Promise<void> {
		const { client } = this.options;
		const busy = this.busy;
		switch (event.type) {
			case "text": {
				const last = this.state.transcript.at(-1);
				if (
					this.streamingOpen &&
					this.streamingRun === handle.runId &&
					last?.startsWith("assistant: ")
				)
					this.state.transcript[this.state.transcript.length - 1] += event.text;
				else {
					this.say(`assistant: ${event.text.replace(/^\n+/, "")}`);
					this.streamingOpen = true;
					this.streamingRun = handle.runId;
				}
				if (busy) busy.verb = "Writing";
				return;
			}
			case "reasoning":
				if (busy) busy.verb = "Thinking";
				return;
			case "tool_request": {
				const request = event.request as Record<string, unknown> & {
					tool: string;
					description?: string;
				};
				if (busy) busy.verb = VERBS[request.tool] ?? "Working";
				if (request.tool === "showMockup" && typeof request.html === "string")
					void this.saveMockup(
						request.id as string,
						request.html,
						typeof request.title === "string" ? request.title : undefined,
					);
				if (QUIET_TOOLS.has(request.tool)) {
					this.quiet.add(request.id as string);
					return;
				}
				this.say(toolLine(request, event.reason, toolTarget(request)));
				return;
			}
			case "tool_output": {
				const lines = event.data.split(/\r?\n/).filter((line) => line.trim());
				this.outputTail = [...this.outputTail, ...lines.map(stripAnsi)].slice(
					-5,
				);
				return;
			}
			case "tool_result":
				this.outputTail = [];
				if (this.quiet.delete(event.requestId)) return;
				this.say(`tool result: ${summarizeToolResult(event.result, this.cwd)}`);
				return;
			case "edit_preview":
				this.say(`diff ${event.preview.path}\n${event.preview.diff}`);
				return;
			case "approval_request":
				await this.approval(event, handle.runId, false);
				return;
			case "clarification_request":
				await this.question(event, handle.runId);
				return;
			case "plan_proposal":
				await this.planProposal(event);
				return;
			case "plan":
				this.todos = event.items.map((item) => ({
					text: item.text,
					status: item.status,
				}));
				return;
			case "steering_delivered": {
				const index = this.queued.findIndex(
					(item) => item.runId === event.steeringId,
				);
				if (index !== -1) {
					const [item] = this.queued.splice(index, 1);
					if (item) this.say(`you: ${item.text}`);
				}
				return;
			}
			case "followup_routed":
				if (event.route === "subagent" || event.route === "side_question") {
					const index = this.queued.findIndex(
						(item) => item.runId === event.messageId,
					);
					const [item] = index === -1 ? [] : this.queued.splice(index, 1);
					this.say(
						...(item ? [`you: ${item.text}`] : []),
						`notice: ${event.route === "subagent" ? `Handed to a background helper${event.taskTitle ? `: ${event.taskTitle}` : ""}` : "Answering on the side"}`,
					);
				}
				return;
			case "side_answer":
				if (event.status === "done" && event.text)
					this.say(`side answer: ${event.text}`);
				else if (event.status === "failed")
					this.say(
						`error: side answer failed${event.error ? `: ${event.error}` : ""}`,
					);
				return;
			case "task": {
				const task = event.event;
				if (task.type === "started") {
					this.taskTitles.set(task.taskId, task.title);
					this.say(`notice: Started a helper: ${task.title}`);
				} else if (task.type === "completed")
					this.say(
						`notice: Helper finished: ${this.taskTitles.get(task.taskId) ?? task.taskId}`,
					);
				else if (task.type === "failed")
					this.say(
						`error: Helper failed: ${this.taskTitles.get(task.taskId) ?? task.taskId}: ${task.error}`,
					);
				return;
			}
			case "notice":
				this.say(`notice: ${event.message}`);
				return;
			case "artifact":
				this.made({
					kind: "artifact",
					label: event.title,
					target: event.url,
				});
				this.say(
					`notice: ${event.action === "published" ? "Published" : "Updated"} ${event.title}: ${event.url} · /open opens it`,
				);
				return;
			case "canvas":
				this.made({
					kind: "canvas",
					label: canvasName(event.path),
					target: event.path,
				});
				this.say(
					`notice: Canvas ${event.action}: ${displayPath(event.path)} · /open shows it in your browser`,
				);
				return;
			case "image":
				this.made({
					kind: "image",
					label: event.path.split("/").at(-1) ?? event.path,
					target: event.path,
				});
				this.say(
					`notice: ${event.operation === "edit" ? "Edited" : "Made"} an image: ${displayPath(event.path)} · /open shows it`,
				);
				return;
			case "checkpoint":
				this.checkpoints.push({
					id: event.checkpoint.id,
					paths: event.checkpoint.paths,
				});
				if (this.checkpoints.length > 50) this.checkpoints.shift();
				return;
			case "work_location_changed":
				if (event.sessionId === this.state.sessionId)
					this.setWorkPlace(event.workLocation);
				return;
			case "cloud_task_proposal":
				void this.cloudProposal(event);
				return;
			case "scheduled_task_proposal":
				void this.scheduleProposal(event);
				return;
			case "app_view_request":
			case "app_data_request":
			case "app_chat_request":
			case "app_scheduled_request":
			case "app_scheduled_describe": {
				const text = await this.appAnswer(event).catch(
					(error: unknown) =>
						`Could not get that: ${error instanceof Error ? error.message : String(error)}`,
				);
				await client
					.answerAppView({
						sessionId: handle.sessionId,
						runId: handle.runId,
						requestId: event.requestId,
						text,
					})
					.catch(() => undefined);
				return;
			}
			case "cloud_log_request": {
				const text = await this.cloudLog(event).catch(
					(error: unknown) =>
						`Could not read the log: ${error instanceof Error ? error.message : String(error)}`,
				);
				await client
					.answerCloudLog({
						sessionId: handle.sessionId,
						runId: handle.runId,
						requestId: event.requestId,
						text,
					})
					.catch(() => undefined);
				return;
			}
			case "chat_cost":
				this.spentUsd = event.cost.spentUsd;
				this.budgetUsd = event.cost.budgetUsd;
				return;
			case "context_usage":
				this.state.contextPercent = event.usage.percent;
				return;
			case "model_usage":
				this.tokens += event.usage.outputTokens;
				if (busy) busy.outputTokens = this.tokens;
				return;
			case "message_queued":
				this.state.queueDepth = event.position;
				return;
			case "error":
				if (event.cancelled) this.say("interrupted");
				else this.say(`error: ${event.message}`);
				return;
			default:
				return;
		}
	}
	private quiet = new Set<string>();
	private taskTitles = new Map<string, string>();

	private approval(
		event: Extract<AgentEvent, { type: "approval_request" }>,
		runId: string,
		child: boolean,
	): Promise<void> {
		const { client } = this.options;
		return new Promise<void>((resolveDone) => {
			const decide = async (
				approve: boolean,
				extra: {
					choice?: "this-time" | "always" | "sandbox" | "deny";
					grant?: { commandPattern: string };
					reason?: string;
				} = {},
			) => {
				await client
					.decideApproval({
						sessionId: this.state.sessionId,
						runId,
						requestId: event.requestId,
						decision: approve ? "approve" : "deny",
						choice: extra.choice ?? (approve ? "this-time" : "deny"),
						...(extra.grant ? { grant: extra.grant } : {}),
						...(extra.reason ? { reason: extra.reason } : {}),
						...(approve && event.grantMinutes
							? { grantMinutes: event.grantMinutes }
							: {}),
					})
					.catch((error: unknown) =>
						this.say(
							`error: ${error instanceof Error ? error.message : String(error)}`,
						),
					);
				this.say(
					`notice: ${approve ? paintOk(this.paint, "Allowed") : this.paint.red("Declined")}${extra.grant ? ` · always for ${extra.grant.commandPattern}` : ""}`,
				);
				resolveDone();
			};
			const choices = event.choices ?? ["this-time", "deny"];
			const actions: Array<{
				label: string;
				detail?: string;
				run(): Promise<void>;
			}> = [{ label: "Yes", run: () => decide(true) }];
			for (const option of event.grantOptions ?? [])
				actions.push({
					label: `Yes, and don't ask again for ${this.paint.bold(option.commandPattern)}`,
					detail:
						option.label !== option.commandPattern ? option.label : undefined,
					run: () =>
						decide(true, {
							choice: "always",
							grant: { commandPattern: option.commandPattern },
						}),
				});
			if (choices.includes("always") && !event.grantOptions?.length)
				actions.push({
					label: "Yes, and don't ask again in this workspace",
					run: () => decide(true, { choice: "always" }),
				});
			if (choices.includes("sandbox"))
				actions.push({
					label: "Yes, in the sandbox",
					run: () => decide(true, { choice: "sandbox" }),
				});
			actions.push({
				label: "No, and tell HitchQuill what to do differently (esc)",
				run: () => decide(false, { reason: TERMINAL_DENIAL }),
			});
			const command = event.command
				? shellLine(event.command, event.args ?? [])
				: undefined;
			// Like the app: someone away from a long run hears that it waits.
			if (this.notify && this.busy && Date.now() - this.busy.since > 30_000)
				notifyDesktop(
					"HitchQuill",
					`Needs your approval: ${approvalTitle(event.effect)}`,
				);
			this.openDialog({
				title: `${approvalTitle(event.effect)}${child ? " (a sub-agent asks)" : ""}`,
				body: [
					...(command ? [this.paint.bold(`$ ${command}`)] : []),
					...(event.post
						? [
								`Message${event.post.where ? ` to ${event.post.where}` : ""}:`,
								...event.post.message.split("\n").map((line) => `  ${line}`),
							]
						: []),
					this.paint.dim(event.reason),
				],
				items: actions.map(({ label, detail }) => ({ label, detail })),
				selected: 0,
				hint: "↑/↓ to choose · enter to confirm · esc to decline",
				tone:
					event.permissionMode === "unrestricted" || event.effect === "secret"
						? "warning"
						: "normal",
				choose: (index) => actions[index]?.run(),
				cancel: () => decide(false, { reason: TERMINAL_DENIAL }),
			});
		});
	}

	private question(
		event: Extract<AgentEvent, { type: "clarification_request" }>,
		runId: string,
	): Promise<void> {
		const { client } = this.options;
		const questions: ClarificationQuestion[] = event.questions?.length
			? event.questions
			: [
					{
						id: "answer",
						question: event.question,
						options: event.options.map((label) => ({ label })),
						...(event.recommendedOption
							? { recommended: event.recommendedOption }
							: {}),
					},
				];
		const answers: Record<string, string | string[]> = {};
		return new Promise<void>((resolveDone) => {
			const send = async (skipped = false) => {
				const legacy = !event.questions?.length;
				await client
					.answerClarification({
						sessionId: this.state.sessionId,
						runId,
						requestId: event.requestId,
						...(skipped
							? {
									answer:
										"The person skipped this question. Use your best judgement and say what you assumed.",
								}
							: legacy
								? { answer: String(answers.answer ?? "") }
								: { answers }),
					})
					.catch((error: unknown) =>
						this.say(
							`error: ${error instanceof Error ? error.message : String(error)}`,
						),
					);
				resolveDone();
			};
			const ask = (index: number) => {
				const item = questions[index];
				if (!item) {
					void send();
					return;
				}
				const options = item.options.map((option) => ({
					label: `${option.label}${option.label === item.recommended ? this.paint.dim(" (recommended)") : ""}`,
					detail: option.description,
				}));
				const typeItem = options.length;
				const record = (value: string | string[]) => {
					answers[item.id] = value;
					this.say(
						`notice: ${item.header ?? "Answer"}: ${Array.isArray(value) ? value.join(", ") : value}`,
					);
					ask(index + 1);
				};
				const checked = item.multiSelect ? new Set<number>() : undefined;
				this.openDialog({
					title: `${item.header ? `${item.header} · ` : ""}${questions.length > 1 ? `Question ${index + 1} of ${questions.length}` : "HitchQuill has a question"}`,
					body: [item.question],
					items: [...options, { label: "Type something else…" }],
					selected: Math.max(
						0,
						item.options.findIndex(
							(option) => option.label === item.recommended,
						),
					),
					...(checked ? { checked } : {}),
					typeItem,
					hint: item.multiSelect
						? "space to tick · enter to confirm · esc to skip"
						: "↑/↓ to choose · enter to confirm · esc to skip",
					choose: (choice) => {
						if (checked) {
							if (!checked.size) checked.add(choice);
							record(
								[...checked]
									.sort()
									.map((at) => item.options[at]?.label ?? "")
									.filter(Boolean),
							);
						} else record(item.options[choice]?.label ?? "");
					},
					type: (text) => record(checked ? [text] : text),
					cancel: () => send(true),
				});
			};
			ask(0);
		});
	}

	private planProposal(
		event: Extract<AgentEvent, { type: "plan_proposal" }>,
	): Promise<void> {
		const { client } = this.options;
		this.say(`plan proposal:\n${event.plan}`);
		return new Promise<void>((resolveDone) => {
			const decide = async (
				decision: "approve" | "reject" | "reply",
				feedback?: string,
			) => {
				await client
					.decidePlan({
						sessionId: event.sessionId,
						requestId: event.requestId,
						decision,
						...(feedback ? { feedback } : {}),
						...(decision === "reply" ? { messageId: randomUUID() } : {}),
					})
					.catch((error: unknown) =>
						this.say(
							`error: ${error instanceof Error ? error.message : String(error)}`,
						),
					);
				if (decision === "approve") this.state.mode = "agent";
				this.say(
					decision === "approve"
						? "notice: Plan approved · switched to agent mode"
						: decision === "reject"
							? "notice: Plan declined"
							: `you: ${feedback}`,
				);
				resolveDone();
			};
			// Beyond building here, the app's plan card offers what the plan
			// itself suggests: an orchestration of its stages, one cloud task
			// per repository it reaches, or the whole plan in the cloud.
			const extra: Array<{
				label: string;
				detail?: string;
				run(): Promise<void>;
			}> = [];
			const offer = event.orchestration;
			if (offer)
				extra.push({
					label: `Run it as an orchestration of ${offer.stages.length} steps`,
					detail:
						offer.reason ??
						offer.stages.map((stage) => stage.title).join(" → "),
					run: async () => {
						const started = await this.orchestratePlan(event.plan, offer);
						if (started)
							await decide(
								"reject",
								`The person handed this plan to an orchestration (${started}) that carries it out in steps. Do not build it here; say it was handed over.`,
							);
					},
				});
			if (event.splitInstruction)
				extra.push({
					label: `Split it into ${event.repositories?.length ? plural(event.repositories.length, "cloud task") : "cloud tasks"}, one per repository`,
					detail: event.repositories?.map((repo) => repo.name).join(", "),
					run: () => decide("reject", event.splitInstruction),
				});
			else
				extra.push({
					label: "Run it in the cloud",
					detail: "a cloud task carries out the plan on a branch of its own",
					run: async () => {
						await this.cloudProposal({
							type: "cloud_task_proposal",
							sessionId: event.sessionId,
							runId: event.runId,
							requestId: "",
							objective: `Carry out this plan:\n\n${event.plan}`,
							spendBudgetUsd: 10,
						});
						await decide(
							"reject",
							"The person is handing this plan to a cloud task. Do not build it here.",
						);
					},
				});
			const dialog: Dialog = {
				title: "Ready to code? Would you like to proceed?",
				body: [],
				items: [
					{ label: "Yes, start building" },
					{
						label: "No, keep planning…",
						detail: "say what to change; HitchQuill revises the plan",
					},
					...extra.map(({ label, detail }) => ({ label, detail })),
					{ label: "No, drop this plan" },
				],
				selected: 0,
				typeItem: 1,
				hint: "enter to confirm · esc to decide later (typing a message replies to the plan)",
				choose: (index) =>
					index === 0
						? decide("approve")
						: index >= 2 && index < 2 + extra.length
							? extra[index - 2]?.run()
							: decide("reject", "The person dropped this plan."),
				type: (text) => decide("reply", text),
				cancel: () => undefined,
			};
			// Esc leaves the plan waiting: a message typed now replies to it,
			// and /plan brings the choice back.
			const open = () => this.openDialog(dialog);
			dialog.cancel = () => {
				this.flash(
					"The plan is waiting: type a reply, or /plan to answer it",
					4_000,
				);
				this.pendingPlan = { open, reply: (text) => decide("reply", text) };
			};
			const pick = dialog.choose;
			dialog.choose = (index) => {
				this.pendingPlan = undefined;
				return pick(index);
			};
			open();
		});
	}
	private pendingPlan?: { open(): void; reply(text: string): Promise<void> };

	/** Starts `hqai orchestrate` on a plan's stages; its id, or undefined. */
	private async orchestratePlan(
		plan: string,
		offer: {
			stages: Array<{
				title: string;
				goal?: string;
				model?: string;
				after?: string[];
			}>;
		},
	): Promise<string | undefined> {
		const folder = resolve(homedir(), ".hitchquill", "plans");
		await mkdir(folder, { recursive: true, mode: 0o700 });
		const file = resolve(folder, `${randomUUID()}.json`);
		await writeFile(
			file,
			JSON.stringify({
				objective: `Carry out this plan:\n\n${plan}`,
				stages: offer.stages,
			}),
			{ mode: 0o600 },
		);
		this.flash("Starting the orchestration…", 30_000);
		this.render();
		const result = await this.cli([
			"orchestrate",
			"--plan-file",
			file,
			"--detach",
			"--permission",
			this.state.permissionMode === "unrestricted" ? "unrestricted" : "review",
			...(this.state.model ? ["--model", this.state.model] : []),
		]);
		this.notice = undefined;
		const id = (result.data as { id?: string } | undefined)?.id;
		this.say(
			id
				? `notice: Started orchestration ${id} · watch it with: hqai orchestrate attach ${id}`
				: `error: The orchestration did not start: ${result.message}`,
		);
		return id;
	}

	// -------------------------------------------------------------------
	// What the app shows as buttons and panels

	/** Runs `hitchquill ARGS --json` for the chat; the result or why it failed. */
	private async cli(
		args: string[],
		cwd = this.cwd,
	): Promise<{ ok: boolean; data: unknown; message: string }> {
		const result = await runCli([...args, "--json", "--legacy-json"], {
			cwd,
			entry: this.options.cliEntry,
		});
		return result.code === 0
			? { ok: true, data: jsonOf(result.stdout), message: result.stdout.trim() }
			: { ok: false, data: undefined, message: failureOf(result) };
	}

	/** A command's own words (`hitchquill ARGS`), shown in the chat. */
	private async cliShown(args: string[], cwd = this.cwd): Promise<void> {
		this.flash(`Running hitchquill ${args.slice(0, 2).join(" ")}…`, 30_000);
		this.render();
		const result = await runCli(args, { cwd, entry: this.options.cliEntry });
		this.notice = undefined;
		const text = stripAnsi(result.stdout).trimEnd();
		this.say(
			result.code === 0
				? `tool result: ${text || "(nothing)"}`
				: `error: ${failureOf(result)}`,
		);
	}

	private made(item: MadeItem): void {
		this.madeItems = this.madeItems.filter(
			(each) => each.target !== item.target,
		);
		this.madeItems.push(item);
		if (this.madeItems.length > 30) this.madeItems.shift();
	}

	/** A show_mockup design as a page of its own: no network, opened by /open. */
	private async saveMockup(
		id: string,
		html: string,
		title?: string,
	): Promise<void> {
		const folder = resolve(homedir(), ".hitchquill", "mockups");
		await mkdir(folder, { recursive: true, mode: 0o700 });
		const safe = id.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) || randomUUID();
		const path = resolve(folder, `${safe}.html`);
		await writeFile(path, mockupPage(html, title), { mode: 0o600 });
		this.made({ kind: "mockup", label: title ?? "Mockup", target: path });
		this.say(
			`notice: Mockup${title ? `: ${title}` : ""} · /open shows it in your browser`,
		);
		this.render();
	}

	private async openMade(target?: string): Promise<void> {
		if (target) {
			const item =
				this.madeItems.find(
					(each) =>
						each.label.toLowerCase() === target.toLowerCase() ||
						each.target === target,
				) ??
				({
					kind: /\.canvas\.tsx?$/i.test(target) ? "canvas" : "file",
					label: target,
					target: /^https?:\/\//i.test(target)
						? target
						: resolve(this.cwd, target),
				} satisfies MadeItem);
			await this.openOne(item);
			return;
		}
		if (!this.madeItems.length) {
			this.say(
				"notice: Nothing made in this chat yet · /open PATH or /open URL opens one",
			);
			return;
		}
		const items = [...this.madeItems].reverse().slice(0, 9);
		this.openDialog({
			title: "Open what HitchQuill made",
			body: [],
			items: items.map((item) => ({
				label: item.label,
				detail: `${item.kind} · ${/^https?:/.test(item.target) ? item.target : displayPath(item.target)}`,
			})),
			selected: 0,
			hint: "enter to open · esc to cancel",
			choose: (index) => {
				const item = items[index];
				return item ? this.openOne(item) : undefined;
			},
			cancel: () => undefined,
		});
	}

	private async openOne(item: MadeItem): Promise<void> {
		if (item.kind === "canvas") {
			this.flash("Building the canvas page…");
			this.render();
			const result = await this.cli(["canvas", "run", canvasName(item.target)]);
			this.say(
				result.ok
					? `notice: Opened canvas ${canvasName(item.target)} in your browser`
					: `error: ${result.message}`,
			);
			return;
		}
		const opened = await openExternal(item.target);
		this.say(
			opened
				? `notice: Opened ${item.label}`
				: `error: Could not open ${item.target}`,
		);
	}

	private cloudProposal(
		event: Extract<AgentEvent, { type: "cloud_task_proposal" }>,
	): Promise<void> {
		const start = async () => {
			this.flash("Starting the cloud task…", 30_000);
			this.render();
			const result = await this.cli(
				[
					"cloud",
					"run",
					event.objective,
					"--chat",
					this.state.sessionId,
					...(event.spendBudgetUsd
						? ["--budget", String(event.spendBudgetUsd)]
						: []),
					...(event.modelId ? ["--model", event.modelId] : []),
				],
				event.repository ?? this.cwd,
			);
			this.notice = undefined;
			const data = result.data as
				| { taskId?: string; branch?: string }
				| undefined;
			this.say(
				result.ok && data?.taskId
					? `notice: Started cloud task ${data.taskId}${data.branch ? ` on ${data.branch}` : ""} · /cloud lists this chat's, or ask HitchQuill how it is going`
					: `error: The cloud task did not start: ${result.message}`,
			);
			if (result.ok && data?.taskId)
				this.made({
					kind: "cloud task",
					label: truncate(event.objective, 60),
					target: data.taskId,
				});
		};
		const runHere = () => this.send(event.objective);
		const actions: Array<{ label: string; detail?: string; run(): unknown }> =
			event.unreachable
				? [
						{ label: "Run it here instead", run: runHere },
						{ label: "Not now", run: () => undefined },
					]
				: [
						{ label: "Start it in the cloud", run: start },
						{
							label: "Run it here instead",
							detail: "send it to this chat as your next message",
							run: runHere,
						},
						{ label: "Not now", run: () => undefined },
					];
		this.openDialog({
			title: "Start a cloud task?",
			body: [
				event.objective,
				...(event.repository
					? [this.paint.dim(`Repository: ${displayPath(event.repository)}`)]
					: []),
				...(event.spendBudgetUsd
					? [this.paint.dim(`Spend limit: $${event.spendBudgetUsd}`)]
					: []),
				...(event.modelId ? [this.paint.dim(`Model: ${event.modelId}`)] : []),
				...(event.unreachable
					? [this.paint.yellow(event.unreachable)]
					: [
							this.paint.dim(
								"It runs on the server while this computer is off, on a branch of its own.",
							),
						]),
			],
			items: actions.map(({ label, detail }) => ({ label, detail })),
			selected: 0,
			hint: "enter to choose · esc for not now",
			choose: async (index) => {
				await actions[index]?.run();
				this.render();
			},
			cancel: () => undefined,
		});
		return Promise.resolve();
	}

	private scheduleProposal(
		event: Extract<AgentEvent, { type: "scheduled_task_proposal" }>,
	): Promise<void> {
		const cloud = event.place === "cloud";
		const trusted = event.permissions === "trusted";
		const create = async (paused: boolean) => {
			const result = await this.cli(
				[
					"schedule",
					"add",
					event.prompt,
					"--name",
					event.name,
					"--schedule-json",
					JSON.stringify(event.schedule),
					"--permissions",
					event.permissions ?? "read-only",
					...(cloud ? ["--cloud"] : []),
					...(event.modelId ? ["--model", event.modelId] : []),
					...(event.effort ? ["--effort", event.effort] : []),
					...(cloud
						? []
						: ["--folder", event.folder ?? this.options.workspace]),
					"--yes",
				],
				this.options.workspace,
			);
			if (result.ok && paused)
				await this.cli([
					"schedule",
					"pause",
					event.name,
					...(cloud ? ["--cloud"] : []),
				]);
			this.say(
				result.ok
					? `notice: Scheduled "${event.name}"${event.when ? ` · ${event.when}` : ""}${paused ? " (paused)" : ""} · /schedule lists your tasks${cloud ? "" : "; it runs when HitchQuill is open"}`
					: `error: Not scheduled: ${result.message}`,
			);
		};
		this.openDialog({
			title: `Create the scheduled task "${event.name}"?`,
			body: [
				this.paint.bold(event.when ?? "On a schedule"),
				event.prompt,
				this.paint.dim(
					`${cloud ? "In the cloud (runs while this computer is off)" : "On this computer"} · ${trusted ? "trusted: edits files and runs commands with nobody there" : "read-only"}${event.modelId ? ` · ${event.modelId}` : ""}`,
				),
			],
			items: [
				{ label: "Create it" },
				{ label: "Create it paused" },
				{ label: "Not now" },
			],
			selected: 0,
			tone: trusted ? "warning" : "normal",
			hint: "enter to choose · esc for not now",
			choose: async (index) => {
				if (index < 2) await create(index === 1);
				this.render();
			},
			cancel: () => undefined,
		});
		return Promise.resolve();
	}

	/** Answers what the agent asked the app (usage, status, cloud tasks, the
	 * Library, settings, scheduled tasks), from what the CLI can see. */
	private async appAnswer(
		event:
			| Extract<
					AgentEvent,
					{ type: "app_view_request" | "app_data_request" | "app_chat_request" }
			  >
			| ScheduledEvent,
	): Promise<string> {
		const { client } = this.options;
		const show = (value: unknown) =>
			typeof value === "string" ? value : JSON.stringify(value, null, 2);
		if (event.type === "app_data_request") {
			switch (event.name) {
				case "usage_summary": {
					const range =
						event.range === "today"
							? ["--day"]
							: event.range === "7d"
								? ["--days", "7"]
								: event.range === "30d"
									? ["--days", "30"]
									: event.range === "all"
										? ["--days", "3650"]
										: [];
					const by =
						event.groupBy === "workspace"
							? ["--by", "repo"]
							: event.groupBy === "model" ||
									event.groupBy === "day" ||
									event.groupBy === "chat"
								? ["--by", event.groupBy]
								: [];
					const result = await this.cli(["usage", ...range, ...by]);
					return result.ok ? show(result.data) : result.message;
				}
				case "app_status": {
					const health = await client.daemonHealth().catch(() => undefined);
					return show({
						client:
							`HitchQuill terminal (hqai CLI ${this.state.version ?? ""})`.trim(),
						chat: this.state.sessionId,
						folder: this.cwd,
						worktree: this.workPlace
							? {
									mode: this.workPlace.mode,
									branch: this.workPlace.branch,
									path: this.workPlace.path,
								}
							: null,
						mode: this.state.mode,
						model: this.state.model ?? "Auto",
						effort: this.state.effort ?? "default",
						permissionMode: this.state.permissionMode ?? "review",
						commandPolicy: this.state.permission,
						spentUsd: this.spentUsd ?? 0,
						contextPercent: this.state.contextPercent,
						daemon: health,
					});
				}
				case "cloud_tasks": {
					const result = await this.cli([
						"cloud",
						"list",
						...(event.scope === "mine" ? [] : ["--chat", this.state.sessionId]),
					]);
					return result.ok ? show(result.data) : result.message;
				}
				case "scheduled_tasks": {
					const [local, cloud] = await Promise.all([
						this.cli(["schedule", "list"]),
						this.cli(["schedule", "list", "--cloud"]),
					]);
					return show({
						onThisComputer: local.ok ? local.data : local.message,
						inTheCloud: cloud.ok ? cloud.data : cloud.message,
					});
				}
				case "app_library": {
					const kind = event.kind ?? "all";
					const library: Record<string, unknown> = {};
					if (kind === "skills" || kind === "all")
						library.skills = await client.listSkills().catch(String);
					if (kind === "connectors" || kind === "all")
						library.connectors = await client.listMcp().catch(String);
					if (kind === "plugins" || kind === "all")
						library.plugins = await client.listPlugins().catch(String);
					if (kind === "agents" || kind === "all")
						library.agents = await client.listCustomAgents().catch(String);
					const text = show(library);
					return event.query ? `${text}\n\n(Looked for: ${event.query})` : text;
				}
				case "app_settings":
					return show({
						where:
							"HitchQuill terminal: settings come from flags, environment and ~/.hitchquill",
						mode: this.state.mode,
						model: this.state.model ?? "Auto",
						effort: this.state.effort ?? "default",
						permissionMode: this.state.permissionMode ?? "review",
						commandPolicy: this.state.permission,
						worktreeForNewChats: this.worktree === "new",
						desktopNotifications: this.notify,
					});
			}
		}
		if ("task" in event && "action" in event)
			return event.type === "app_scheduled_describe"
				? describeScheduledChange(event)
				: this.manageScheduled(event);
		if (event.type === "app_view_request") {
			if (event.action === "list")
				return [
					"This chat runs in the HitchQuill terminal (the hqai CLI). Its views are commands the person types:",
					"  /changes  this chat's changes, hunk by hunk",
					"  /bg       background commands and sub-agents",
					"  /schedule scheduled tasks · /cloud cloud tasks · /usage spending",
					"  /open     what this chat made (canvases, mockups, images, artifacts)",
					"There are no app windows to open or read; ask for the data itself (app_data) instead.",
				].join("\n");
			if (event.view === "changes" || event.view === "review") {
				const files = await chatChanges(this.cwd, this.workPlace?.baseCommit);
				return files.length
					? files
							.map(
								(file) =>
									`${file.status} ${file.path} +${file.added} -${file.removed}`,
							)
							.join("\n")
					: "No changes in this chat's folder.";
			}
			return `The HitchQuill terminal has no "${event.view ?? "app"}" view to ${event.action}. Tell the person which /command shows it (app_view list names them), or ask for the data itself.`;
		}
		// app_chat_request: the chat list's archive, pins and folders live in
		// the app's sidebar.
		return `Not done: the chat list (archive, pin, read state, folders) lives in the HitchQuill app's sidebar, and this chat runs in the terminal. Tell the person to ${event.op.replace(/_/g, " ")} it from the app.`;
	}

	/** A scheduled-task change the person already approved. */
	private async manageScheduled(event: ScheduledEvent): Promise<string> {
		const cloud = event.place === "cloud" ? ["--cloud"] : [];
		const target = event.task;
		let args: string[];
		switch (event.action) {
			case "run":
				args = ["schedule", "run", target, ...cloud];
				break;
			case "pause":
			case "resume":
				args = ["schedule", event.action, target, ...cloud];
				break;
			case "delete":
				args = ["schedule", "rm", target, ...cloud, "--yes"];
				break;
			case "update":
				args = [
					"schedule",
					"edit",
					target,
					...cloud,
					...(event.name ? ["--name", event.name] : []),
					...(event.prompt ? ["--prompt", event.prompt] : []),
					...(event.schedule
						? ["--schedule-json", JSON.stringify(event.schedule)]
						: []),
					...(event.permissions ? ["--permissions", event.permissions] : []),
					...(event.modelId !== undefined ? ["--model", event.modelId] : []),
					...(event.effort ? ["--effort", event.effort] : []),
					...(event.folder ? ["--folder", event.folder] : []),
					"--yes",
				];
				break;
			default:
				return `The HitchQuill terminal cannot ${event.action.replace(/_/g, " ")} a scheduled task; the person can do it in the app's Scheduled tab.`;
		}
		const result = await this.cli(args, this.options.workspace);
		this.say(
			result.ok
				? `notice: Scheduled task "${target}": ${event.action} done`
				: `error: Scheduled task "${target}": ${result.message}`,
		);
		return result.ok
			? `Done: ${event.action} "${target}".${result.message ? `\n${result.message}` : ""}`
			: `Failed: ${result.message}`;
	}

	private async cloudLog(
		event: Extract<AgentEvent, { type: "cloud_log_request" }>,
	): Promise<string> {
		let task = event.task;
		if (!task) {
			const listed = await this.cli([
				"cloud",
				"list",
				"--chat",
				this.state.sessionId,
			]);
			const tasks = ((listed.data as { tasks?: unknown[] } | undefined)
				?.tasks ?? []) as Array<{ id?: string; createdAt?: string }>;
			task = tasks
				.filter((each) => each.id)
				.sort((a, b) =>
					(b.createdAt ?? "").localeCompare(a.createdAt ?? ""),
				)[0]?.id;
			if (!task) return "This chat has no cloud tasks.";
		}
		const result = await this.cli([
			"cloud",
			"logs",
			task,
			...(event.stream === "pod" ? ["--pod"] : []),
			...(event.query ? ["--search", event.query] : []),
			...(event.tail
				? ["--tail", String(event.limit)]
				: ["--limit", String(event.limit)]),
		]);
		return result.ok
			? typeof result.data === "string"
				? result.data
				: JSON.stringify(result.data ?? result.message, null, 2)
			: result.message;
	}

	// -------------------------------------------------------------------
	// Changes: review, keep or undo each hunk; undo the last edit

	private async reviewChanges(only?: string): Promise<void> {
		const files = (
			await chatChanges(this.cwd, this.workPlace?.baseCommit)
		).filter((file) => !only || file.path === only || file.path.endsWith(only));
		if (!files.length) {
			this.say(
				only
					? `notice: No changes in ${only}`
					: "notice: No changes yet in this chat's folder",
			);
			return;
		}
		const added = files.reduce((sum, file) => sum + file.added, 0);
		const removed = files.reduce((sum, file) => sum + file.removed, 0);
		const base = this.workPlace?.baseCommit
			? `since ${this.workPlace.branch} started (${this.workPlace.baseCommit.slice(0, 8)})`
			: "against HEAD";
		const list = files.slice(0, 30);
		this.openDialog({
			title: `Changes · ${plural(files.length, "file")} · ${this.paint.green(`+${added}`)} ${this.paint.red(`-${removed}`)}`,
			body: [this.paint.dim(base)],
			items: [
				...list.map((file) => ({
					label: `${file.path}`,
					detail: `${file.status} · +${file.added} -${file.removed} · ${plural(file.hunks.length, "change")}`,
				})),
				{ label: "Show the whole diff in the chat" },
				{ label: "Undo every change…", detail: "puts all these files back" },
			],
			selected: 0,
			hint: "enter to review a file · esc to close",
			choose: async (index) => {
				const file = list[index];
				if (file) {
					this.reviewFile(file, 0);
					return;
				}
				if (index === list.length) {
					for (const each of files)
						this.say(
							`diff ${each.path}\n${each.hunks.flatMap((hunk) => [hunk.header, ...hunk.lines]).join("\n")}`,
						);
					this.render();
					return;
				}
				this.confirmUndoAll(files);
			},
			cancel: () => undefined,
		});
		this.render();
	}

	private reviewFile(file: FileChange, at: number): void {
		const hunk = file.hunks[at];
		if (!hunk) {
			void this.reviewChanges();
			return;
		}
		const untracked = file.status === "added";
		const next = async () => {
			const fresh = (
				await chatChanges(this.cwd, this.workPlace?.baseCommit)
			).find((each) => each.path === file.path);
			if (fresh && at < fresh.hunks.length) this.reviewFile(fresh, at);
			else void this.reviewChanges();
			this.render();
		};
		this.openDialog({
			title: `${file.path} · change ${at + 1} of ${file.hunks.length}`,
			body: [hunk.header, ...hunk.lines].map((line) =>
				colorDiffLine(line, this.paint),
			),
			bodyOffset: 0,
			items: [
				{
					label: "Keep it",
					detail:
						at + 1 < file.hunks.length ? "next change" : "back to the files",
				},
				{ label: "Undo this change" },
				{
					label:
						file.hunks.length > 1
							? `Undo all ${file.hunks.length} changes in this file`
							: file.status === "added"
								? "Undo it: delete this new file"
								: "Undo every change in this file",
				},
				{ label: "Back to the files" },
			],
			selected: 0,
			hint: "enter to choose · pgup/pgdn scroll · esc to close",
			choose: async (index) => {
				if (index === 0) {
					if (at + 1 < file.hunks.length) this.reviewFile(file, at + 1);
					else void this.reviewChanges();
				} else if (index === 1 || index === 2) {
					const result = await revertHunks(
						this.cwd,
						file,
						index === 1 ? [hunk] : file.hunks,
						untracked,
					);
					this.say(
						result.ok
							? `notice: ${result.message}`
							: `error: ${result.message}`,
					);
					if (index === 2 || !result.ok) void this.reviewChanges();
					else await next();
				} else void this.reviewChanges();
				this.render();
			},
			cancel: () => undefined,
		});
	}

	private confirmUndoAll(files: FileChange[]): void {
		this.openDialog({
			title: `Undo every change in ${plural(files.length, "file")}?`,
			body: [
				...files.slice(0, 12).map((file) => `  ${file.path}`),
				this.paint.yellow(
					"New files are deleted. Committed work stays committed.",
				),
			],
			items: [{ label: "Yes, undo them all" }, { label: "No" }],
			selected: 1,
			tone: "warning",
			hint: "enter to choose · esc for no",
			choose: async (index) => {
				if (index !== 0) return;
				let undone = 0;
				for (const file of files) {
					const result = await revertHunks(
						this.cwd,
						file,
						file.hunks,
						file.status === "added",
					);
					if (result.ok) undone += 1;
					else this.say(`error: ${file.path}: ${result.message}`);
				}
				this.say(`notice: Undid the changes in ${plural(undone, "file")}`);
				this.render();
			},
			cancel: () => undefined,
		});
	}

	/** Puts back the files HitchQuill's last edit changed (its checkpoint). */
	private async undoLastEdit(): Promise<void> {
		const { client } = this.options;
		let last = this.checkpoints.at(-1);
		if (!last) {
			const listed = await client.listCheckpoints().catch(() => []);
			const mine = (listed as Array<Record<string, unknown>>)
				.filter(
					(each) => !each.sessionId || each.sessionId === this.state.sessionId,
				)
				.sort((a, b) =>
					String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")),
				)[0];
			if (mine?.id)
				last = {
					id: String(mine.id),
					paths: Array.isArray(mine.paths) ? (mine.paths as string[]) : [],
				};
		}
		if (!last) {
			this.say("notice: No edit to undo in this chat");
			return;
		}
		const checkpoint = last;
		this.openDialog({
			title: "Undo HitchQuill's last edit?",
			body: checkpoint.paths
				.slice(0, 12)
				.map((path) => `  ${displayPath(path)}`),
			items: [{ label: "Yes, put these files back" }, { label: "No" }],
			selected: 0,
			hint: "enter to choose · esc for no",
			choose: async (index) => {
				if (index !== 0) return;
				try {
					await client.restoreCheckpoint({ checkpointId: checkpoint.id });
					this.checkpoints = this.checkpoints.filter(
						(each) => each.id !== checkpoint.id,
					);
					this.say(
						`notice: Undid the last edit · restored ${plural(checkpoint.paths.length, "file")}`,
					);
				} catch (error) {
					this.say(
						`error: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
				this.render();
			},
			cancel: () => undefined,
		});
	}

	// -------------------------------------------------------------------
	// Background work: commands left running, sub-agents

	private async background(): Promise<void> {
		const { client } = this.options;
		const [listedProcesses, subagents] = await Promise.all([
			client
				.listChatProcesses({ sessionId: this.state.sessionId })
				.catch(() => []),
			this.chatSubagents(),
		]);
		const processes = Array.isArray(listedProcesses) ? listedProcesses : [];
		const rows: Array<{
			label: string;
			detail?: string;
			open(): void | Promise<void>;
		}> = [];
		for (const process of processes) {
			const tail = process.output
				.map((chunk) => chunk.data)
				.join("")
				.split("\n")
				.filter((line) => line.trim())
				.slice(-1)[0];
			rows.push({
				label: `${process.background ? "⏵ background" : "⏵ command"} ${process.processId.slice(0, 8)}`,
				detail: tail ? truncate(stripAnsi(tail), 80) : "no output yet",
				open: () => this.processBox(process),
			});
		}
		for (const agent of subagents)
			rows.push({
				label: `◆ ${agent.title}`,
				detail: `${agent.status}${agent.model ? ` · ${agent.model}` : ""}`,
				open: () => this.subagentBox(agent),
			});
		if (!rows.length) {
			this.say("notice: Nothing running in the background for this chat");
			return;
		}
		this.openDialog({
			title: `Background · ${plural(processes.length, "command")} · ${plural(subagents.length, "sub-agent")}`,
			body: [],
			items: rows.map(({ label, detail }) => ({ label, detail })),
			selected: 0,
			hint: "enter to open · esc to close",
			choose: (index) => rows[index]?.open(),
			cancel: () => undefined,
		});
		this.render();
	}

	private async chatSubagents(): Promise<
		Array<{
			runId: string;
			title: string;
			status: string;
			model?: string;
			report?: string;
		}>
	> {
		const { client } = this.options;
		const listed = await client
			.listSubagents({ compact: true })
			.catch(() => [] as Array<Record<string, unknown>>);
		// Like the app's Background box: this chat's, newest first.
		return (Array.isArray(listed) ? listed : [])
			.filter((run) => run.sessionId === this.state.sessionId)
			.sort((a, b) =>
				String(b.updatedAt ?? b.createdAt ?? "").localeCompare(
					String(a.updatedAt ?? a.createdAt ?? ""),
				),
			)
			.map((run) => {
				const objective = String(run.objective ?? run.title ?? "Sub-agent");
				const said = run.result ?? run.error;
				return {
					runId: String(run.id ?? run.runId ?? ""),
					title: truncate(objective.split("\n")[0] ?? objective, 70),
					status: String(run.status ?? "unknown"),
					model: typeof run.model === "string" ? run.model : undefined,
					report: typeof said === "string" ? said : undefined,
				};
			})
			.filter((run) => run.runId);
	}

	private processBox(process: {
		processId: string;
		output: Array<{ stream: "stdout" | "stderr"; data: string }>;
	}): void {
		const lines = stripAnsi(process.output.map((chunk) => chunk.data).join(""))
			.split("\n")
			.slice(-400);
		this.openDialog({
			title: `Command ${process.processId.slice(0, 8)}`,
			body: lines.length ? lines : ["(no output yet)"],
			bodyOffset: Math.max(0, lines.length - 12),
			items: [{ label: "Stop it" }, { label: "Back" }],
			selected: 1,
			hint: "enter to choose · pgup/pgdn scroll · esc to close",
			choose: async (index) => {
				if (index === 0) {
					const result = await this.options.client
						.cancelProcess({ processId: process.processId })
						.catch(() => ({ cancelled: false }));
					this.say(
						`notice: ${result.cancelled ? "Stopped" : "Could not stop"} command ${process.processId.slice(0, 8)}`,
					);
				} else await this.background();
				this.render();
			},
			cancel: () => undefined,
		});
	}

	private subagentBox(agent: {
		runId: string;
		title: string;
		status: string;
		report?: string;
	}): void {
		const running = /^(running|queued|waiting-approval)$/.test(agent.status);
		const items = [
			...(running
				? [
						{
							label: "Send it a message…",
							detail: "it reads it at its next step",
						},
						{ label: "Stop it" },
					]
				: []),
			{ label: "Back" },
		];
		this.openDialog({
			title: `${agent.title} · ${agent.status}`,
			body: agent.report ? agent.report.split("\n") : [],
			bodyOffset: 0,
			items,
			selected: 0,
			typeItem: running ? 0 : undefined,
			hint: "enter to choose · esc to close",
			choose: async (index) => {
				if (running && index === 1) {
					const result = await this.options.client
						.cancelSubagent({ runId: agent.runId })
						.catch(() => ({ cancelled: false }));
					this.say(
						`notice: ${result.cancelled ? "Stopped" : "Could not stop"} ${agent.title}`,
					);
				} else await this.background();
				this.render();
			},
			type: async (text) => {
				const result = await this.options.client
					.messageSubagent({ runId: agent.runId, text })
					.catch((error: unknown) => {
						this.say(
							`error: ${error instanceof Error ? error.message : String(error)}`,
						);
						return undefined;
					});
				if (result)
					this.say(
						`you → ${agent.title}: ${text}`,
						`notice: ${result.queued ? "Sent; it reads it at its next step" : "Not sent: it has finished"}`,
					);
				this.render();
			},
			cancel: () => undefined,
		});
	}

	// -------------------------------------------------------------------
	// Model, title, search

	private async modelPicker(): Promise<void> {
		let failure: string | undefined;
		const models =
			(await this.options.listModels?.().catch((error: unknown) => {
				failure = error instanceof Error ? error.message : String(error);
				return [];
			})) ?? [];
		if (!models.length) {
			// Say why there is no list: a sign-in that ran out reads the same as
			// a provider with no models otherwise.
			if (failure)
				this.say(`error: Couldn't load the models: ${failure.trim()}`);
			this.say(
				`notice: model: ${this.state.model ?? "Auto"} · /model ID to change, /model auto for Auto`,
			);
			return;
		}
		const shown = [
			{ id: "auto", detail: "HitchQuill picks for each message" },
			...models,
		].slice(0, 9);
		const current = shown.findIndex(
			(model) => model.id === (this.state.model ?? "auto"),
		);
		this.openDialog({
			title: "Choose a model",
			body:
				models.length > 8
					? [
							this.paint.dim(
								`${models.length} models; /model ID picks any of them`,
							),
						]
					: [],
			items: shown.map((model) => ({
				label: `${model.id === "auto" ? "Auto" : model.id}${model.id === (this.state.model ?? "auto") ? " ✔" : ""}`,
				detail: model.detail,
			})),
			selected: Math.max(0, current),
			hint: "enter to choose · esc to keep this one",
			choose: (index) => {
				const model = shown[index];
				if (!model) return;
				this.state.model = model.id === "auto" ? undefined : model.id;
				this.say(`notice: model: ${this.state.model ?? "Auto"}`);
				this.render();
			},
			cancel: () => undefined,
		});
	}

	private async searchChats(query: string): Promise<void> {
		if (!query) {
			this.say(
				"notice: /search TEXT finds it in this chat and your other chats",
			);
			return;
		}
		const lower = query.toLowerCase();
		const here = this.state.transcript
			.map((entry, index) => ({ entry, index }))
			.filter(({ entry }) => entry.toLowerCase().includes(lower))
			.slice(-5);
		const others = (
			await this.options.client
				.searchSessions({ query, limit: 8 })
				.catch(() => [])
		).filter((session) => session.id !== this.state.sessionId);
		const lines = [
			`Search: ${query}`,
			...(here.length
				? [
						"  In this chat:",
						...here.map(({ entry }) => {
							const at = entry.toLowerCase().indexOf(lower);
							const start = Math.max(0, at - 30);
							return `    …${entry.slice(start, at + query.length + 50).replace(/\s+/g, " ")}…`;
						}),
					]
				: ["  Not in this chat."]),
		];
		this.say(...lines.map((line, index) => (index ? line : `notice: ${line}`)));
		if (!others.length) return;
		this.openDialog({
			title: `In your other chats · "${query}"`,
			body: [],
			items: others.slice(0, 8).map((session) => ({
				label: truncate(
					session.title || session.id,
					Math.max(20, this.width - 30),
				),
				detail: ago(session.updatedAt),
			})),
			selected: 0,
			hint: "enter to resume that chat · esc to stay here",
			choose: async (index) => {
				const chosen = others[index];
				if (chosen) await this.load(chosen.id);
				this.render();
			},
			cancel: () => undefined,
		});
	}

	private async worktreeCommand(arg: string): Promise<void> {
		const place = this.workPlace;
		if (!arg) {
			this.say(
				place
					? `notice: ${place.mode === "shared" ? "Works in" : "Own worktree"} ${displayPath(place.path)} · branch ${place.branch} · from ${place.baseCommit.slice(0, 8)}`
					: `notice: ${this.worktree === "new" ? "The first message makes a worktree of its own (/worktree here works in this folder instead)" : "Works in this folder (/worktree new gives the chat a worktree of its own)"}`,
			);
			return;
		}
		if (arg !== "new" && arg !== "here") {
			this.say("notice: /worktree new or /worktree here");
			return;
		}
		if (place) {
			this.say(
				`notice: This chat already works in ${displayPath(place.path)}; /clear starts a new chat that can work elsewhere`,
			);
			return;
		}
		this.worktree = arg === "new" ? "new" : "shared";
		this.worktreeChosen = true;
		this.say(
			`notice: ${arg === "new" ? "This chat gets a worktree of its own with its first message" : "This chat works in this folder"}`,
		);
	}

	// -------------------------------------------------------------------
	// Shell (!) and memory (#)

	private async shell(command: string): Promise<void> {
		if (!command) {
			this.say("notice: Type a shell command after !, e.g. !git status");
			return;
		}
		this.say(`! ${command}`);
		this.render();
		const output = await new Promise<{ text: string; code: number | null }>(
			(resolveRun) => {
				const child = spawn(process.env.SHELL || "/bin/sh", ["-c", command], {
					cwd: this.cwd,
					stdio: ["ignore", "pipe", "pipe"],
					env: { ...process.env, TERM: "dumb" },
				});
				let text = "";
				const add = (chunk: Buffer) => {
					text += chunk.toString("utf8");
					if (text.length > 200_000) text = text.slice(-200_000);
					this.outputTail = text.split("\n").filter(Boolean).slice(-5);
					this.render();
				};
				child.stdout.on("data", add);
				child.stderr.on("data", add);
				child.on("error", (error) =>
					resolveRun({ text: error.message, code: 127 }),
				);
				child.on("close", (code) => resolveRun({ text, code }));
			},
		);
		this.outputTail = [];
		const text = stripAnsi(output.text).trimEnd();
		this.say(
			`tool result: ${text || "(no output)"}${output.code ? `\n(exit code ${output.code})` : ""}`,
		);
		// Like Claude Code: what you ran goes with your next message.
		this.shellContext.push({
			path: `shell: ${command}`,
			content: `$ ${command}\n${text.slice(-20_000)}${output.code ? `\n(exit code ${output.code})` : ""}`,
			reason: "tui-shell",
		});
	}

	/** Adds an image to the next message: a file, or the clipboard's. */
	private async attachImage(path?: string): Promise<void> {
		try {
			const image = path
				? await readImage(resolve(this.cwd, path))
				: await clipboardImage();
			if (!image) {
				this.flash(
					"No image on the clipboard · /image FILE attaches one, or drag a file in",
				);
				this.render();
				return;
			}
			if (this.images.length >= 8) {
				this.flash("Up to 8 images go with one message");
				this.render();
				return;
			}
			this.images.push(image);
			this.flash(
				`Attached ${image.name ?? "an image"} (${Math.ceil((image.sizeBytes ?? 0) / 1024)} KB) to your next message`,
			);
		} catch (error) {
			this.say(
				`error: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		this.render();
	}

	private memoryIo() {
		return {
			json: false,
			env: process.env,
			workspace: this.cwd,
			flags: {},
			emit: () => undefined,
		};
	}

	/** Learned-memory suggestions waiting for a yes, one at a time, like the
	 * app's Memory panel: nothing is used until it is accepted. */
	private async memorySuggestions(quiet = false): Promise<void> {
		const path = learnedMemoryPath(process.env);
		const waiting = await readLearnedMemory(path)
			.then((file) =>
				pendingSuggestions(pruneLearned(file), this.options.workspace),
			)
			.catch(() => []);
		if (quiet) {
			if (waiting.length)
				this.say(
					`notice: ${plural(waiting.length, "memory suggestion")} waiting · /memory suggestions`,
				);
			return;
		}
		const entry = waiting[0];
		if (!entry) {
			this.say("notice: No memory suggestions waiting");
			return;
		}
		this.openDialog({
			title: `Remember this? (${waiting.length} waiting)`,
			body: [
				entry.text,
				this.paint.dim(`Learned from your chats · ${entry.scope}`),
			],
			items: [
				{ label: "Yes, remember it" },
				{ label: "Yes, for this project only" },
				{ label: "No, never suggest it again" },
				{ label: "Later" },
			],
			selected: 0,
			hint: "enter to choose · esc for later",
			choose: async (index) => {
				if (index === 3) return;
				try {
					await updateLearnedMemory(
						(each) =>
							index === 2
								? dismissEntry(each, entry.id)
								: acceptEntry(each, entry.id, {
										scope: index === 1 ? "project" : undefined,
										workspace: this.options.workspace,
									}),
						path,
					);
					this.say(
						`notice: ${index === 2 ? "Dismissed" : "Remembered"}: ${entry.text}`,
					);
				} catch (error) {
					this.say(
						`error: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
				if (waiting.length > 1) await this.memorySuggestions();
				this.render();
			},
			cancel: () => undefined,
		});
	}

	private async remember(text: string): Promise<void> {
		if (!text) {
			this.say(
				"notice: Type a rule after #, e.g. # always run the linter before committing",
			);
			return;
		}
		const result = await addMemory(this.memoryIo(), text, "user");
		this.say(
			`notice: ${result.added ? `Remembered in ~/.hitchquill/MEMORY.md: ${result.rule.text}` : `Not added: ${result.reason}`}`,
		);
	}

	// -------------------------------------------------------------------
	// Chats: resume, clear, rewind

	private async load(sessionId: string, announce = true): Promise<void> {
		const session = await this.options.client.getSession(sessionId);
		if (!session) throw new Error(`no chat ${sessionId}`);
		this.state.sessionId = session.id;
		if (
			session.activeMode &&
			(CHAT_MODES as readonly string[]).includes(session.activeMode)
		)
			this.state.mode = session.activeMode;
		this.state.transcript.splice(
			0,
			this.state.transcript.length,
			...transcriptOf(session.messages),
		);
		this.checkpoints = [];
		await this.loadWorkPlace();
		if (announce || session.messages.length)
			this.say(
				`notice: Resumed "${session.title || session.id}" · ${plural(userTurns(session.messages).length, "message")}`,
			);
		this.committed = Number.MAX_SAFE_INTEGER;
	}

	/** The chat's worktree, said quietly (a resumed chat's footer shows it). */
	private async loadWorkPlace(): Promise<void> {
		const result = await this.options.client
			.getWorkLocation({ sessionId: this.state.sessionId })
			.catch(() => undefined);
		this.workPlace = result?.workLocation ?? undefined;
		this.state.cwd = displayPath(this.cwd);
		if (this.workPlace)
			void workspaceFiles(this.workPlace.path).then((files) => {
				this.files = files;
			});
	}

	private async resumePicker(): Promise<void> {
		const sessions = (
			await this.options.client.listSessionSummaries({ limit: 30 })
		).filter((item) => item.id !== this.state.sessionId);
		if (!sessions.length) {
			this.say("notice: No other chats to resume");
			return;
		}
		this.openDialog({
			title: "Resume a chat",
			body: [],
			items: sessions.slice(0, 9).map((item) => ({
				label: truncate(item.title || item.id, Math.max(20, this.width - 30)),
				detail: `${ago(item.updatedAt)}${item.isRunning ? " · running" : ""}`,
			})),
			selected: 0,
			hint: "↑/↓ to choose · enter to resume · esc to cancel · /resume ID for older ones",
			choose: async (index) => {
				const chosen = sessions[index];
				if (chosen) await this.load(chosen.id);
				this.render();
			},
			cancel: () => undefined,
		});
	}

	private async rewindPicker(): Promise<void> {
		const session = await this.options.client.getSession(this.state.sessionId);
		const turns = userTurns(session?.messages ?? []);
		if (!turns.length) {
			this.flash("Nothing to rewind yet");
			this.render();
			return;
		}
		const recent = turns.slice(-9).reverse();
		this.openDialog({
			title: "Rewind the chat to just before…",
			body: [],
			items: recent.map((turn) => ({
				label: truncate(turn.text, Math.max(20, this.width - 14)),
				detail: `message ${turn.number}`,
			})),
			selected: 0,
			hint: "enter to choose · esc to cancel",
			choose: (index) => {
				const turn = recent[index];
				if (!turn) return;
				this.openDialog({
					title: `Rewind to before message ${turn.number}`,
					body: [this.paint.dim(truncate(turn.text, 200))],
					items: [
						{ label: "Restore the chat only" },
						{ label: "Restore the chat and the files those turns changed" },
					],
					selected: 0,
					hint: "enter to confirm · esc to cancel",
					choose: async (which) => {
						const result = await rewindToTurn(
							this.options.client,
							this.state.sessionId,
							turn.number,
							which === 1,
						);
						const after = await this.options.client.getSession(
							this.state.sessionId,
						);
						this.state.transcript.splice(
							0,
							this.state.transcript.length,
							...transcriptOf(after?.messages ?? []),
						);
						this.committed = Number.MAX_SAFE_INTEGER;
						this.say(
							`notice: Rewound ${plural(result.removedMessages, "message")}${result.restoredFiles.length ? ` and restored ${plural(result.restoredFiles.length, "file")}` : ""}`,
						);
						// What you said there comes back to the prompt, to edit.
						this.editor.set(turn.text);
						this.render();
					},
					cancel: () => undefined,
				});
			},
			cancel: () => undefined,
		});
	}

	/** /config: what hqai chat remembers, each choice saved at once. */
	private configDialog(selected = 0): void {
		const onOff = (value: boolean) => (value ? "on" : "off");
		const items = [
			{
				label: `Vim mode: ${onOff(Boolean(this.vim))}`,
				detail: "Esc for normal mode, i to type",
			},
			{
				label: `Desktop notifications: ${onOff(this.notify)}`,
				detail: "When a long run ends or waits for you",
			},
			{
				label: `Reduced motion: ${onOff(this.prefs.reducedMotion)}`,
				detail: "A still mascot and a slower spinner",
			},
			{
				label: `Status line: ${this.settings.statusLine?.command ?? "off"}`,
				detail: "Type a command whose first line shows under the prompt",
			},
			{
				label: `Model: ${this.state.model ?? "Auto"}`,
				detail: "Choose the model",
			},
		];
		this.openDialog({
			title: "Settings",
			body: [this.paint.dim(`Saved in ${displayPath(settingsPath())}`)],
			items,
			selected,
			typeItem: 3,
			hint: "enter to change · esc to close",
			choose: async (index) => {
				if (index === 0) {
					this.vim = this.vim ? undefined : { mode: "insert" };
					await this.saveSettings({ vim: Boolean(this.vim) });
				} else if (index === 1) {
					this.notify = !this.notify;
					await this.saveSettings({ notify: this.notify });
				} else if (index === 2) {
					this.prefs.reducedMotion = !this.prefs.reducedMotion;
					await this.saveSettings({
						reducedMotion: this.prefs.reducedMotion,
					});
				} else if (index === 4) {
					await this.modelPicker();
					return;
				}
				this.configDialog(index);
			},
			type: async (text) => {
				const command = text.trim();
				await this.saveSettings({
					statusLine:
						command && command !== "off"
							? { type: "command", command }
							: undefined,
				});
				this.refreshStatusLine();
				this.configDialog(3);
			},
			cancel: () => undefined,
		});
	}

	/** /hooks: the project's hooks (.hitchquill/hooks/*.json) and any that
	 * did not load. Team hooks come from enabled plugins (/plugins). */
	private async showHooks(): Promise<void> {
		const found = await discoverRuntimeHooks({ workspaceRoot: this.cwd }).catch(
			(error: unknown) => ({
				hooks: [],
				diagnostics: [
					{
						path: ".hitchquill/hooks",
						severity: "error" as const,
						message: error instanceof Error ? error.message : String(error),
					},
				],
			}),
		);
		const rows = found.hooks.map(
			(hook) =>
				`  ${hook.config.stage.padEnd(15)} ${hook.config.id}${hook.config.enabled ? "" : " (off)"} · ${[hook.config.command, ...hook.config.args].join(" ")} · ${hook.provenance.trust}`,
		);
		this.say(
			found.hooks.length
				? `notice: ${plural(found.hooks.length, "hook")} in .hitchquill/hooks:`
				: 'notice: No hooks in .hitchquill/hooks. A hook is a JSON file there: { "schemaVersion": 1, "id": "lint", "stage": "edit", "priority": 0, "enabled": true, "trust": "untrusted", "command": "npm", "args": ["run", "lint"], "timeoutMs": 30000, "maxOutputBytes": 65536 }. Stages: prompt, read, edit, terminal, mcp, subagent, compaction, completion, workspace-open.',
			...rows,
			...found.diagnostics.map(
				(item) => `error: ${item.path}: ${item.message}`,
			),
		);
	}

	/** /plugins [enable|disable ID]: installed plugins, and turning one on or
	 * off. */
	private async plugins(args: string[]): Promise<void> {
		const { client } = this.options;
		const [action, id] = args;
		if ((action === "enable" || action === "disable") && id) {
			try {
				await client.setPluginState({ id, enabled: action === "enable" });
				this.say(
					`notice: ${id} ${action === "enable" ? "on" : "off"} · new chats load it ${action === "enable" ? "" : "no more"}`.trim(),
				);
			} catch (error) {
				this.say(
					`error: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			return;
		}
		const list = await client.listPlugins().catch((error: unknown) => {
			this.say(
				`error: Couldn't list plugins: ${error instanceof Error ? error.message : String(error)}`,
			);
			return undefined;
		});
		if (!list) return;
		if (!list.length) {
			this.say(
				"notice: No plugins installed. Plugins add skills and hooks; your team's marketplace lists them in the app's Library.",
			);
			return;
		}
		this.say(
			`notice: ${plural(list.length, "plugin")} · /plugins enable|disable ID`,
			...list.map((plugin) => {
				const active = (
					plugin.versions as
						| Array<{ manifest?: { version?: string; description?: string } }>
						| undefined
				)?.find(
					(version) => version.manifest?.version === plugin.activeVersion,
				)?.manifest;
				return `  ${plugin.enabled ? "●" : "○"} ${String(plugin.id)} ${String(plugin.activeVersion ?? "")}${active?.description ? ` · ${active.description}` : ""}`;
			}),
		);
	}

	// -------------------------------------------------------------------
	// Slash commands

	private async slash(input: string): Promise<void> {
		const { client } = this.options;
		const workspace = this.cwd;
		const [command = "", ...args] = input.split(/\s+/);
		const rest = input.slice(command.length).trim();
		const state = this.state;
		switch (command) {
			case "/quit":
			case "/exit":
				return this.close();
			case "/help":
				this.say(
					"Commands:",
					...SLASH_COMMANDS.map(
						(item) =>
							`  ${`${item.name}${item.args ? ` ${item.args}` : ""}`.padEnd(34)} ${item.description}`,
					),
					"",
					"Keys: esc interrupts · esc esc rewinds · shift+tab permission mode · ctrl+o expands output",
					"      ctrl+r history search · \\⏎ or ctrl+j newline · ! runs a shell command · # remembers a rule",
					"      @path adds a file · ctrl+c clears, then exits · ctrl+d exits · ctrl+l redraws",
				);
				return;
			case "/clear":
				if (this.active.size) {
					this.say("notice: Stop the current run first (esc)");
					return;
				}
				state.sessionId = `cli-${randomUUID()}`;
				state.transcript.splice(0);
				state.attachments = [];
				this.spentUsd = undefined;
				this.committed = Number.MAX_SAFE_INTEGER;
				this.say("notice: New chat · /resume returns to the earlier one");
				return;
			case "/resume":
				if (args[0]) await this.load(args[0]);
				else await this.resumePicker();
				return;
			case "/rewind":
				if (!args.length) {
					await this.rewindPicker();
					return;
				}
				break;
			case "/config":
			case "/settings":
				this.configDialog();
				return;
			case "/vim":
				this.vim = this.vim ? undefined : { mode: "insert" };
				await this.saveSettings({ vim: Boolean(this.vim) });
				this.say(
					`notice: Vim mode ${this.vim ? "on: esc for normal mode, i to type" : "off"}`,
				);
				return;
			case "/statusline":
				if (!rest) {
					this.say(
						this.settings.statusLine
							? `notice: Status line: ${this.settings.statusLine.command} · /statusline off removes it`
							: "notice: /statusline COMMAND shows the first line a command prints under the prompt. It reads the session as JSON on stdin (model, cwd, cost), like Claude Code's.",
					);
					return;
				}
				await this.saveSettings({
					statusLine:
						rest === "off" ? undefined : { type: "command", command: rest },
				});
				this.refreshStatusLine();
				this.say(
					rest === "off"
						? "notice: Status line off"
						: `notice: Status line: ${rest}`,
				);
				return;
			case "/hooks":
				await this.showHooks();
				return;
			case "/plugins":
			case "/plugin":
				await this.plugins(args);
				return;
			case "/init":
				await this.send(INIT_PROMPT, { shown: "/init" });
				return;
			case "/review": {
				const review = parseReviewArgs(args);
				const prompt = reviewPrompt({
					...review,
					rules: await loadReviewInstructions(workspace).catch(() => ""),
				});
				await this.send(prompt, { shown: input, mode: "ask" });
				return;
			}
			case "/plan":
				if (this.pendingPlan) {
					const plan = this.pendingPlan;
					this.pendingPlan = undefined;
					plan.open();
				} else {
					state.mode = "plan";
					this.say(
						"notice: plan mode: HitchQuill plans first and asks before it builds",
					);
				}
				return;
			case "/model":
				if (!rest) await this.modelPicker();
				else {
					state.model =
						rest === "auto" || rest === "default" ? undefined : rest;
					this.say(`notice: model: ${state.model ?? "Auto"}`);
				}
				return;
			case "/effort":
				if (!rest)
					this.say(
						`notice: effort: ${state.effort ?? "default"} (${EFFORTS.join(", ")}, or default)`,
					);
				else if (rest === "default" || rest === "auto") {
					state.effort = undefined;
					this.say("notice: effort: default");
				} else if ((EFFORTS as readonly string[]).includes(rest)) {
					state.effort = rest;
					this.say(`notice: effort: ${rest}`);
				} else
					this.say(
						`notice: unknown effort "${rest}"; choose ${EFFORTS.join(", ")} or default`,
					);
				return;
			case "/cost":
				this.say(
					this.spentUsd === undefined
						? "notice: Nothing spent in this chat yet (hqai usage shows your totals)"
						: `notice: This chat has spent $${this.spentUsd.toFixed(4)}${this.budgetUsd ? ` of its $${this.budgetUsd} limit` : ""} · ${compactNumber(this.tokens)} output tokens in the last run`,
				);
				return;
			case "/status":
				this.say(
					"Status:",
					`  chat         ${state.sessionId}`,
					`  folder       ${state.cwd}`,
					`  mode         ${state.mode}`,
					`  model        ${state.model ?? "Auto"}`,
					`  effort       ${state.effort ?? "default"}`,
					`  permissions  ${state.permissionMode ?? "review"} (command policy: ${state.permission})`,
					`  context      ${state.contextPercent === undefined ? "unknown until the first reply" : `${state.contextPercent.toFixed(0)}% used`}`,
					...(this.spentUsd !== undefined
						? [`  spent        $${this.spentUsd.toFixed(4)}`]
						: []),
				);
				return;
			case "/memory":
				if (rest === "suggestions" || rest === "suggested")
					await this.memorySuggestions();
				else if (rest) await this.remember(rest);
				else {
					const rules = await listMemory(this.memoryIo());
					this.say(
						...(rules.length
							? rules.map(
									(rule) =>
										`  ${rule.id}  ${rule.scope === "project" ? "(project) " : ""}${rule.text}`,
								)
							: ["notice: No memory yet. # TEXT or /memory TEXT adds a rule"]),
					);
				}
				return;
			case "/diff": {
				const stat = await git(workspace, ["diff", "--stat", "HEAD"]);
				const untracked = await git(workspace, [
					"ls-files",
					"--others",
					"--exclude-standard",
				]);
				this.say(
					`tool result: ${[
						stat.trim() || "No changes to tracked files",
						...(untracked.trim()
							? [
									"New files:",
									...untracked
										.trim()
										.split("\n")
										.map((line) => `  ${line}`),
								]
							: []),
					].join("\n")}`,
				);
				return;
			}
			case "/copy": {
				const last = [...state.transcript]
					.reverse()
					.find((entry) => entry.startsWith("assistant: "));
				if (!last) {
					this.say("notice: No answer to copy yet");
					return;
				}
				await copyToClipboard(last.slice(11));
				this.say("notice: Copied the last answer to the clipboard");
				return;
			}
			case "/export": {
				const target = resolve(
					workspace,
					rest || `hitchquill-chat-${state.sessionId.slice(0, 12)}.txt`,
				);
				await writeFile(
					target,
					`${state.transcript.map(flatEntry).join("\n\n")}\n`,
					{ mode: 0o600 },
				);
				this.say(`notice: Saved the transcript to ${displayPath(target)}`);
				return;
			}
			case "/stop":
				await this.interrupt();
				return;
			case "/changes":
				await this.reviewChanges(rest || undefined);
				return;
			case "/undo":
				await this.undoLastEdit();
				return;
			case "/worktree":
				await this.worktreeCommand(rest);
				return;
			case "/bg":
			case "/agents":
			case "/tasks":
				await this.background();
				return;
			case "/image":
				await this.attachImage(rest ? unquotePath(rest) : undefined);
				return;
			case "/open":
				await this.openMade(rest || undefined);
				return;
			case "/cloud":
				if (rest)
					await this.cloudProposal({
						type: "cloud_task_proposal",
						sessionId: state.sessionId,
						runId: "",
						requestId: "",
						objective: rest,
					});
				else await this.cliShown(["cloud", "list", "--chat", state.sessionId]);
				return;
			case "/schedule":
				await this.cliShown(["schedule", "list"], this.options.workspace);
				return;
			case "/usage":
				await this.cliShown(["usage", ...args]);
				return;
			case "/rename":
				if (!rest) {
					this.say("notice: /rename TITLE names this chat");
					return;
				}
				await client.renameSession({
					sessionId: state.sessionId,
					title: rest.slice(0, 200),
				});
				this.say(`notice: Renamed this chat "${rest.slice(0, 200)}"`);
				return;
			case "/search":
				await this.searchChats(rest);
				return;
			case "/notify":
				if (rest === "on" || rest === "off") this.notify = rest === "on";
				this.say(
					`notice: Desktop notifications when a long run ends: ${this.notify ? "on" : "off"}`,
				);
				return;
			case "/session":
				if (args[0]) await this.load(args[0]);
				else this.say(`notice: chat ${state.sessionId}`);
				return;
		}
		const length = state.transcript.length;
		const rewinding =
			command === "/rewind" && args.some((arg) => /^\d+$/.test(arg));
		if (await chatSlash(command, args, state, client, workspace)) {
			if (rewinding) this.committed = Number.MAX_SAFE_INTEGER;
			// Lines chatSlash added read as notices.
			for (
				let index = rewinding ? 0 : length;
				index < state.transcript.length;
				index++
			) {
				const line = state.transcript[index] as string;
				if (
					!/^(you|assistant|tool|diff|error|notice): /.test(line) &&
					!line.startsWith("  ")
				)
					state.transcript[index] = `notice: ${line}`;
			}
			return;
		}
		if (command === "/permission") {
			const mode = args[0] as
				| "always-ask"
				| "sandbox"
				| "always-run"
				| undefined;
			if (mode) {
				await client.setCommandPolicy(mode);
				state.permission = mode;
			}
			this.say(`notice: command policy: ${state.permission}`);
		} else if (command === "/queue") {
			const queue = await client.listSteeringQueue({
				sessionId: state.sessionId,
			});
			state.queueDepth = queue.length;
			this.say(
				...(queue.length
					? queue.map((item) => `  ${item.position + 1}. ${item.prompt}`)
					: ["notice: Nothing queued"]),
			);
		} else if (command === "/checkpoint") {
			const checkpoints = await client.listCheckpoints();
			this.say(
				...(checkpoints.length
					? checkpoints
							.slice(-10)
							.map(
								(item) => `  ${item.id}  ${plural(item.paths.length, "file")}`,
							)
					: ["notice: No checkpoints"]),
			);
		} else if (command === "/agents") {
			const agents = await client.listSubagents({});
			this.say(
				...(Array.isArray(agents) && agents.length
					? agents.map((agent) => `  ${JSON.stringify(agent)}`)
					: ["notice: No sub-agents"]),
			);
		} else if (command === "/mcp") {
			this.say(
				`tool result: ${JSON.stringify(await client.listMcp(), null, 2)}`,
			);
		} else if (command === "/context") {
			const usage = await client.getContextUsage({
				sessionId: state.sessionId,
			});
			state.contextPercent = usage.percent;
			this.say(
				`notice: Context ${compactNumber(usage.estimatedInputTokens)} of ${compactNumber(usage.availableInputTokens)} tokens (${usage.percent.toFixed(0)}%) · compacts at ${compactNumber(usage.thresholdTokens)}${usage.willCompact ? " · will compact on the next message" : ""}`,
			);
		} else if (command === "/compact") {
			const operation = args[0] ?? "preview";
			if (operation === "preview") {
				const record = await client.previewCompaction({
					sessionId: state.sessionId,
				});
				this.say(`notice: compaction ${record.id}: ${record.content}`);
			} else if (operation === "approve" && args[1]) {
				await client.approveCompaction({
					sessionId: state.sessionId,
					compactionId: args[1],
				});
				this.say("notice: compaction applied");
			} else if (operation === "rollback") {
				await client.rollbackCompaction({
					sessionId: state.sessionId,
					compactionId: args[1],
				});
				this.say("notice: compaction rolled back");
			}
		} else {
			const close = slashSuggestions(command)
				.slice(0, 3)
				.map((item) => item.value);
			this.say(
				`notice: Unknown command ${command}${close.length ? ` · did you mean ${close.join(", ")}?` : " · /help lists them"}`,
			);
		}
	}
}

// ---------------------------------------------------------------------------

function dialogView(dialog: Dialog): DialogView {
	return {
		title: dialog.title,
		body: dialog.body,
		items: dialog.items,
		selected: dialog.selected,
		checked: dialog.checked,
		hint: dialog.hint,
		tone: dialog.tone,
		bodyOffset: dialog.bodyOffset,
		typing: dialog.typing
			? {
					prompt: dialog.typing.prompt,
					value: dialog.typing.editor.value,
					cursor: dialog.typing.editor.cursor,
				}
			: undefined,
	};
}

/** A file change's result is the change record (checkpoint, hashes, the
 * whole before and after): the diff was shown already, so say only what was
 * saved and how to undo it. Any other result is shown as it came. */
export function summarizeToolResult(
	result: string,
	workspace?: string,
): string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(result);
	} catch {
		return result;
	}
	if (!parsed || typeof parsed !== "object") return result;
	const record = parsed as { checkpointId?: unknown; files?: unknown };
	if (!Array.isArray(record.files) || record.files.length === 0) return result;
	const paths = record.files
		.map((file) =>
			file && typeof file === "object" && typeof file.path === "string"
				? workspace && file.path.startsWith(`${workspace}/`)
					? file.path.slice(workspace.length + 1)
					: file.path
				: undefined,
		)
		.filter((path): path is string => Boolean(path));
	if (paths.length === 0) return result;
	const named =
		paths.length <= 3
			? paths.join(", ")
			: `${paths.slice(0, 3).join(", ")} and ${paths.length - 3} more`;
	const checkpoint =
		typeof record.checkpointId === "string"
			? ` · checkpoint ${record.checkpointId.slice(0, 8)}, /undo reverts it`
			: "";
	return `Saved ${named}${checkpoint}`;
}

/** What /init asks for: the project's AGENTS.md, which every chat reads. */
export const INIT_PROMPT =
	"Look through this repository and write AGENTS.md at its root: the instructions every HitchQuill chat here reads first. Cover how to build, test and lint (the exact commands), how the code is laid out, the conventions the code already follows, and anything easy to get wrong. Keep it short and specific to this repository; no generic advice. If AGENTS.md (or CLAUDE.md) already exists, improve it instead of starting over, and keep what is still right.";

export function approvalTitle(effect: string): string {
	switch (effect) {
		case "execute":
			return "Run this command?";
		case "write":
			return "Make this edit?";
		case "network":
			return "Use the network?";
		case "git":
			return "Run this git action?";
		case "secret":
			return "Use a secret?";
		case "mcp":
			return "Use this connector tool?";
		default:
			return "Allow this action?";
	}
}

function paintOk(paint: Palette, text: string): string {
	return paint.green(text);
}

/** A transcript entry as plain text, for flat mode and /export. */
export function flatEntry(entry: string): string {
	if (entry.startsWith("notice: ")) return entry.slice(8);
	if (entry.startsWith("todo:\n"))
		return `to-do:\n${entry
			.slice(6)
			.split("\n")
			.map((line) => {
				const [status, ...text] = line.split("\t");
				return `  [${status === "completed" ? "x" : status === "in_progress" ? ">" : " "}] ${text.join("\t")}`;
			})
			.join("\n")}`;
	if (entry === "interrupted") return "interrupted";
	return entry;
}

function padEnd(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - displayWidth(text)));
}

function ago(iso: string): string {
	const minutes = Math.round((Date.now() - Date.parse(iso)) / 60_000);
	if (!Number.isFinite(minutes)) return "";
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes}m ago`;
	if (minutes < 48 * 60) return `${Math.round(minutes / 60)}h ago`;
	return `${Math.round(minutes / 1440)}d ago`;
}

function git(cwd: string, args: string[]): Promise<string> {
	return new Promise((resolveRun) => {
		execFile(
			"git",
			args,
			{ cwd, maxBuffer: 8 * 1024 * 1024, timeout: 10_000 },
			(error, stdout, stderr) =>
				resolveRun(error ? stderr || error.message : stdout),
		);
	});
}

/** pbcopy, wl-copy or xclip when there is one; else OSC 52, which most
 * terminals (and SSH sessions) pass to the local clipboard. */
async function copyToClipboard(text: string): Promise<void> {
	const tools: Array<[string, string[]]> =
		process.platform === "darwin"
			? [["pbcopy", []]]
			: process.platform === "win32"
				? [["clip", []]]
				: [
						["wl-copy", []],
						["xclip", ["-selection", "clipboard"]],
					];
	for (const [command, args] of tools) {
		const copied = await new Promise<boolean>((resolveCopy) => {
			const child = spawn(command, args, {
				stdio: ["pipe", "ignore", "ignore"],
			});
			child.on("error", () => resolveCopy(false));
			child.on("close", (code) => resolveCopy(code === 0));
			child.stdin.end(text);
		});
		if (copied) return;
	}
	process.stdout.write(
		`\u001b]52;c;${Buffer.from(text).toString("base64")}\u0007`,
	);
}

export async function mentionedFiles(
	prompt: string,
	workspace: string,
): Promise<Array<{ path: string; content: string; reason: string }>> {
	const paths = [...prompt.matchAll(/(?:^|\s)@([^\s]+)/g)].map(
		(match) => match[1] as string,
	);
	const result = [];
	for (const path of paths.slice(0, 20)) {
		try {
			const content = await readFile(resolve(workspace, path), "utf8");
			if (Buffer.byteLength(content) <= 1_000_000) {
				result.push({ path, content, reason: "tui-mention" });
			}
		} catch {
			// A folder, or a path removed during the session.
		}
	}
	return result;
}

async function readHistory(path: string): Promise<string[]> {
	try {
		return (await readFile(path, "utf8"))
			.split("\n")
			.filter(Boolean)
			.map((line) => line.replaceAll("\\n", "\n"))
			.slice(-2_000);
	} catch {
		return [];
	}
}

async function persistHistory(path: string, prompt: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	await appendFile(path, `${prompt.replaceAll("\n", "\\n")}\n`, {
		mode: 0o600,
	});
}

function displayPath(path: string): string {
	const home = homedir();
	return path === home
		? "~"
		: path.startsWith(`${home}/`)
			? `~${path.slice(home.length)}`
			: path;
}

/** A canvas file's name, as `hqai canvas run NAME` takes it. */
export function canvasName(path: string): string {
	return (path.split("/").at(-1) ?? path).replace(/\.canvas\.tsx?$/i, "");
}

/** A show_mockup design as a page: what it may load is cut off, like the
 * app's sandboxed frame (no network, no app). */
export function mockupPage(html: string, title?: string): string {
	const policy =
		"default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:; script-src 'unsafe-inline'";
	const head = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title ?? "Mockup")}</title>`;
	if (/<html[\s>]/i.test(html))
		return /<head[\s>]/i.test(html)
			? html.replace(/<head([^>]*)>/i, `<head$1>${head}`)
			: html.replace(/<html([^>]*)>/i, `<html$1><head>${head}</head>`);
	return `<!doctype html><html><head>${head}</head><body>${html}</body></html>`;
}

function escapeHtml(text: string): string {
	return text.replace(/[&<>"]/g, (char) =>
		char === "&"
			? "&amp;"
			: char === "<"
				? "&lt;"
				: char === ">"
					? "&gt;"
					: "&quot;",
	);
}

/** What a scheduled-task change would do, in words, for its approval. */
export function describeScheduledChange(event: {
	action: string;
	task: string;
	name?: string;
	prompt?: string;
	when?: string;
	schedule?: Record<string, unknown>;
	permissions?: string;
	modelId?: string;
	effort?: string;
	folder?: string;
}): string {
	const changes = [
		...(event.name ? [`name to "${event.name}"`] : []),
		...(event.prompt ? ["its prompt"] : []),
		...(event.schedule ? ["when it runs"] : []),
		...(event.permissions ? [`permissions to ${event.permissions}`] : []),
		...(event.modelId !== undefined
			? [`model to ${event.modelId || "Auto"}`]
			: []),
		...(event.effort ? [`effort to ${event.effort}`] : []),
		...(event.folder ? [`folder to ${event.folder}`] : []),
	];
	switch (event.action) {
		case "update":
			return `Change the scheduled task "${event.task}": ${changes.join(", ") || "nothing"}.`;
		case "delete":
			return `Delete the scheduled task "${event.task}".`;
		case "run":
			return `Run the scheduled task "${event.task}" now.`;
		default:
			return `${event.action.replace(/_/g, " ")} the scheduled task "${event.task}".`;
	}
}

/** A pasted line that is one image file's path (as a dragged file pastes). */
export function looksLikeImagePath(text: string): boolean {
	const line = text.trim();
	if (!line || line.includes("\n")) return false;
	return (
		isImagePath(unquotePath(line)) && /^(['"]?)(\/|~|\.|[A-Za-z]:\\)/.test(line)
	);
}

/** A dropped path without its quotes or shell escapes. */
export function unquotePath(text: string): string {
	let path = text.trim();
	if (/^(['"]).*\1$/.test(path)) path = path.slice(1, -1);
	path = path.replace(/\\(.)/g, "$1");
	if (path.startsWith("~/")) path = resolve(homedir(), path.slice(2));
	return path;
}

/** Re-exported for tests: what a transcript of turns says when listed. */
export { describeTurns };
