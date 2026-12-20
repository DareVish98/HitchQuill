#!/usr/bin/env node
// Screenshots of the business view's app shell from a packaged app, in the
// dark and light themes, on a throwaway profile (no sign-in, a fake model).
//
//   node scripts/hitchquill-shell-screenshots.mjs "<HitchQuill Code.app>" [out dir]
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import WebSocket from "../vendor/code-oss/node_modules/ws/wrapper.mjs";
import { createSmokeEnvironment } from "./hitchquill-code-smoke-harness.mjs";

/** Ends the home window's short run early (not a failure). */
class Done extends Error {}

// `--home`: a window with no folder, which should open on the World.
const homeWindow = process.argv.includes("--home");
const [appPath, requestedOut] = process.argv
	.slice(2)
	.filter((arg) => arg !== "--home");
if (!appPath) {
	console.error(
		"usage: scripts/hitchquill-shell-screenshots.mjs <macOS .app> [out dir]",
	);
	process.exit(2);
}
const out = path.resolve(
	requestedOut ??
		new URL("../apps/hitchquill-code/.build/shell-screenshots", import.meta.url)
			.pathname,
);
await mkdir(out, { recursive: true });

const profile = await mkdtemp(path.join(tmpdir(), "hitchquill-shell-"));
const workspace = path.join(profile, "workspace");
const home = path.join(profile, "home");
await mkdir(path.join(home, "Library", "Application Support"), {
	recursive: true,
});
await mkdir(workspace, { recursive: true });
await mkdir(path.join(profile, "extensions"));
await mkdir(path.join(profile, "User"), { recursive: true });
await writeFile(path.join(workspace, "README.md"), "# Example workspace\n");
await writeFile(
	path.join(profile, "User", "settings.json"),
	JSON.stringify({
		...JSON.parse(
			await readFile(
				new URL(
					"../apps/hitchquill-code/extension/config.json",
					import.meta.url,
				),
				"utf8",
			),
		),
		"hitchquill.daemon.autoStart": true,
		"hitchquill.model": "deterministic-fake",
		"hitchquill.modelSelection": "manual",
		"workbench.colorTheme": "HitchQuill Soft Dark",
		"window.newWindowDimensions": "default",
	}),
);

const port = await reservePort();
const child = spawn(
	path.join(path.resolve(appPath), "Contents", "MacOS", "HitchQuill Code"),
	[
		`--user-data-dir=${profile}`,
		`--shared-data-dir=${path.join(profile, "shared-data")}`,
		`--extensions-dir=${path.join(profile, "extensions")}`,
		"--use-inmemory-secretstorage",
		`--remote-debugging-port=${port}`,
		"--remote-allow-origins=*",
		"--disable-workspace-trust",
		"--force-disable-user-env",
		// Never touch the real login keychain (and never ask for it).
		"--use-mock-keychain",
		"--new-window",
		...(homeWindow ? [] : [workspace]),
	],
	{
		stdio: "ignore",
		// Its own process group, so every helper process stops with it.
		detached: true,
		// Its own home too: the app must never read the person's real
		// HitchQuill data, sign-ins or other apps' files.
		env: {
			...createSmokeEnvironment(
				process.env,
				path.join(profile, "sessions.json"),
			),
			HOME: home,
			CFFIXED_USER_HOME: home,
		},
	},
);

const shots = [];
try {
	const cdp = await connect(await waitForTarget());
	await cdp.send("Runtime.enable");
	await cdp.send("Page.enable");
	await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
	if (homeWindow) {
		await until(
			cdp,
			"Boolean(document.querySelector('.monaco-workbench') && document.title)",
			60_000,
		);
		// The window settles, then Headquarters opens on its own, on the World.
		let shown = false;
		for (let i = 0; i < 30 && !shown; i++) {
			await delay(1_000);
			shown = await worldShown();
		}
		step(`home window opened on the World: ${shown}`);
		await delay(1_500);
		await shot(cdp, "home-world");
		if (!shown) process.exitCode = 1;
		throw new Done();
	}
	await until(
		cdp,
		"Boolean(document.querySelector('.monaco-workbench') && document.title)",
		40_000,
	);
	await delay(4_000);
	await shot(cdp, "developer-before");
	// The developer view uses the app layout too, with every developer tool.
	if (await evaluate(cdp, "Boolean(document.querySelector('.hq-shell'))")) {
		for (const screen of [
			"Workspace",
			"Scheduled",
			"Library",
			"Headquarters",
		]) {
			await evaluate(
				cdp,
				`[...document.querySelectorAll('.hq-shell-tab')].find((tab) => tab.textContent.startsWith(${JSON.stringify(screen)}))?.click()`,
			);
			await delay(2_500);
			await shot(cdp, `developer-${screen.toLowerCase()}`);
		}
		await miniHeadquarters();
		for (const lens of ["lens:command", "lens:incidents"]) {
			if (await inHeadquarters(lens)) {
				await delay(1_500);
				await shot(cdp, `developer-headquarters-${lens.slice(5)}`);
			}
		}
		await inHeadquarters("mode:Outside");
		// The developer's Library sections, as the footer names the view.
		const footer = await evaluate(
			cdp,
			"[...document.querySelectorAll('.part.statusbar .statusbar-item')].filter((item) => item.offsetParent).map((item) => item.textContent.trim())",
		);
		step(`developer footer: ${JSON.stringify(footer)}`);
	} else step("the developer view has no app shell");
	step("switching to the business view");
	await runCommand(cdp, "Switch to the Business View");
	step("switched");
	await until(cdp, "Boolean(document.querySelector('.hq-shell'))", 20_000);
	await delay(4_000);

	for (const theme of ["dark", "light"]) {
		if (theme === "light") {
			await evaluate(
				cdp,
				// The theme switch by its label: Back and Forward come first in the bar.
				"document.querySelector('.hq-shell-icon-button[aria-label^=\"Switch to the\"]')?.click()",
			);
			await until(
				cdp,
				"Boolean(document.querySelector('.monaco-workbench.vs'))",
				10_000,
			);
			await delay(1_500);
		}
		for (const screen of [
			"Workspace",
			"Orchestrations",
			"Scheduled",
			"Library",
			"Headquarters",
		]) {
			await evaluate(
				cdp,
				`[...document.querySelectorAll('.hq-shell-tab')].find((tab) => tab.textContent.startsWith(${JSON.stringify(screen)}))?.click()`,
			);
			await delay(2_500);
			await shot(cdp, `${theme}-${screen.toLowerCase()}`);
		}
		// Headquarters' other views, switched inside its own page.
		for (const mode of ["HQ detail", "Inside", "World"]) {
			if (await inHeadquarters(`mode:${mode}`)) {
				await delay(1_500);
				await shot(
					cdp,
					`${theme}-headquarters-${mode.split(" ").pop().toLowerCase()}`,
				);
			} else step(`could not reach Headquarters' ${mode} button`);
		}
		await inHeadquarters("mode:Outside");
	}
	const state = await evaluate(
		cdp,
		`({
			bar: document.querySelector('.part.titlebar')?.getBoundingClientRect().height,
			footer: document.querySelector('.part.statusbar')?.getBoundingClientRect().height,
			tabs: [...document.querySelectorAll('.hq-shell-tab')].map((tab) => tab.textContent),
			active: document.querySelector('.hq-shell-tab.active')?.textContent,
			accent: getComputedStyle(document.querySelector('.monaco-workbench')).getPropertyValue('--vscode-button-background'),
			editor: getComputedStyle(document.querySelector('.monaco-workbench')).getPropertyValue('--vscode-editor-background'),
			workbench: document.querySelector('.monaco-workbench')?.className,
			footerItems: [...document.querySelectorAll('.part.statusbar .statusbar-item')].filter((item) => item.offsetParent).map((item) => item.textContent.trim()),
		})`,
	);
	console.log(JSON.stringify(state, null, 2));
	await cdp.close();
} catch (error) {
	if (!(error instanceof Done)) throw error;
} finally {
	try {
		process.kill(-child.pid, "SIGTERM");
	} catch {
		// Already gone.
	}
	await delay(2_000);
	try {
		process.kill(-child.pid, "SIGKILL");
	} catch {
		// Already gone.
	}
	await rm(profile, { recursive: true, force: true }).catch(() => undefined);
}
for (const file of shots) console.log(file);

/** Whether Headquarters is open with its World map on screen. */
async function worldShown() {
	const targets = await (
		await fetch(`http://127.0.0.1:${port}/json/list`)
	).json();
	for (const target of targets) {
		if (
			!target.webSocketDebuggerUrl ||
			!target.url.startsWith("vscode-webview")
		)
			continue;
		const frame = await connect(target.webSocketDebuggerUrl).catch(
			() => undefined,
		);
		if (!frame) continue;
		try {
			const shown = await evaluate(
				frame,
				`(() => {
					const docs = [document, ...[...document.querySelectorAll('iframe')].map((f) => { try { return f.contentDocument; } catch { return null; } })];
					return docs.some((d) => d?.querySelector('#world') && !d.querySelector('#world').hasAttribute('hidden'));
				})()`,
			);
			if (shown) return true;
		} finally {
			await frame.close();
		}
	}
	return false;
}

function step(text) {
	console.log(`[${new Date().toISOString().slice(11, 19)}] ${text}`);
}

async function shot(cdp, name) {
	const file = path.join(out, `shell-${name}.png`);
	const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
	await writeFile(file, Buffer.from(data, "base64"));
	shots.push(file);
	step(`captured ${name}`);
}

async function runCommand(cdp, label) {
	for (const type of ["keyDown", "keyUp"])
		await cdp.send("Input.dispatchKeyEvent", {
			type,
			key: "F1",
			code: "F1",
			windowsVirtualKeyCode: 112,
		});
	await until(
		cdp,
		"Boolean(document.querySelector('.quick-input-widget input'))",
		5_000,
	);
	await evaluate(
		cdp,
		`(() => {
			const input = document.querySelector('.quick-input-widget input');
			input.focus();
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(`>${label}`)});
			input.dispatchEvent(new Event('input', { bubbles: true }));
		})()`,
	);
	await until(
		cdp,
		`[...document.querySelectorAll('.quick-input-list .monaco-list-row')].some((row) => row.textContent.includes(${JSON.stringify(label)}))`,
		5_000,
	);
	for (const type of ["keyDown", "keyUp"])
		await cdp.send("Input.dispatchKeyEvent", {
			type,
			key: "Enter",
			code: "Enter",
			windowsVirtualKeyCode: 13,
		});
}

/** Opens Mini HQ from Headquarters and captures its own window. */
async function miniHeadquarters() {
	const pages = async () =>
		(await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).filter(
			(target) => target.type === "page",
		);
	const before = new Set((await pages()).map((target) => target.id));
	if (!(await inHeadquarters("mini"))) {
		step("could not reach Headquarters' Mini HQ button");
		return;
	}
	let target;
	const deadline = Date.now() + 15_000;
	while (!target && Date.now() < deadline) {
		await delay(500);
		target = (await pages()).find((page) => !before.has(page.id));
	}
	if (!target) {
		step("Mini HQ opened no window of its own");
		return;
	}
	await delay(6_000);
	const mini = await connect(target.webSocketDebuggerUrl);
	try {
		await mini.send("Page.enable");
		const facts = await evaluate(
			mini,
			"({ title: document.title, width: outerWidth, height: outerHeight, inner: [innerWidth, innerHeight], webviews: document.querySelectorAll('iframe.webview, .webview').length })",
		);
		step(`Mini HQ window: ${JSON.stringify(facts)}`);
		const file = path.join(out, "shell-developer-mini-hq.png");
		const { data } = await mini.send("Page.captureScreenshot", {
			format: "png",
		});
		await writeFile(file, Buffer.from(data, "base64"));
		shots.push(file);
		step("captured developer-mini-hq");
	} finally {
		mini.close();
	}
	// The page inside it: its counts and buttons.
	const targets = await (
		await fetch(`http://127.0.0.1:${port}/json/list`)
	).json();
	for (const frame of targets.filter((t) =>
		t.url.startsWith("vscode-webview"),
	)) {
		const socket = await connect(frame.webSocketDebuggerUrl).catch(
			() => undefined,
		);
		if (!socket) continue;
		try {
			const text = await evaluate(
				socket,
				"(() => { const docs = [document, ...[...document.querySelectorAll('iframe')].map((f) => { try { return f.contentDocument; } catch { return null; } })]; const mini = docs.map((d) => d?.getElementById('mini')).find(Boolean); return mini ? { text: mini.innerText, pin: !mini.querySelector('#pin')?.hidden, svg: Boolean(mini.querySelector('#house svg')) } : null; })()",
			);
			if (text) step(`Mini HQ page: ${JSON.stringify(text)}`);
		} finally {
			socket.close();
		}
	}
}

/** Clicks a Headquarters button: the page sits in a webview frame of its own. */
async function inHeadquarters(action) {
	const targets = await (
		await fetch(`http://127.0.0.1:${port}/json/list`)
	).json();
	for (const target of targets) {
		if (
			!target.webSocketDebuggerUrl ||
			!target.url.startsWith("vscode-webview")
		)
			continue;
		const frame = await connect(target.webSocketDebuggerUrl).catch(
			() => undefined,
		);
		if (!frame) continue;
		try {
			const clicked = await evaluate(
				frame,
				`(() => {
					const docs = [document, ...[...document.querySelectorAll('iframe')].map((f) => { try { return f.contentDocument; } catch { return null; } })];
					const button = docs.map((d) => d?.querySelector(${JSON.stringify(`[data-a="${action}"]`)})).find(Boolean);
					button?.click();
					return Boolean(button);
				})()`,
			);
			if (clicked) return true;
		} finally {
			await frame.close();
		}
	}
	return false;
}

async function evaluate(cdp, expression) {
	const { result } = await cdp.send("Runtime.evaluate", {
		expression,
		returnByValue: true,
	});
	return result.value;
}

async function until(cdp, expression, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (child.exitCode !== null) throw new Error("The app exited early");
		if (await evaluate(cdp, expression).catch(() => false)) return;
		await delay(200);
	}
	throw new Error(`Timed out waiting for: ${expression}`);
}

async function waitForTarget() {
	const deadline = Date.now() + 30_000;
	while (Date.now() < deadline) {
		if (child.exitCode !== null) throw new Error("The app exited early");
		try {
			const targets = await (
				await fetch(`http://127.0.0.1:${port}/json/list`)
			).json();
			const target = targets.find(
				(candidate) =>
					candidate.type === "page" &&
					candidate.url.includes("/workbench/workbench.html"),
			);
			if (target?.webSocketDebuggerUrl) return target.webSocketDebuggerUrl;
		} catch {
			// Not listening yet.
		}
		await delay(200);
	}
	throw new Error("The workbench never opened");
}

async function connect(url) {
	const socket = new WebSocket(url);
	await new Promise((resolve, reject) => {
		socket.addEventListener("open", resolve, { once: true });
		socket.addEventListener("error", reject, { once: true });
	});
	let next = 1;
	const pending = new Map();
	socket.addEventListener("message", ({ data }) => {
		const message = JSON.parse(String(data));
		const request = message.id && pending.get(message.id);
		if (!request) return;
		pending.delete(message.id);
		if (message.error) request.reject(new Error(message.error.message));
		else request.resolve(message.result);
	});
	return {
		send(method, params = {}) {
			const id = next++;
			socket.send(JSON.stringify({ id, method, params }));
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => {
					pending.delete(id);
					reject(new Error(`CDP ${method} got no answer in 20s`));
				}, 20_000);
				pending.set(id, {
					resolve: (value) => {
						clearTimeout(timer);
						resolve(value);
					},
					reject: (error) => {
						clearTimeout(timer);
						reject(error);
					},
				});
			});
		},
		close() {
			socket.close();
		},
	};
}

function reservePort() {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			server.close(() => resolve(port));
		});
	});
}

function delay(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
