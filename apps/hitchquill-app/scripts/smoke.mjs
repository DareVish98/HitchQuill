// Opens a packaged HitchQuill.app and checks that it works before it is
// released: the window draws its five screens, the version is the one being
// released, and the daemon starts on the app's own Electron and answers.
//   node scripts/smoke.mjs <HitchQuill.app> <version>
// Run it with HOME set to an empty folder (scripts/release-mac-app.sh does),
// so it never touches the person's own chats or daemons.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [app, version] = process.argv.slice(2);
if (!app || !version) {
	console.error("usage: node scripts/smoke.mjs <HitchQuill.app> <version>");
	process.exit(2);
}

const freePort = () =>
	new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			server.close(() => resolve(port));
		});
	});

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what, check, ms = 60_000) {
	const end = Date.now() + ms;
	let last;
	while (Date.now() < end) {
		try {
			const value = await check();
			if (value) return value;
		} catch (error) {
			last = error;
		}
		await delay(500);
	}
	throw new Error(
		`${what} did not happen in ${ms / 1000} s${last ? `: ${last.message}` : ""}`,
	);
}

/** The daemons a running app started: its children that run the agent. */
function daemonsOf(parent) {
	const { stdout } = spawnSync("ps", ["-axo", "pid=,ppid=,command="], {
		encoding: "utf8",
		maxBuffer: 32 * 1024 * 1024,
	});
	return (stdout ?? "")
		.split("\n")
		.map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
		.filter(
			(row) =>
				row && Number(row[2]) === parent && /hitchquill-agent\.js/.test(row[3]),
		)
		.map((row) => Number(row[1]));
}

const port = await freePort();
// Its own empty profile: macOS gives the app the person's real Application
// Support folder whatever HOME says, and saved sign-ins there make the app
// wait on a keychain prompt that no one is there to answer.
const profile = mkdtempSync(join(tmpdir(), "hitchquill-smoke-profile-"));
const log = [];
const child = spawn(
	join(app, "Contents/MacOS/HitchQuill"),
	[`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`],
	{
		env: { ...process.env, HITCHQUILL_SKIP_LOGIN: "1" },
		stdio: ["ignore", "pipe", "pipe"],
	},
);
child.stdout.on("data", (chunk) => log.push(String(chunk)));
child.stderr.on("data", (chunk) => log.push(String(chunk)));

let socket;
try {
	const page = await until("The window", async () => {
		const list = await (
			await fetch(`http://127.0.0.1:${port}/json/list`)
		).json();
		return list.find(
			(target) => target.type === "page" && target.url.startsWith("file:"),
		);
	});
	socket = new WebSocket(page.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => {
		socket.addEventListener("open", resolve, { once: true });
		socket.addEventListener("error", reject, { once: true });
	});
	let id = 0;
	const waiting = new Map();
	socket.addEventListener("message", ({ data }) => {
		const message = JSON.parse(String(data));
		waiting.get(message.id)?.(message);
	});
	const evaluate = (expression) =>
		new Promise((resolve, reject) => {
			const next = ++id;
			waiting.set(next, (message) => {
				const result = message.result;
				if (result?.exceptionDetails)
					reject(
						new Error(
							result.exceptionDetails.exception?.description ?? "failed",
						),
					);
				else resolve(result?.result?.value);
			});
			socket.send(
				JSON.stringify({
					id: next,
					method: "Runtime.evaluate",
					params: { expression, awaitPromise: true, returnByValue: true },
				}),
			);
		});

	await until(
		"The top bar",
		async () =>
			(await evaluate(`document.querySelectorAll(".hq-shell-tab").length`)) >=
			5,
	);
	const info = await evaluate(`window.hq.request({ kind: "app.info" })`);
	if (info?.version !== version)
		throw new Error(`The app says it is ${info?.version}, not ${version}`);
	// A request that the Personal daemon answers: it started on this app's
	// own Electron, with no Node on the machine needed.
	await until(
		"The daemon's answer",
		async () => {
			const chats = await evaluate(
				`window.hq.request({ kind: "workspace.list" })`,
			);
			return chats !== undefined;
		},
		90_000,
	);
	for (const name of [
		"Workspace",
		"Orchestrations",
		"Scheduled",
		"Library",
		"Headquarters",
	]) {
		await evaluate(
			`[...document.querySelectorAll(".hq-shell-tab")].find((tab) => tab.textContent.trim() === ${JSON.stringify(name)}).click()`,
		);
		await until(`${name} on screen`, async () =>
			evaluate(
				`document.querySelector(".hq-shell-tab.active")?.textContent.trim() === ${JSON.stringify(name)}`,
			),
		);
	}
	const errors = await evaluate(
		`[...document.querySelectorAll(".toast")].map((toast) => toast.textContent).filter((text) => /error|failed|couldn't/i.test(text))`,
	);
	if (errors?.length) throw new Error(`The app showed: ${errors.join(" | ")}`);
	// The hqai CLI inside the app runs on the app's own binary.
	const cli = spawnSync(
		join(app, "Contents/Resources/app/dist/hqai"),
		["--version", "--json"],
		{ encoding: "utf8", timeout: 30_000 },
	);
	if (cli.status !== 0 || !cli.stdout.includes(`"${version}"`))
		throw new Error(
			`hqai --version did not answer ${version}: ${cli.stderr || cli.stdout}`,
		);
	console.log(
		`HitchQuill ${version} opened, drew every screen and its daemon answered.`,
	);
} catch (error) {
	console.error(`Smoke test failed: ${error.message}`);
	console.error(log.join("").slice(-4000));
	process.exitCode = 1;
} finally {
	socket?.close();
	// Daemons outlive the window on purpose; the test's own do not. Only those
	// this app started are stopped: the same app may be open beside the test
	// (an installed one), and its daemons are running the person's chats.
	const daemons = daemonsOf(child.pid);
	child.kill("SIGTERM");
	await delay(1500);
	if (child.exitCode === null) child.kill("SIGKILL");
	for (const pid of daemons)
		try {
			process.kill(pid, "SIGTERM");
		} catch {
			// It went with the app.
		}
	rmSync(profile, { recursive: true, force: true });
}
