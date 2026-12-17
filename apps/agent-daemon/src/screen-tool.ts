import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { prepareAppInputHelper } from "./app-input-helper.js";

/**
 * Looking at other apps on this Mac (macOS only). Window ids and titles come
 * from the window server through osascript's JavaScript bridge, and pictures
 * from the system `screencapture`, so nothing is compiled or installed.
 *
 * Nothing here decides whether a capture is allowed to happen: the daemon
 * asks the person first, naming the app and window, every time. This module
 * only refuses what must never be captured: password managers, the system
 * sign-in and security prompts, and windows whose title says they are a
 * sign-in.
 */

const run = promisify(execFile);

export type ScreenWindow = {
	id: number;
	app: string;
	title: string;
	pid: number;
	bounds: { x: number; y: number; width: number; height: number };
};

export type ScreenExec = (
	file: string,
	args: string[],
) => Promise<{ stdout: string }>;

const defaultExec: ScreenExec = (file, args) =>
	run(file, args, { maxBuffer: 20 * 1024 * 1024, timeout: 20_000 });

/** The part of a child process a recording needs, so tests can stand in. */
export type RecorderProcess = {
	kill(signal?: NodeJS.Signals): boolean;
	once(event: "exit", listener: () => void): unknown;
	once(event: "error", listener: (error: Error) => void): unknown;
};

export type RecorderSpawn = (file: string, args: string[]) => RecorderProcess;

const defaultSpawn: RecorderSpawn = (file, args) =>
	spawn(file, args, { stdio: "ignore" });

/** The longest a recording runs. */
export const MAX_RECORDING_SECONDS = 120;

/** One window being recorded to a file. */
export class WindowRecording {
	readonly startedAt = Date.now();
	private readonly exited: Promise<void>;
	private ended = false;

	constructor(
		private readonly child: RecorderProcess,
		readonly file: string,
		private readonly dir: string,
		readonly window: ScreenWindow,
	) {
		this.exited = new Promise<void>((resolve) => {
			child.once("exit", () => {
				this.ended = true;
				resolve();
			});
			child.once("error", () => {
				this.ended = true;
				resolve();
			});
		});
	}

	get running(): boolean {
		return !this.ended;
	}

	/** Ends the recording and returns the finished video, or undefined when
	 * nothing was written. SIGINT is how screencapture finishes its file. */
	async stop(): Promise<{ bytes: Buffer; seconds: number } | undefined> {
		if (!this.ended) {
			this.child.kill("SIGINT");
			await Promise.race([
				this.exited,
				new Promise<void>((resolve) => setTimeout(resolve, 8000)),
			]);
			if (!this.ended) this.child.kill("SIGKILL");
		}
		try {
			const info = await stat(this.file).catch(() => undefined);
			if (!info?.size) return undefined;
			return {
				bytes: await readFile(this.file),
				seconds: Math.round((Date.now() - this.startedAt) / 1000),
			};
		} finally {
			await rm(this.dir, { recursive: true, force: true }).catch(
				() => undefined,
			);
		}
	}

	/** Throws the recording away. */
	async discard(): Promise<void> {
		if (!this.ended) this.child.kill("SIGKILL");
		await rm(this.dir, { recursive: true, force: true }).catch(() => undefined);
	}
}

/** Apps whose windows are never captured, whatever the person approves. */
const PROTECTED_APPS =
	/^(1password|bitwarden|dashlane|lastpass|keeper|enpass|nordpass|keychain access|passwords|securityagent|loginwindow|coreauthui|userauthenticationagent|authentication dialog|touch id|system password)/i;
/** Window titles that mean a sign-in or secret prompt. */
const PROTECTED_TITLE =
	/(password|passcode|passphrase|sign[ -]?in|log[ -]?in|one[- ]time|verification code|2fa|two[- ]factor|authenticat|recovery key|private key|secret)/i;

/** Why a window must not be captured, or undefined when it may be offered. */
export function protectedReason(
	window: Pick<ScreenWindow, "app" | "title">,
): string | undefined {
	if (PROTECTED_APPS.test(window.app.trim()))
		return `${window.app} holds passwords or system prompts`;
	if (PROTECTED_TITLE.test(window.title))
		return "its title says it is a sign-in or secret prompt";
	return undefined;
}

const LIST_SCRIPT = `
ObjC.import('CoreGraphics');
const raw = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(
  $.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, $.kCGNullWindowID)));
JSON.stringify(raw.filter(w => w.kCGWindowLayer === 0 && w.kCGWindowBounds &&
  w.kCGWindowBounds.Width >= 80 && w.kCGWindowBounds.Height >= 60).map(w => ({
  id: w.kCGWindowNumber, app: w.kCGWindowOwnerName || '', title: w.kCGWindowName || '',
  pid: w.kCGWindowOwnerPID,
  bounds: { x: w.kCGWindowBounds.X, y: w.kCGWindowBounds.Y, width: w.kCGWindowBounds.Width, height: w.kCGWindowBounds.Height } })))
`;

/** Windows on other desktops and full-screen spaces: the window server lists
 * them only when asked for every window, and then also lists helper windows
 * nobody sees, so only titled ones are kept. */
const OFFSCREEN_SCRIPT = `
ObjC.import('CoreGraphics');
const raw = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(
  $.kCGWindowListOptionAll | $.kCGWindowListExcludeDesktopElements, $.kCGNullWindowID)));
JSON.stringify(raw.filter(w => w.kCGWindowLayer === 0 && !w.kCGWindowIsOnscreen && w.kCGWindowName && w.kCGWindowBounds &&
  w.kCGWindowBounds.Width >= 200 && w.kCGWindowBounds.Height >= 150).map(w => ({
  id: w.kCGWindowNumber, app: w.kCGWindowOwnerName || '', title: w.kCGWindowName || '',
  pid: w.kCGWindowOwnerPID,
  bounds: { x: w.kCGWindowBounds.X, y: w.kCGWindowBounds.Y, width: w.kCGWindowBounds.Width, height: w.kCGWindowBounds.Height } })))
`;

export class ScreenToolError extends Error {}

export function parseWindows(stdout: string): ScreenWindow[] {
	const list = JSON.parse(stdout.trim() || "[]") as ScreenWindow[];
	return list.filter(
		(item) =>
			Number.isInteger(item.id) && typeof item.app === "string" && item.app,
	);
}

export class ScreenTool {
	constructor(
		private readonly exec: ScreenExec = defaultExec,
		private readonly platform: string = process.platform,
		private readonly spawnRecorder: RecorderSpawn = defaultSpawn,
	) {}

	private requireMac(): void {
		if (this.platform !== "darwin")
			throw new ScreenToolError("Looking at other apps only works on a Mac.");
	}

	async windows(): Promise<ScreenWindow[]> {
		this.requireMac();
		const { stdout } = await this.exec("osascript", [
			"-l",
			"JavaScript",
			"-e",
			LIST_SCRIPT,
		]);
		return parseWindows(stdout);
	}

	/** Titled windows that are not on this desktop (another space, a
	 * full-screen app, or minimised). Listed so they can be asked for; they are
	 * brought here before anything looks at them or clicks. */
	async otherDesktopWindows(): Promise<ScreenWindow[]> {
		this.requireMac();
		const { stdout } = await this.exec("osascript", [
			"-l",
			"JavaScript",
			"-e",
			OFFSCREEN_SCRIPT,
		]);
		return parseWindows(stdout);
	}

	/**
	 * The on-screen windows, after bringing the window with this id here when it
	 * is on another desktop: raising its app makes macOS switch to that space
	 * (or un-minimise it). Undefined when it is gone, or did not come.
	 */
	async bringHere(id: number): Promise<ScreenWindow[] | undefined> {
		const away = (await this.otherDesktopWindows()).find(
			(item) => item.id === id,
		);
		if (!away) return undefined;
		await this.exec("osascript", [
			"-l",
			"JavaScript",
			"-e",
			`const p = Application('System Events').applicationProcesses.whose({unixId:${Math.trunc(away.pid)}})()[0];
if (p) { p.frontmost = true;
 const w = p.windows().find(w => { try { return w.name() === ${JSON.stringify(away.title)}; } catch (_) { return false; } });
 if (w) { try { w.attributes.byName('AXMinimized').value = false; } catch (_) {} try { w.actions.byName('AXRaise').perform(); } catch (_) {} } }`,
		]).catch(() => undefined);
		for (let attempt = 0; attempt < 6; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 250));
			const now = await this.windows();
			if (now.some((item) => item.id === id)) return now;
		}
		return undefined;
	}

	/**
	 * macOS hides other apps' window titles until Screen Recording is allowed,
	 * and then captures only the desktop picture. There is no public way to ask
	 * from here, so judge by the titles: with other apps open, at least one
	 * having a title means access is on.
	 */
	static recordingLooksAllowed(windows: ScreenWindow[]): boolean | undefined {
		const others = windows.filter(
			(item) =>
				item.pid !== process.pid && !/^(Window Server|Dock)$/.test(item.app),
		);
		if (others.length < 2) return undefined;
		return others.some((item) => item.title.trim());
	}

	static permissionMessage(): string {
		return "HitchQuill is not allowed to record the screen yet. Open System Settings > Privacy & Security > Screen & System Audio Recording, turn on HitchQuill (or the app that runs it), then quit and reopen HitchQuill and ask again.";
	}

	/** The window with this id as it is right now, so what the person is asked
	 * about and what is checked is the real app and title, not the model's claim. */
	async find(id: number): Promise<ScreenWindow> {
		const found = (await this.windows()).find((item) => item.id === id);
		if (!found)
			throw new ScreenToolError(
				"That window is not on screen any more. List the windows again.",
			);
		return found;
	}

	/** Starts recording one window as video, no audio. With `helper` (the
	 * ScreenCaptureKit recorder, which keeps the window's full pixel size and a
	 * bitrate that suits text) it is used; if that does not start within a few
	 * seconds, or the Mac cannot run it, the system screencapture records
	 * instead. The caller stops it (SIGINT) and enforces the length cap. */
	async startRecording(
		windowId: number,
		helper?: string,
	): Promise<WindowRecording> {
		this.requireMac();
		const window = await this.find(windowId);
		const dir = await mkdtemp(join(tmpdir(), "hitchquill-recording-"));
		const file = join(dir, "recording.mov");
		if (helper) {
			const child = this.spawnRecorder(helper, [String(windowId), file]);
			let ended = false;
			child.once("exit", () => {
				ended = true;
			});
			child.once("error", () => {
				ended = true;
			});
			// The file appears when the first frame is written: the helper is
			// recording. Quitting first means it could not start (no permission,
			// an old macOS, the window gone).
			const until = Date.now() + ScreenTool.HELPER_START_MS;
			while (!ended && Date.now() < until) {
				if ((await stat(file).catch(() => undefined))?.size) break;
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
			if (!ended && (await stat(file).catch(() => undefined))?.size)
				return new WindowRecording(child, file, dir, window);
			try {
				child.kill("SIGKILL");
			} catch {}
			await rm(file, { force: true }).catch(() => undefined);
		}
		const child = this.spawnRecorder("screencapture", [
			// No -V: with it screencapture runs the whole time and loses the file
			// when stopped early. Without it SIGINT finishes the file, and the
			// daemon enforces the length cap itself.
			"-x",
			"-v",
			"-l",
			String(windowId),
			file,
		]);
		return new WindowRecording(child, file, dir, window);
	}

	/** How long the full-resolution recorder gets to write its first frame. */
	static HELPER_START_MS = 6000;

	/** Captures one window (or the whole main display) as a PNG no larger
	 * than 1500 px on its long edge. */
	async capture(target: { windowId: number } | { display: true }): Promise<{
		mimeType: "image/png";
		dataBase64: string;
		width: number;
		height: number;
	}> {
		this.requireMac();
		const dir = await mkdtemp(join(tmpdir(), "hitchquill-screen-"));
		const file = join(dir, "capture.png");
		try {
			const args =
				"windowId" in target
					? ["-x", "-o", "-t", "png", "-l", String(target.windowId), file]
					: ["-x", "-t", "png", file];
			await this.exec("screencapture", args).catch(() => {
				throw new ScreenToolError(
					`The capture failed. ${ScreenTool.permissionMessage()}`,
				);
			});
			await this.exec("sips", ["-Z", "1500", file]).catch(() => undefined);
			const bytes = await readFile(file).catch(() => undefined);
			if (!bytes?.length)
				throw new ScreenToolError(
					`The capture was empty. ${ScreenTool.permissionMessage()}`,
				);
			// PNG header: width and height are big-endian at bytes 16 and 20.
			const width = bytes.length > 24 ? bytes.readUInt32BE(16) : 0;
			const height = bytes.length > 24 ? bytes.readUInt32BE(20) : 0;
			return {
				mimeType: "image/png",
				dataBase64: bytes.toString("base64"),
				width,
				height,
			};
		} finally {
			await rm(dir, { recursive: true, force: true }).catch(() => undefined);
		}
	}
}

/** Apps HitchQuill never clicks or types in, even when asked. A shell would run
 * commands without the command rules, settings and scripting tools change the
 * Mac's security, and HitchQuill itself would be driving its own approval buttons. */
const NEVER_CONTROLLED =
	/^(terminal|iterm2?|warp|ghostty|kitty|alacritty|hyper|wezterm|tabby|system settings|system preferences|script editor|automator|shortcuts|hitchquill|claude|code|visual studio code|cursor|xcode|activity monitor|disk utility|screen sharing|remote desktop)/i;

/** Why HitchQuill will not click or type in this window, or undefined. */
export function inputRefusal(
	window: Pick<ScreenWindow, "app" | "title">,
): string | undefined {
	const protectedWhy = protectedReason(window);
	if (protectedWhy) return protectedWhy;
	if (/^hitchquill\b/i.test(window.app.trim()))
		return `${window.app} is HitchQuill's own window: HitchQuill never clicks or types in its own interface, because it could press its own approval buttons. To see what a view shows, use the app_view tool (list, open, read): the Usage & Spend view, the Library and the Review panels are all readable that way. For facts rather than display (usage numbers, status, cloud tasks, what the Library lists, settings) use usage_summary, app_status, cloud_tasks, app_library or app_settings`;
	if (NEVER_CONTROLLED.test(window.app.trim()))
		return `${window.app} can run commands or change settings, so HitchQuill never controls it`;
	return undefined;
}

/** Keys that may be pressed. Anything that quits, closes, deletes or hides is left out. */
export const APP_KEYS: Record<string, number> = {
	enter: 36,
	return: 36,
	tab: 48,
	escape: 53,
	esc: 53,
	space: 49,
	backspace: 51,
	arrowleft: 123,
	arrowright: 124,
	arrowdown: 125,
	arrowup: 126,
	pageup: 116,
	pagedown: 121,
	home: 115,
	end: 119,
};
/** Letters allowed with Command (select all, copy, cut, paste, undo, find, and so on). */
const COMMAND_LETTERS: Record<string, number> = {
	a: 0,
	c: 8,
	v: 9,
	x: 7,
	z: 6,
	f: 3,
	l: 37,
	t: 17,
	n: 45,
	r: 15,
	s: 1,
};

export function parseAppKey(
	name: string,
): { code: number; command: boolean } | undefined {
	const parts = name
		.trim()
		.toLowerCase()
		.split("+")
		.map((p) => p.trim());
	const base = parts.pop() ?? "";
	const mods = parts;
	if (mods.length === 0) {
		const code = APP_KEYS[base];
		return code === undefined ? undefined : { code, command: false };
	}
	if (mods.length === 1 && (mods[0] === "cmd" || mods[0] === "command")) {
		const code = COMMAND_LETTERS[base];
		return code === undefined ? undefined : { code, command: true };
	}
	return undefined;
}

/** What macOS says when Accessibility is off for the process running osascript.
 * -1719 ("Invalid index") is left out: it is also what System Events says when a
 * window or tab is not where it was, and called that a missing permission while
 * the permission was fine. */
const ACCESSIBILITY_DENIED =
	/not allowed assistive|not allowed to send keystrokes|\b1002\b|-25211|not trusted/i;

export class AppInputError extends Error {}

/** A pointer drawn over the screen that glides to where HitchQuill clicks or
 * scrolls and pulses a ring there, so the person can follow what it does in
 * the app. It ignores the mouse, shows on every space, is never part of a
 * window capture, and fades out on its own. Arguments: from-x from-y to-x
 * to-y (screen points, top-left origin), kind, glide-ms, hold-ms. It stays
 * up while HitchQuill keeps working, so the person sees it between actions, and
 * the next one takes over from where it stopped. */
const POINTER_SCRIPT = `
ObjC.import('Cocoa'); ObjC.import('QuartzCore');
function run(argv) {
 const [fx, fy, tx, ty] = argv.slice(0, 4).map(Number);
 const kind = argv[4] || 'click';
 const glide = Number(argv[5] || 450);
 const holdMs = Number(argv[6] || 5000);
 const app = $.NSApplication.sharedApplication;
 app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
 const screenH = $.NSScreen.screens.objectAtIndex(0).frame.size.height;
 const size = 72, half = size / 2;
 const place = (x, y) => $.NSMakePoint(x - half, screenH - y - half);
 const start = place(fx, fy);
 const win = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer($.NSMakeRect(start.x, start.y, size, size), $.NSWindowStyleMaskBorderless, $.NSBackingStoreBuffered, false);
 win.opaque = false;
 win.backgroundColor = $.NSColor.clearColor;
 win.ignoresMouseEvents = true;
 win.hasShadow = false;
 win.level = $.NSScreenSaverWindowLevel;
 win.collectionBehavior = $.NSWindowCollectionBehaviorCanJoinAllSpaces | $.NSWindowCollectionBehaviorStationary | $.NSWindowCollectionBehaviorIgnoresCycle | $.NSWindowCollectionBehaviorFullScreenAuxiliary;
 const view = win.contentView;
 view.wantsLayer = true;
 const accent = $.NSColor.colorWithSRGBRedGreenBlueAlpha(0.42, 0.45, 1, 1);
 const ring = $.CALayer.layer;
 const r = 15;
 ring.frame = $.NSMakeRect(half - r, half - r, r * 2, r * 2);
 ring.cornerRadius = r;
 ring.borderWidth = 2.5;
 ring.borderColor = accent.CGColor;
 ring.backgroundColor = $.NSColor.colorWithSRGBRedGreenBlueAlpha(0.42, 0.45, 1, 0.18).CGColor;
 ring.opacity = 0;
 view.layer.addSublayer(ring);
 // The system arrow, its tip on the point, tinted with a soft accent glow.
 const cursor = $.NSCursor.arrowCursor;
 const img = cursor.image;
 const hot = cursor.hotSpot;
 const iv = $.NSImageView.imageViewWithImage(img);
 const w = img.size.width, h = img.size.height;
 iv.frame = $.NSMakeRect(half - hot.x, half - (h - hot.y), w, h);
 iv.wantsLayer = true;
 iv.layer.shadowColor = accent.CGColor;
 iv.layer.shadowOpacity = 0.9;
 iv.layer.shadowRadius = 4;
 iv.layer.shadowOffset = $.NSMakeSize(0, 0);
 view.addSubview(iv);
 win.orderFrontRegardless;
 const tick = () => $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.016));
 const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
 const t0 = Date.now();
 for (;;) {
  if (glide <= 0) break;
  const t = Math.min(1, (Date.now() - t0) / Math.max(1, glide));
  const k = ease(t);
  win.setFrameOrigin(place(fx + (tx - fx) * k, fy + (ty - fy) * k));
  if (t >= 1) break;
  tick();
 }
 // Arrived: a ring pulses where it clicks (fainter for a scroll).
 const p0 = Date.now();
 while (Date.now() - p0 < 260) {
  const t = (Date.now() - p0) / 260;
  ring.opacity = kind === 'click' ? 1 - t * 0.4 : kind === 'type' ? 0.3 : 0.5;
  const s = kind === 'click' ? 0.6 + t * 0.6 : 1;
  ring.transform = $.CATransform3DMakeScale(s, s, 1);
  tick();
 }
 const hold = Date.now();
 while (Date.now() - hold < holdMs) tick();
 const f0 = Date.now();
 while (Date.now() - f0 < 300) { win.alphaValue = 1 - (Date.now() - f0) / 300; tick(); }
 win.close;
}
`;

/** How long the pointer takes to reach the spot; the click waits for it. */
const POINTER_GLIDE_MS = 450;

export type PointerKind = "click" | "scroll" | "type";

/** What drawing the pointer hands back: a way to take it down at once. */
export type PointerHandle = { stop(): void } | undefined;

export type PointerMark = (
	from: { x: number; y: number },
	to: { x: number; y: number },
	kind: PointerKind,
	glideMs: number,
) => PointerHandle;

/** How long the pointer stays up after the last thing HitchQuill did. */
const POINTER_HOLD_MS = 5000;

const defaultPointer: PointerMark = (from, to, kind, glideMs) => {
	try {
		const child = spawn(
			"osascript",
			[
				"-l",
				"JavaScript",
				"-e",
				POINTER_SCRIPT,
				...[from.x, from.y, to.x, to.y].map((n) => String(Math.round(n))),
				kind,
				String(glideMs),
				String(POINTER_HOLD_MS),
			],
			{ detached: true, stdio: "ignore" },
		);
		child.on("error", () => undefined);
		child.unref();
		return {
			stop: () => {
				try {
					child.kill("SIGTERM");
				} catch {}
			},
		};
	} catch {
		// Only a visual cue: the click itself does not depend on it.
	}
};

/** How long the first action waits for the helper to be built before using
 * the real mouse instead. */
const BACKGROUND_HELPER_WAIT_MS = 8_000;

export class AppInput {
	constructor(
		private readonly exec: ScreenExec = defaultExec,
		private readonly platform: string = process.platform,
		// Only with the real exec: tests that fake it draw nothing on screen.
		private readonly pointer: PointerMark | undefined = exec === defaultExec &&
		platform === "darwin" &&
		process.env.HITCHQUILL_HIDE_POINTER !== "1"
			? defaultPointer
			: undefined,
		// Acts in an app without the person's mouse or keyboard focus. Only
		// with the real exec, and off with HITCHQUILL_APP_INPUT_REAL_MOUSE=on.
		private readonly helper:
			| (() => Promise<string | undefined>)
			| undefined = exec === defaultExec &&
		platform === "darwin" &&
		process.env.HITCHQUILL_APP_INPUT_REAL_MOUSE !== "on"
			? () => prepareAppInputHelper()
			: undefined,
	) {}

	/** Starts building the helper that acts without the person's mouse, so it
	 * is ready by the first click. */
	warmBackground(): void {
		void this.helper?.().catch(() => undefined);
	}

	/** Runs one action in the background, or undefined when that is not
	 * possible here (no Swift compiler, not a Mac, turned off, or it failed),
	 * so the caller uses the real mouse and keyboard as before. */
	private async inBackground(
		args: string[],
	): Promise<"pressed" | "focused" | "posted" | undefined> {
		if (!this.helper) return undefined;
		const path = await Promise.race([
			this.helper().catch(() => undefined),
			new Promise<undefined>((resolve) =>
				setTimeout(resolve, BACKGROUND_HELPER_WAIT_MS, undefined).unref?.(),
			),
		]);
		if (!path) return undefined;
		try {
			const { stdout } = await this.exec(path, args);
			const outcome = stdout.trim();
			return outcome === "pressed" ||
				outcome === "focused" ||
				outcome === "posted"
				? outcome
				: undefined;
		} catch (error) {
			if (ACCESSIBILITY_DENIED.test(String((error as Error)?.message)))
				throw new AppInputError(AppInput.permissionMessage());
			return undefined;
		}
	}

	/** Presses the control at the spot, or posts the click to that app alone.
	 * Never moves the real pointer. Undefined: use the real mouse. */
	clickInBackground(pid: number, x: number, y: number) {
		return this.inBackground([
			"click",
			String(Math.trunc(pid)),
			String(x),
			String(y),
		]);
	}

	scrollInBackground(pid: number, x: number, y: number, deltaY: number) {
		const wheel = -Math.round(Math.max(-3000, Math.min(3000, deltaY)));
		return this.inBackground([
			"scroll",
			String(Math.trunc(pid)),
			String(x),
			String(y),
			String(wheel),
		]);
	}

	typeInBackground(pid: number, text: string) {
		this.showTyping();
		return this.inBackground(["type", String(Math.trunc(pid)), text]);
	}

	keyInBackground(pid: number, code: number, command: boolean) {
		this.showTyping();
		return this.inBackground([
			"key",
			String(Math.trunc(pid)),
			String(Math.trunc(code)),
			...(command ? ["command"] : []),
		]);
	}

	/** Whether actions can go to an app without its coming forward. */
	get backgroundCapable(): boolean {
		return this.helper !== undefined;
	}

	/** Where the drawn pointer last stopped, so the next one glides from there. */
	private lastPointer: { x: number; y: number } | undefined;

	/** The pointer on screen now, so the next one can replace it. */
	private shown: PointerHandle | undefined;

	/** Shows the pointer gliding to the spot and waits until it is there. */
	private async showPointer(
		x: number,
		y: number,
		kind: "click" | "scroll",
	): Promise<void> {
		if (!this.pointer) return;
		const to = { x, y };
		// The first one comes in from a little up and to the left.
		const from = this.lastPointer ?? { x: x - 140, y: y - 90 };
		this.lastPointer = to;
		this.replacePointer(this.pointer(from, to, kind, POINTER_GLIDE_MS));
		await new Promise((resolve) => setTimeout(resolve, POINTER_GLIDE_MS + 60));
	}

	/** Puts a new pointer up and takes the old one down once it has taken over
	 * from the same spot, so the person never sees two or a gap. */
	private replacePointer(next: PointerHandle): void {
		const old = this.shown;
		this.shown = next;
		if (old) setTimeout(() => old.stop(), 300).unref?.();
	}

	/** Pulses the pointer where it last was, for typing and key presses, and
	 * does not wait for it. Nothing is drawn before the first click or scroll. */
	showTyping(): void {
		if (!this.pointer || !this.lastPointer) return;
		this.replacePointer(
			this.pointer(this.lastPointer, this.lastPointer, "type", 0),
		);
	}

	/** Takes the pointer down at once: control ended, or the person pressed
	 * Stop. The next one starts fresh from the side. */
	hidePointer(): void {
		const old = this.shown;
		this.shown = undefined;
		this.lastPointer = undefined;
		old?.stop();
	}

	private osa(args: string[]): Promise<{ stdout: string }> {
		if (this.platform !== "darwin")
			throw new AppInputError("Controlling other apps only works on a Mac.");
		return this.exec("osascript", args).catch((error: Error) => {
			if (ACCESSIBILITY_DENIED.test(String(error?.message)))
				throw new AppInputError(AppInput.permissionMessage());
			throw error;
		});
	}

	static permissionMessage(): string {
		return "HitchQuill is not allowed to control other apps yet. Open System Settings > Privacy & Security > Accessibility, turn on HitchQuill (or the app that runs it), then quit and reopen HitchQuill and ask again.";
	}

	/** Throws the how-to-fix message when Accessibility is off. */
	async checkAccess(): Promise<void> {
		await this.osa([
			"-e",
			'tell application "System Events" to count (processes whose background only is false)',
		]);
	}

	async frontmostPid(): Promise<number> {
		const { stdout } = await this.osa([
			"-e",
			'tell application "System Events" to get unix id of first process whose frontmost is true',
		]);
		return Number(stdout.trim());
	}

	async activate(pid: number): Promise<void> {
		await this.osa([
			"-e",
			`tell application "System Events" to set frontmost of (first process whose unix id is ${Math.trunc(pid)}) to true`,
		]);
		await new Promise((r) => setTimeout(r, 250));
	}

	async focusWindow(window: ScreenWindow): Promise<void> {
		await this.osa([
			"-l",
			"JavaScript",
			"-e",
			`
const p = Application('System Events').applicationProcesses.whose({unixId:${Math.trunc(window.pid)}})()[0];
if (!p) throw new Error('The app closed. List windows again.');
const b = ${JSON.stringify(window.bounds)};
const matches = p.windows().filter(w => {
 const at = w.position(); const size = w.size();
 return Math.abs(at[0]-b.x)<=2 && Math.abs(at[1]-b.y)<=2 && Math.abs(size[0]-b.width)<=2 && Math.abs(size[1]-b.height)<=2;
});
if (matches.length !== 1) throw new Error('Cannot uniquely focus that window. Bring it forward and list windows again.');
matches[0].actions.byName('AXRaise').perform();
p.frontmost = true;`,
		]);
		await new Promise((r) => setTimeout(r, 250));
	}

	/** Read only the focused window's accessibility tree. Never read a secure
	 * element or its children, and bound traversal for large web pages. */
	async read(pid: number): Promise<string> {
		const { stdout } = await this.osa([
			"-l",
			"JavaScript",
			"-e",
			`const se = Application('System Events');
const p = se.applicationProcesses.whose({unixId:${Math.trunc(pid)}})()[0];
if (!p || !p.frontmost()) throw new Error('The app is no longer focused. Focus it again.');
// Read through the Accessibility API itself, not System Events: that costs
// an Apple Event per attribute and stopped long before a big window's end.
ObjC.import('ApplicationServices');
function get(e, name) {
 const ref = Ref();
 return $.AXUIElementCopyAttributeValue(e, $(name), ref) === 0 ? ref[0] : undefined;
}
function text(v) { if (!v) return ''; try { const s = ObjC.unwrap(ObjC.castRefToObject(v)); return typeof s === 'string' ? s : ''; } catch (_) { return ''; } }
function list(v) { if (!v) return []; const a = ObjC.castRefToObject(v); const out = []; for (let i = 0; i < a.count; i++) out.push(a.objectAtIndex(i)); return out; }
const app = $.AXUIElementCreateApplication(${Math.trunc(pid)});
// Electron apps (Slack, VS Code, Claude) share their page only once asked, as
// they do for screen readers.
const manual = get(app, 'AXManualAccessibility');
let manualOn = false; try { manualOn = !!manual && ObjC.unwrap(ObjC.castRefToObject(manual)) === true; } catch (_) {}
if (!manualOn && $.AXUIElementSetAttributeValue(app, $('AXManualAccessibility'), $.kCFBooleanTrue) === 0) delay(0.4);
const focused = get(app, 'AXFocusedWindow');
const root = focused ? ObjC.castRefToObject(focused) : list(get(app, 'AXWindows'))[0];
const lines = []; let count = 0; let size = 0; const started = Date.now();
const LIMIT = 24000;
function walk(e, depth) {
 if (++count > 8000 || depth > 60 || size >= LIMIT || Date.now() - started > 10000) return;
 const role = text(get(e, 'AXRole'));
 const subrole = text(get(e, 'AXSubrole'));
 if (/secure|password/i.test(role + subrole)) return;
 const label = text(get(e, 'AXTitle')) || text(get(e, 'AXDescription'));
 if (/password|passcode|one.time.code|secret|token|api.key/i.test(label)) return;
 const value = /^(AXStaticText|AXHeading|AXLink|AXTextField|AXTextArea|AXComboBox)$/.test(role) ? text(get(e, 'AXValue')) : '';
 const line = [role, label, value].filter(Boolean).join(' | ').slice(0, 500);
 if (line) { lines.push(line); size += line.length; }
 for (const child of list(get(e, 'AXChildren'))) { if (count >= 8000 || size >= LIMIT) break; walk(child, depth + 1); }
}
if (root) walk(root, 0);
lines.join('\\n').slice(0, LIMIT);`,
		]);
		return stdout.trim();
	}

	/** Inspect the selected browser window, without collecting field values.
	 * Unknown/incomplete trees fail closed instead of blessing a sign-in form. */
	async windowHasSecretFields(window: ScreenWindow): Promise<boolean> {
		const { stdout } = await this.osa([
			"-l",
			"JavaScript",
			"-e",
			`
const p = Application('System Events').applicationProcesses.whose({unixId:${Math.trunc(window.pid)}})()[0];
if (!p) throw new Error('Browser closed.');
const b = ${JSON.stringify(window.bounds)};
const matches = p.windows().filter(w => {
 const at = w.position(); const size = w.size();
 return Math.abs(at[0]-b.x)<=2 && Math.abs(at[1]-b.y)<=2 && Math.abs(size[0]-b.width)<=2 && Math.abs(size[1]-b.height)<=2;
});
if (matches.length !== 1) throw new Error('Cannot inspect the selected browser window.');
// The same window through the Accessibility API itself: System Events costs
// an Apple Event per attribute, so a big page (thousands of nodes) never
// finished. Its window list is this one, in the same order.
ObjC.import('ApplicationServices');
const index = p.windows().findIndex(w => {
 const at = w.position(); const size = w.size();
 return Math.abs(at[0]-b.x)<=2 && Math.abs(at[1]-b.y)<=2 && Math.abs(size[0]-b.width)<=2 && Math.abs(size[1]-b.height)<=2;
});
function get(e, name) {
 const ref = Ref();
 return $.AXUIElementCopyAttributeValue(e, $(name), ref) === 0 ? ref[0] : undefined;
}
function text(v) { if (!v) return ''; try { const s = ObjC.unwrap(ObjC.castRefToObject(v)); return typeof s === 'string' ? s : ''; } catch (_) { return ''; } }
function list(v) { if (!v) return []; const a = ObjC.castRefToObject(v); const out = []; for (let i = 0; i < a.count; i++) out.push(a.objectAtIndex(i)); return out; }
const axWindows = list(get($.AXUIElementCreateApplication(${Math.trunc(window.pid)}), 'AXWindows'));
const root = axWindows[index];
if (!root) throw new Error('Cannot inspect the selected browser window.');
let count = 0; let webArea = false; const started = Date.now();
function scan(e, depth) {
 if (++count > 40000 || depth > 80 || Date.now()-started > 15000) throw new Error('Browser accessibility inspection was incomplete.');
 const role = text(get(e, 'AXRole'));
 if (!role) throw new Error('Browser accessibility is unavailable.');
 if (role === 'AXWebArea') webArea = true;
 // Browser chrome is not page content; skip its tabs/menus/toolbars.
 if (/^(AXToolbar|AXTabGroup|AXMenuBar)$/.test(role)) return false;
 if (/TextField|TextArea|ComboBox/.test(role)) {
  const kind = text(get(e, 'AXSubrole'));
  const label = text(get(e, 'AXTitle'))+' '+text(get(e, 'AXDescription'));
  if (/secure|password|passcode|one.time.code|verification.code|secret|api.key/i.test(kind+' '+label)) return true;
 }
 return list(get(e, 'AXChildren')).some(child => scan(child, depth+1));
}
const secret = scan(root,0);
if (!secret && !webArea) throw new Error('Browser page accessibility is unavailable.');
String(secret);`,
		]);
		if (!/^(true|false)$/.test(stdout.trim()))
			throw new AppInputError(
				"Could not inspect this tab for password fields.",
			);
		return stdout.trim() === "true";
	}

	/** Used only to preflight an Enter key, never returned to the model. */
	async focusedValue(pid: number): Promise<string> {
		const { stdout } = await this.osa([
			"-e",
			`tell application "System Events"
 set p to first process whose unix id is ${Math.trunc(pid)}
 set e to value of attribute "AXFocusedUIElement" of p
 set fieldKind to ""
 try
  set fieldKind to value of attribute "AXSubrole" of e
 end try
 if fieldKind contains "Secure" then error "A password field is focused."
 try
  return value of attribute "AXValue" of e
 on error
  return ""
 end try
end tell`,
		]);
		return stdout.trim().slice(0, 2000);
	}

	/** True when the app's focused control is a password field. */
	async focusIsSecret(pid: number): Promise<boolean> {
		const { stdout } = await this.osa([
			"-e",
			`tell application "System Events"
 try
  set p to first process whose unix id is ${Math.trunc(pid)}
  set f to value of attribute "AXFocusedUIElement" of p
  return (value of attribute "AXSubrole" of f) & "|" & (value of attribute "AXRole" of f)
 on error
  return ""
 end try
end tell`,
		]);
		return /secure|password/i.test(stdout);
	}

	async click(x: number, y: number): Promise<void> {
		await this.showPointer(x, y, "click");
		await this.osa([
			"-l",
			"JavaScript",
			"-e",
			`ObjC.import('CoreGraphics');
const pt = {x:${Number(x)}, y:${Number(y)}};
// Where the person's pointer is, to put it back afterwards.
const home = $.CGEventGetLocation($.CGEventCreate($()));
const post = (t) => $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent($(), t, pt, $.kCGMouseButtonLeft));
post($.kCGEventMouseMoved); delay(0.08); post($.kCGEventLeftMouseDown); delay(0.05); post($.kCGEventLeftMouseUp);
delay(0.05); $.CGWarpMouseCursorPosition(home);`,
		]);
	}

	async scroll(x: number, y: number, deltaY: number): Promise<void> {
		// Positive deltaY scrolls the page down, which is a negative wheel value.
		const wheel = -Math.round(Math.max(-3000, Math.min(3000, deltaY)));
		await this.showPointer(x, y, "scroll");
		await this.osa([
			"-l",
			"JavaScript",
			"-e",
			`ObjC.import('CoreGraphics');
const home = $.CGEventGetLocation($.CGEventCreate($()));
$.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent($(), $.kCGEventMouseMoved, {x:${Number(x)}, y:${Number(y)}}, $.kCGMouseButtonLeft));
delay(0.08);
$.CGEventPost($.kCGHIDEventTap, $.CGEventCreateScrollWheelEvent2($(), $.kCGScrollEventUnitPixel, 1, ${wheel}, 0, 0));
delay(0.05); $.CGWarpMouseCursorPosition(home);`,
		]);
	}

	async type(text: string): Promise<void> {
		this.showTyping();
		await this.osa([
			"-e",
			'on run argv\ntell application "System Events" to keystroke (item 1 of argv)\nend run',
			text,
		]);
	}

	async key(code: number, command: boolean): Promise<void> {
		this.showTyping();
		await this.osa([
			"-e",
			`tell application "System Events" to key code ${Math.trunc(code)}${command ? " using {command down}" : ""}`,
		]);
	}
}

/** Where a point in a window's screenshot lands on the screen, in points.
 * `shot` is the picture's pixel size, `bounds` the window's size in points at
 * the time it was taken. */
export function screenPoint(
	bounds: { x: number; y: number; width: number; height: number },
	shot: { width: number; height: number },
	x: number,
	y: number,
): { x: number; y: number } | undefined {
	if (!shot.width || !shot.height) return undefined;
	if (!(x >= 0 && y >= 0 && x < shot.width && y < shot.height))
		return undefined;
	return {
		x: Math.round(bounds.x + (x * bounds.width) / shot.width),
		y: Math.round(bounds.y + (y * bounds.height) / shot.height),
	};
}

/** The window on top at a screen point; `windows` is ordered front to back. */
export function windowAt(
	windows: ScreenWindow[],
	point: { x: number; y: number },
): ScreenWindow | undefined {
	return windows.find(
		(item) =>
			point.x >= item.bounds.x &&
			point.x < item.bounds.x + item.bounds.width &&
			point.y >= item.bounds.y &&
			point.y < item.bounds.y + item.bounds.height,
	);
}

export function sameBounds(
	a: ScreenWindow["bounds"],
	b: ScreenWindow["bounds"],
): boolean {
	return (
		Math.abs(a.x - b.x) <= 2 &&
		Math.abs(a.y - b.y) <= 2 &&
		Math.abs(a.width - b.width) <= 2 &&
		Math.abs(a.height - b.height) <= 2
	);
}
