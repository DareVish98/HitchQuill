import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { type InTabCommand, type InTabResult, inTabScript } from "./in-tab.js";
import {
	protectedReason,
	type ScreenExec,
	type ScreenWindow,
	sameBounds,
} from "./screen-tool.js";

/** Apple Events operate the running browser, never its cookie store or profile.
 * Page input still goes through AppInput and its screenshot/approval checks. */
export const EXISTING_BROWSERS = {
	chrome: "com.google.Chrome",
	edge: "com.microsoft.edgemac",
	brave: "com.brave.Browser",
	chromium: "org.chromium.Chromium",
} as const;
export type ExistingBrowserName = keyof typeof EXISTING_BROWSERS;
export type ExistingTab = {
	browser: ExistingBrowserName;
	id: string;
	windowId: number;
	index: number;
	title: string;
	url: string;
	active: boolean;
	mode: "normal";
	pid: number;
	bounds: ScreenWindow["bounds"];
};

/** Chrome has "Allow JavaScript from Apple Events" turned off, so the page
 * cannot be driven from inside the tab. */
export class InTabOff extends Error {
	constructor(browser: ExistingBrowserName) {
		const name = BROWSER_NAMES[browser];
		super(
			`${name} has "Allow JavaScript from Apple Events" turned off, so HitchQuill cannot work inside the tab in the background: it has to bring the window to the front and use your real mouse and keyboard. In ${name}, turn on View > Developer > Allow JavaScript from Apple Events once and HitchQuill will stay out of your way.`,
		);
	}
}

const BROWSER_NAMES: Record<ExistingBrowserName, string> = {
	chrome: "Google Chrome",
	edge: "Microsoft Edge",
	brave: "Brave Browser",
	chromium: "Chromium",
};

const run = promisify(execFile);
export class ExistingBrowser {
	constructor(
		private readonly exec: ScreenExec = (file, args) =>
			run(file, args, { timeout: 20_000, maxBuffer: 4 * 1024 * 1024 }),
		private readonly platform = process.platform,
	) {}

	get supported(): boolean {
		return this.platform === "darwin";
	}

	private async script(source: string, args: string[] = []): Promise<string> {
		if (this.platform !== "darwin")
			throw new Error(
				"Existing browser tabs currently work on macOS. Use browser open for a separate browser.",
			);
		try {
			return (
				await this.exec("osascript", [
					"-l",
					"JavaScript",
					"-e",
					source,
					...args,
				])
			).stdout;
		} catch (error) {
			if (
				/JavaScript through AppleScript is turned off|Allow JavaScript from Apple Events/i.test(
					String(error),
				)
			)
				throw new InTabOffSignal();
			if (/1743|not authorized|not permitted to send/i.test(String(error)))
				throw new Error(
					"Allow HitchQuill (or the app running it) to control your browser in System Settings > Privacy & Security > Automation, then try again.",
				);
			const reason = String(error).match(
				/Tab changed|Tab closed|Browser window closed|Private or unknown browser window mode/,
			);
			throw new Error(
				reason
					? `${reason[0]}; list tabs again.`
					: "Browser automation failed or timed out. Check Automation permission and try again.",
			);
		}
	}

	async tabs(browser?: ExistingBrowserName): Promise<ExistingTab[]> {
		const names = browser
			? [browser]
			: (Object.keys(EXISTING_BROWSERS) as ExistingBrowserName[]);
		const result: ExistingTab[] = [];
		for (const name of names) {
			if (!Object.hasOwn(EXISTING_BROWSERS, name))
				throw new Error(
					"Unsupported browser. Safari tab access is unavailable because its scripting interface cannot reliably identify private windows.",
				);
			const raw = await this.script(`
ObjC.import('AppKit');
const bundle = ${JSON.stringify(EXISTING_BROWSERS[name])};
const running = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(bundle);
const out = [];
if (running.count > 0) {
 const pid = Number(running.objectAtIndex(0).processIdentifier);
 const app = Application(bundle);
 for (const w of app.windows()) {
  // Fail closed before reading ANY tab metadata, including titles.
  let mode; try { mode = w.mode(); } catch (_) { continue; }
  if (mode !== 'normal') continue;
  const b = w.bounds(); const wid = Number(w.id());
  const active = w.activeTabIndex();
  // Three bulk Apple Events per window, rather than several per tab.
  const ids = w.tabs.id(); const titles = w.tabs.title(); const urls = w.tabs.url();
  for (let i = 0; i < ids.length; i++) {
   out.push({browser:${JSON.stringify(name)}, id:String(wid) + ':' + String(ids[i]),
    windowId:wid, index:i+1, title:titles[i] || '', url:urls[i] || '', active:active === i+1,
    mode, pid, bounds:{x:b.x,y:b.y,width:b.width,height:b.height}});
  }
 }
}
JSON.stringify(out);`);
			result.push(...(JSON.parse(raw || "[]") as ExistingTab[]));
		}
		return result;
	}

	/** Only inspect this window and stable tab id. An inactive tab needs one
	 * bulk id lookup; an active tab never enumerates its siblings. */
	async tab(ref: ExistingTab): Promise<ExistingTab | undefined> {
		const raw = await this.script(
			`function run(argv) {
 const app = Application(${JSON.stringify(EXISTING_BROWSERS[ref.browser])});
 if (!app.running()) return 'null';
 const w = app.windows.byId(Number(argv[0]));
 if (!w.exists()) return 'null';
 if (w.mode() !== 'normal') throw new Error('Private or unknown browser window mode is not accessible.');
 const active = w.activeTab();
 const isActive = String(active.id()) === argv[1];
 const t = isActive ? active : w.tabs.byId(argv[1]);
 if (!t.exists()) return 'null';
 const index = isActive ? w.activeTabIndex() : w.tabs.id().map(String).indexOf(argv[1])+1;
 if (index < 1) return 'null';
 const b = w.bounds();
 return JSON.stringify({browser:${JSON.stringify(ref.browser)}, id:argv[0]+':'+argv[1],
  windowId:Number(argv[0]), index, title:t.title(), url:t.url() || '', active:isActive,
  mode:'normal', pid:${ref.pid}, bounds:{x:b.x,y:b.y,width:b.width,height:b.height}});
}`,
			[String(ref.windowId), ref.id.split(":")[1] ?? ""],
		);
		return JSON.parse(raw || "null") ?? undefined;
	}

	/** Do something on the page from inside the tab: works while the window is
	 * covered, and never moves the person's mouse or keyboard. The tab must be
	 * the active one in its window (it is what the screenshot shows). Throws
	 * InTabOff when the browser does not allow it. */
	async inPage(tab: ExistingTab, command: InTabCommand): Promise<InTabResult> {
		let raw: string;
		try {
			raw = await this.script(
				`function run(argv) {
 const app = Application(${JSON.stringify(EXISTING_BROWSERS[tab.browser])});
 const w = app.windows.byId(Number(argv[0]));
 if (!w.exists()) throw new Error('Browser window closed; list tabs again.');
 if (w.mode() !== 'normal') throw new Error('Private or unknown browser window mode is not accessible.');
 const t = w.activeTab();
 if (String(t.id()) !== argv[1]) throw new Error('Tab changed; list tabs again.');
 if (t.url() !== argv[2]) throw new Error('Tab changed; list tabs again.');
 return String(t.execute({javascript: argv[3]}));
}`,
				[
					String(tab.windowId),
					tab.id.split(":")[1] ?? "",
					tab.url,
					inTabScript(command),
				],
			);
		} catch (error) {
			if (error instanceof InTabOffSignal) throw new InTabOff(tab.browser);
			throw error;
		}
		try {
			const result = JSON.parse(raw.trim()) as InTabResult;
			if (typeof result?.ok === "boolean") return result;
		} catch {}
		return {
			ok: false,
			reason: "failed",
			message: "The page did not answer.",
		};
	}

	/** Whether the page can be driven from inside the tab. */
	async inPageReady(tab: ExistingTab): Promise<boolean> {
		try {
			const result = await this.inPage(tab, { action: "read" });
			return result.ok || result.reason === "secret";
		} catch {
			return false;
		}
	}

	async select(tab: ExistingTab, raise = true): Promise<void> {
		await this.script(
			`function run(argv) {
 const app = Application(${JSON.stringify(EXISTING_BROWSERS[tab.browser])});
 const w = app.windows.byId(Number(argv[0]));
 if (!w.exists()) throw new Error('Browser window closed; list tabs again.');
 if (w.mode() !== 'normal') throw new Error('Private or unknown browser window mode is not accessible.');
 const ids = w.tabs.id().map(String);
 const index = ids.indexOf(argv[1]);
 if (index < 0) throw new Error('Tab closed; list tabs again.');
 const t = w.tabs.byId(argv[1]);
 if (!t.exists() || t.url() !== argv[2]) throw new Error('Tab changed; list tabs again.');
 w.activeTabIndex = index+1;
 if (argv[3] === 'raise') { w.index = 1; app.activate(); }
}`,
			[
				String(tab.windowId),
				tab.id.split(":")[1] ?? "",
				tab.url,
				raise ? "raise" : "stay",
			],
		);
	}
}

/** Never guess by title: duplicate page titles and multiple profiles are common. */
export function existingTabWindow(
	tab: ExistingTab,
	windows: ScreenWindow[],
): ScreenWindow {
	const matches = windows.filter(
		(w) => w.pid === tab.pid && sameBounds(w.bounds, tab.bounds),
	);
	const match = matches[0];
	if (matches.length !== 1 || !match)
		throw new Error(
			"Cannot uniquely locate this browser window on screen. Bring it onto this desktop and list tabs again.",
		);
	return match;
}

/** URLs stay complete only inside the daemon for identity checks. */
export function existingTabAddress(raw: string): string {
	try {
		const url = new URL(raw);
		return `${url.origin}${url.pathname}`;
	} catch {
		return "[unavailable address]";
	}
}

export function existingTabRefusal(tab: ExistingTab): string | undefined {
	if (tab.mode !== "normal") return "private or unknown browser window mode";
	const reason = protectedReason({ app: tab.browser, title: tab.title });
	if (reason) return reason;
	try {
		const url = new URL(tab.url);
		if (!/^https?:$/.test(url.protocol) || url.username || url.password)
			return "unsupported or credential-bearing address";
		const flow =
			/(?:^|[./_-])(login|logon|signin|sign-in|auth|oauth2?|authorize|authentication|sso|password|passcode|mfa|2fa|verify|verification|callback|magic-link)(?:$|[./_-])/i;
		if (
			/^(accounts|login|signin|auth|sso)\./i.test(url.hostname) ||
			flow.test(decodeURIComponent(url.hostname + url.pathname + url.hash))
		)
			return "sign-in or credential flow";
		for (const key of [
			...url.searchParams.keys(),
			...new URLSearchParams(url.hash.slice(1)).keys(),
		])
			if (
				/(?:token|password|secret|credential|session|oauth|auth|code|ticket|saml)/i.test(
					key,
				)
			)
				return "credential-bearing address";
	} catch {
		return "unreadable address";
	}
	return undefined;
}

/** Browser windows use browser tabs/select, so generic screenshots or input
 * cannot bypass private-window exclusion and per-site web checks. */
export function isBrowserApp(app: string): boolean {
	return /^(Google Chrome|Microsoft Edge|Brave Browser|Chromium|Safari|Firefox|Arc|Orion)(?:$|\b)/i.test(
		app.trim(),
	);
}

class InTabOffSignal extends Error {}
