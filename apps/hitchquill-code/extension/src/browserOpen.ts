import { existsSync, realpathSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, parse, relative, sep } from "node:path";
import * as vscode from "vscode";

/**
 * Opening a page inside HitchQuill, in a real browser tab beside the chat: the
 * integrated browser that ships in the app (tabs, back and forward, an address
 * bar, history). Used by the Browser tab's button, by "HitchQuill: Open browser",
 * by a chat's "Open in browser" button on a command that started a server, for
 * links to localhost in a chat, and for the canvases and files a chat makes.
 * Where the integrated browser is missing (another build of the editor), the
 * Simple Browser, and then the person's own browser, stand in.
 */

/** The editor command that opens the integrated browser. */
export const INTEGRATED_BROWSER_COMMAND = "workbench.action.browser.open";

/** Files a browser shows as they are. Documents the system has an app for
 * (Word, Excel, PowerPoint), audio and video, and archives are left to it. */
export const BROWSABLE_FILE = /\.(html?|svg|pdf|png|jpe?g|gif|webp)$/i;

/** Whether this editor has the integrated browser. Asked each time: it can
 * appear late, while the editor is still starting. */
export async function integratedBrowserAvailable(): Promise<boolean> {
	try {
		return (await vscode.commands.getCommands(true)).includes(
			INTEGRATED_BROWSER_COMMAND,
		);
	} catch {
		return false;
	}
}

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|::1)$/i;

/** A page address from what a person typed: a full http(s) address, or a bare
 * host or host:port ("localhost:3000", "example.com/docs"), which gets http://
 * for this computer's own names and https:// for anything else. Undefined for
 * anything that is not a web page (file:, javascript:, an empty string). */
export function normalizeBrowserUrl(input: string): string | undefined {
	const text = input.trim();
	if (!text) return undefined;
	const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
	const bareLocal = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::|\/|$)/i;
	const candidate = hasScheme
		? text
		: bareLocal.test(text)
			? `http://${text}`
			: `https://${text}`;
	try {
		const url = new URL(candidate);
		if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
		// 0.0.0.0 is where a server listens, not an address a browser can visit.
		if (url.hostname === "0.0.0.0") url.hostname = "localhost";
		return url.toString();
	} catch {
		return undefined;
	}
}

// A running server prints its port; an address without one is a code or docs
// mention (`http://127.0.0.1:${port}/callback`).
const LOCAL_SERVER_URL =
	/\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d{2,5}(?:\/[^\s"'<>)\]]*)?/i;

/** The address of a server on this computer that some output names ("Local:
 * http://localhost:5173/"), ready to visit; undefined when it names none. */
export function localServerUrlIn(text: string): string | undefined {
	const found = LOCAL_SERVER_URL.exec(text);
	if (!found) return undefined;
	// "http://localhost:5173//" is the same page as "http://localhost:5173/".
	return normalizeBrowserUrl(
		found[0].replace(/[.,;:!?]+$/, "").replace(/([^:])\/{2,}/g, "$1/"),
	);
}

/** A server is told apart by its port: "localhost:5173" and "127.0.0.1:5173",
 * or the same address with another path, are one server. */
export function serverKey(url: string): string | undefined {
	try {
		const parsed = new URL(url);
		if (!isLocalUrl(url)) return undefined;
		return parsed.port || (parsed.protocol === "https:" ? "443" : "80");
	} catch {
		return undefined;
	}
}

// Commands that only show or fetch something: whatever address their output
// names (a source file, a config, a log) started nothing. Kept in step with
// the list the chat page uses for its own card (media/chat-ui.mjs).
const INSPECTION_COMMANDS = new Set([
	"git",
	"cat",
	"head",
	"tail",
	"less",
	"grep",
	"rg",
	"sed",
	"awk",
	"ls",
	"find",
	"wc",
	"diff",
	"curl",
	"wget",
	"echo",
	"printf",
	"glab",
	"gh",
]);

/** True when a command line only reads or fetches, so its output cannot mean
 * a server was started. */
export function isInspectionCommand(commandLine: string): boolean {
	const first = commandLine.trim().split(/\s+/)[0]?.split("/").pop();
	return INSPECTION_COMMANDS.has(first ?? "");
}

// A test, lint or build run prints the address of a throwaway server that is
// gone by the time it ends; it is not a server worth a card.
const NOT_A_SERVER_WORDS = new Set([
	"test",
	"tests",
	"--test",
	"vitest",
	"jest",
	"pytest",
	"mocha",
	"playwright",
	"lint",
	"typecheck",
	"tsc",
	"build",
	"check",
	"biome",
	"eslint",
	"prettier",
]);

// Steps of a script that start nothing.
const SETUP_COMMANDS = new Set([
	"cd",
	"export",
	"source",
	".",
	"set",
	"unset",
	"true",
	"sleep",
	"pgrep",
	"pkill",
	"ps",
	"lsof",
	"kill",
	"tee",
	"xargs",
]);

const COMMAND_WRAPPERS = new Set([
	"env",
	"nohup",
	"time",
	"exec",
	"command",
	"timeout",
]);

function baseName(word: string | undefined): string {
	return (
		(word ?? "")
			.replace(/^["']|["']$/g, "")
			.split("/")
			.pop() ?? ""
	);
}

/** The commands inside a command line: `sh -c "cd x && pnpm test | tail"` is
 * `cd x`, `pnpm test` and `tail`. Kept in step with media/chat-ui.mjs. */
function commandSegments(commandLine: string): string[] {
	let line = commandLine.trim();
	const words = line.split(/\s+/);
	if (["sh", "bash", "zsh"].includes(baseName(words[0]))) {
		const flag = words.findIndex(
			(word, index) => index > 0 && /^-[a-z]*c[a-z]*$/.test(word),
		);
		if (flag > 0) line = words.slice(flag + 1).join(" ");
	}
	return line
		.split(/&&|\|\||[;|\n]|(?<![>&])&(?![>&])/)
		.map((part) => part.trim())
		.filter(Boolean);
}

function segmentMayServe(segment: string): boolean {
	const words = segment.split(/\s+/);
	while (
		words.length &&
		(/^\w+=/.test(words[0] ?? "") ||
			COMMAND_WRAPPERS.has(baseName(words[0])) ||
			/^\d+[smhd]?$/.test(words[0] ?? ""))
	)
		words.shift();
	const first = baseName(words[0]);
	if (!first || SETUP_COMMANDS.has(first) || INSPECTION_COMMANDS.has(first))
		return false;
	return !words.slice(0, 8).some((word) => NOT_A_SERVER_WORDS.has(word));
}

/** True when a command line could have started a server: not a read or a
 * fetch, and not a test, lint or build run, even inside
 * `sh -c "cd dir && pnpm test | tail"`. */
export function commandMayStartServer(commandLine: string): boolean {
	return commandSegments(commandLine).some(segmentMayServe);
}

function canConnect(host: string, port: number, timeoutMs: number) {
	return new Promise<boolean>((resolve) => {
		const socket = connect({ host, port });
		const done = (up: boolean) => {
			socket.destroy();
			resolve(up);
		};
		socket.setTimeout(timeoutMs, () => done(false));
		socket.once("connect", () => done(true));
		socket.once("error", () => done(false));
	});
}

/** Whether something is listening at a local address right now. Only a
 * connection is made (nothing is sent), and only to this computer. */
export async function probeLocalServer(
	url: string,
	timeoutMs = 1_000,
): Promise<boolean> {
	if (!isLocalUrl(url)) return false;
	const parsed = new URL(url);
	const port = Number(parsed.port) || (parsed.protocol === "https:" ? 443 : 80);
	const host = parsed.hostname.replace(/^\[|\]$/g, "");
	// "localhost" may be the IPv4 or the IPv6 loopback; a server on either is up.
	const hosts =
		host === "localhost" || host === "0.0.0.0" ? ["127.0.0.1", "::1"] : [host];
	const results = await Promise.all(
		hosts.map((name) => canConnect(name, port, timeoutMs)),
	);
	return results.some(Boolean);
}

/** Whether a local server that is up serves a page a person would open: an
 * HTML answer, or a redirect (a web app sending you to its login). An API or
 * a backend service (JSON, plain text, an empty 404 at its root) gets no
 * "Open" card. When the answer cannot be read (a self-signed certificate, a
 * slow first compile) it counts as a page, so a real dev server is never
 * left without its card. */
export async function servesWebPage(
	url: string,
	timeoutMs = 3_000,
): Promise<boolean> {
	if (!isLocalUrl(url)) return false;
	try {
		const response = await fetch(url, {
			signal: AbortSignal.timeout(timeoutMs),
			redirect: "manual",
			headers: { accept: "text/html" },
		});
		void response.body?.cancel().catch(() => undefined);
		if (response.status >= 300 && response.status < 400) return true;
		return /html/i.test(response.headers.get("content-type") ?? "");
	} catch {
		return true;
	}
}

/** A link to a server on this computer. */
export function isLocalUrl(url: string): boolean {
	try {
		const parsed = new URL(url);
		return (
			(parsed.protocol === "http:" || parsed.protocol === "https:") &&
			LOCAL_HOST.test(parsed.hostname)
		);
	} catch {
		return false;
	}
}

/** Opens a page in a browser tab beside the current editor. */
export async function openInHitchQuillBrowser(url: string): Promise<void> {
	const target = normalizeBrowserUrl(url);
	if (!target) throw new Error(`Not a web address: ${url}`);
	if (await integratedBrowserAvailable()) {
		try {
			await vscode.commands.executeCommand(INTEGRATED_BROWSER_COMMAND, {
				url: target,
				openToSide: true,
			});
			return;
		} catch {
			/* fall through to the Simple Browser */
		}
	}
	try {
		await vscode.commands.executeCommand(
			"simpleBrowser.api.open",
			vscode.Uri.parse(target),
			{ viewColumn: vscode.ViewColumn.Beside, preserveFocus: false },
		);
	} catch {
		await vscode.env.openExternal(vscode.Uri.parse(target, true));
	}
}

/** Opens the browser with nothing in it, to type an address there. */
export async function openBlankBrowser(): Promise<void> {
	if (await integratedBrowserAvailable()) {
		try {
			await vscode.commands.executeCommand(INTEGRATED_BROWSER_COMMAND, {
				openToSide: true,
			});
			return;
		} catch {
			/* fall through */
		}
	}
	// The Simple Browser asks for an address itself.
	await vscode.commands.executeCommand("simpleBrowser.show");
}

/** Characters a glob would read as a pattern, not as part of a file name. */
const GLOB_CHARS = /[*?[\]{}!()]/;

/** Folders in a home directory that hold credentials or settings. A page in
 * one is never offered for trust. Under `.hitchquill`, only the places HitchQuill
 * itself puts pages and checkouts are let through (see PAGE_FOLDERS). */
const SECRET_HOME_FOLDERS = new Set([
	".ssh",
	".gnupg",
	".aws",
	".azure",
	".kube",
	".docker",
	".config",
	".netrc",
	".npmrc",
	".databrickscfg",
	".hitchquill",
]);

const PAGE_FOLDERS = new Set(["worktrees", "canvas-exports"]);

function realOrSame(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/**
 * The folder to ask the person to trust so the integrated browser may show a
 * file that is outside the folders they have open, or undefined when no folder
 * should be offered. The browser only serves `file:` pages from trusted
 * folders, so the answer is always an explicit choice of theirs; this only
 * picks which folder the question names.
 *
 * - Symlinks are resolved first, so a link cannot dress up a file elsewhere.
 * - The folder is the checkout the file is in (the nearest parent with a
 *   `.git`, which is how a git worktree or a sibling clone looks), so a page
 *   can load its own scripts and images; with no checkout, just the file's
 *   own folder.
 * - Never the home folder, a parent of it, or the filesystem root, and never
 *   credentials folders such as `~/.ssh` or `~/.hitchquill` (except the worktrees
 *   and exported canvas pages HitchQuill keeps there).
 */
export function fileTrustRoot(
	path: string,
	home: string = homedir(),
): string | undefined {
	const file = realOrSame(path);
	const realHome = realOrSame(home);
	const fromHome = relative(realHome, file);
	const inHome =
		fromHome !== "" && !fromHome.startsWith("..") && !parse(fromHome).root;
	if (inHome) {
		const [first, second] = fromHome.split(sep);
		if (
			SECRET_HOME_FOLDERS.has(first) &&
			!(first === ".hitchquill" && PAGE_FOLDERS.has(second ?? ""))
		)
			return undefined;
	}
	const folder = dirname(file);
	// Home and anything above it is far wider than one page.
	const tooWide = (candidate: string) => {
		const up = relative(candidate, realHome);
		return (
			candidate === parse(candidate).root || up === "" || !up.startsWith("..")
		);
	};
	if (tooWide(folder)) return undefined;
	for (let at = folder; !tooWide(at); at = dirname(at)) {
		if (existsSync(join(at, ".git"))) return at;
	}
	return folder;
}

const TRUST_SETTLE_MS = 300;

/**
 * Makes sure the browser may show this file. A page in a folder that is open
 * and trusted needs nothing. A page elsewhere (a git worktree or another
 * checkout of the project, say) would otherwise land on a bare "Forbidden. File
 * does not reside within a trusted folder."; here the person is asked, in the
 * editor's own trust dialog, whether to trust that folder, and the page opens
 * only if they agree. Returns false when it should not open (declined, or a
 * folder that is never offered).
 */
export async function ensureFileTrusted(path: string): Promise<boolean> {
	type TrustApi = {
		isResourceTrusted?: (uri: vscode.Uri) => PromiseLike<boolean>;
		requestResourceTrust?: (options: {
			uri: vscode.Uri;
			message?: string;
		}) => PromiseLike<boolean | undefined>;
	};
	let isTrusted: TrustApi["isResourceTrusted"];
	let requestTrust: TrustApi["requestResourceTrust"];
	try {
		// Reading these throws where the editor does not grant the proposal.
		const workspace = vscode.workspace as unknown as TrustApi | undefined;
		isTrusted = workspace?.isResourceTrusted?.bind(workspace);
		requestTrust = workspace?.requestResourceTrust?.bind(workspace);
	} catch {
		/* no trust API */
	}
	// No trust API (another build of the editor): nothing to ask, open as before.
	if (!isTrusted || !requestTrust) return true;
	try {
		const file = realOrSame(path);
		// Inside an open, trusted folder (or trust is off): nothing to ask.
		if (await isTrusted(vscode.Uri.file(file))) return true;
		const root = fileTrustRoot(path);
		if (!root) return false;
		const target = vscode.Uri.file(root);
		if (await isTrusted(target)) return true;
		const granted = await requestTrust({
			uri: target,
			message: `HitchQuill wants to show ${basename(path)} in its browser. It is in ${root}, which is outside the folders you have open. The browser only shows pages from folders you trust.`,
		});
		if (!granted) return false;
		// The browser learns of a new trusted folder a moment after the editor does.
		await new Promise((done) => setTimeout(done, TRUST_SETTLE_MS));
		return true;
	} catch {
		return true;
	}
}

/**
 * Shows a file a chat made in the browser, if a browser can show it and the
 * integrated one is here. Opening the same file again reuses its tab and
 * reloads it, so a page the agent keeps editing stays in one tab. Returns
 * false when it did not open it, so the caller can do what it did before.
 */
export async function openFileInHitchQuillBrowser(
	path: string,
): Promise<boolean> {
	if (!BROWSABLE_FILE.test(path)) return false;
	if (!(await integratedBrowserAvailable())) return false;
	if (!(await ensureFileTrusted(path))) return false;
	const url = vscode.Uri.file(path).toString();
	try {
		await vscode.commands.executeCommand(INTEGRATED_BROWSER_COMMAND, {
			url,
			openToSide: true,
			// The browser matches the filter against the decoded path, so it is the
			// path that must be free of pattern characters, not the encoded address.
			...(GLOB_CHARS.test(path) ? {} : { reuseUrlFilter: url }),
		});
		return true;
	} catch {
		return false;
	}
}

/** "HitchQuill: Open browser": a browser beside the chat. Given an address (from a
 * chat's button or a link) it opens that; otherwise it opens blank. */
export async function openBrowserCommand(url?: string): Promise<void> {
	const target = typeof url === "string" ? normalizeBrowserUrl(url) : undefined;
	if (target) await openInHitchQuillBrowser(target);
	else await openBlankBrowser();
}

/** The title of the page a server on this computer is serving, for the card
 * that opens it. Only a local address is asked, briefly, and nothing is sent
 * but the request itself; any trouble is simply no title. */
export async function localPageTitle(url: string): Promise<string | undefined> {
	if (!isLocalUrl(url)) return undefined;
	try {
		const response = await fetch(url, {
			signal: AbortSignal.timeout(2_000),
			redirect: "manual",
			headers: { accept: "text/html" },
		});
		if (!response.ok) return undefined;
		if (!/html/i.test(response.headers.get("content-type") ?? ""))
			return undefined;
		const reader = response.body?.getReader();
		if (!reader) return undefined;
		let text = "";
		const decoder = new TextDecoder();
		while (text.length < 65_536) {
			const { done, value } = await reader.read();
			if (done) break;
			text += decoder.decode(value, { stream: true });
			if (/<\/title>/i.test(text)) break;
		}
		void reader.cancel().catch(() => undefined);
		const found = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text)?.[1];
		const title = found
			?.replace(/&amp;/g, "&")
			.replace(/&lt;/g, "<")
			.replace(/&gt;/g, ">")
			.replace(/&quot;/g, '"')
			.replace(/&#39;/g, "'")
			.replace(/\s+/g, " ")
			.trim();
		return title ? title.slice(0, 100) : undefined;
	} catch {
		return undefined;
	}
}
