// Runs `hqai chat` in a real pseudo-terminal against a scripted daemon
// (fixture-chat-daemon.mjs) and reads the screen through a small terminal
// emulator: what a person sees, not what the code meant to draw.
import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

type Pty = {
	write(data: string): void;
	onData(listener: (data: string) => void): void;
	onExit(listener: (event: { exitCode: number }) => void): void;
	kill(): void;
};

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("..", import.meta.url));
const fixture = fileURLToPath(
	new URL("./fixture-chat-daemon.mjs", import.meta.url),
);

/** Enough of a VT100 for the TUI: text, CR/LF, autowrap, cursor moves,
 * erase below and erase screen. Everything scrolled off is kept. */
class Terminal {
	private lines: string[][] = [];
	private top = 0;
	private x = 0;
	private y = 0;
	private wrapPending = false;
	private carry = "";

	constructor(
		private readonly columns: number,
		private readonly rows: number,
	) {
		for (let row = 0; row < rows; row++) this.lines.push(this.blank());
	}

	private blank(): string[] {
		return Array.from({ length: this.columns }, () => " ");
	}

	private row(index = this.y): string[] {
		return this.lines[this.top + index] as string[];
	}

	private lineFeed(): void {
		this.y += 1;
		if (this.y >= this.rows) {
			this.lines.push(this.blank());
			this.top += 1;
			this.y = this.rows - 1;
		}
	}

	feed(chunk: string): void {
		let data = this.carry + chunk;
		this.carry = "";
		// biome-ignore lint/suspicious/noControlCharactersInRegex: escape codes
		const tail = data.match(/\u001b(\[[?0-9;]*|\][^\u0007]*)?$/);
		if (tail) {
			this.carry = tail[0];
			data = data.slice(0, -tail[0].length);
		}
		for (let index = 0; index < data.length; index++) {
			const char = data[index] as string;
			if (char === "\u001b") {
				const rest = data.slice(index);
				// biome-ignore lint/suspicious/noControlCharactersInRegex: OSC
				const osc = rest.match(/^\u001b\][^\u0007]*\u0007/);
				if (osc) {
					index += osc[0].length - 1;
					continue;
				}
				// biome-ignore lint/suspicious/noControlCharactersInRegex: CSI
				const csi = rest.match(/^\u001b\[([?0-9;]*)([A-Za-z~])/);
				if (!csi) continue;
				index += csi[0].length - 1;
				const count = Number(csi[1] || 1);
				this.wrapPending = false;
				if (csi[2] === "A") this.y = Math.max(0, this.y - count);
				else if (csi[2] === "C")
					this.x = Math.min(this.columns - 1, this.x + count);
				else if (csi[2] === "H") {
					this.x = 0;
					this.y = 0;
				} else if (csi[2] === "J") {
					if (csi[1] === "2" || csi[1] === "3") {
						this.lines = this.lines.slice(0, this.top);
						for (let row = 0; row < this.rows; row++)
							this.lines.push(this.blank());
						if (csi[1] === "3") {
							this.lines = this.lines.slice(this.top);
							this.top = 0;
						}
					} else {
						const line = this.row();
						for (let column = this.x; column < this.columns; column++)
							line[column] = " ";
						for (let row = this.y + 1; row < this.rows; row++)
							this.lines[this.top + row] = this.blank();
					}
				}
				continue;
			}
			if (char === "\r") {
				this.x = 0;
				this.wrapPending = false;
			} else if (char === "\n") {
				this.lineFeed();
				this.wrapPending = false;
			} else if (char !== "\u0007") {
				const point = char.codePointAt(0) ?? 0;
				if (point > 0xffff) index += 1;
				if (this.wrapPending) {
					this.x = 0;
					this.lineFeed();
					this.wrapPending = false;
				}
				this.row()[this.x] = String.fromCodePoint(point);
				if (this.x === this.columns - 1) this.wrapPending = true;
				else this.x += 1;
			}
		}
	}

	text(): string {
		return this.lines.map((line) => line.join("").trimEnd()).join("\n");
	}
}

function loadPty(): { spawn: (...args: unknown[]) => Pty } | undefined {
	try {
		return require("node-pty");
	} catch {
		return undefined;
	}
}

let running: Pty | undefined;
afterEach(() => {
	running?.kill();
	running = undefined;
});

async function chat(): Promise<
	| {
			screen: Terminal;
			type(text: string): void;
			until(pattern: RegExp, timeout?: number): Promise<string>;
			exited: Promise<number>;
	  }
	| undefined
> {
	const pty = loadPty();
	if (!pty) return undefined;
	const home = mkdtempSync(join(tmpdir(), "hitchquill-chat-"));
	const screen = new Terminal(80, 30);
	let child: Pty;
	try {
		child = pty.spawn(
			process.execPath,
			["--import", "tsx", join(root, "src/index.ts"), "chat"],
			{
				cols: 80,
				rows: 30,
				cwd: root,
				env: {
					...process.env,
					HOME: home,
					HITCHQUILL_STATE_HOME: home,
					HITCHQUILL_SCHEDULE_FILE: join(home, "scheduled-tasks.json"),
					HITCHQUILL_DAEMON_COMMAND: process.execPath,
					HITCHQUILL_DAEMON_ARGS: fixture,
					HITCHQUILL_DAEMON_PERSISTENT: "false",
					NO_COLOR: "1",
				},
			},
		) as Pty;
	} catch {
		// No usable pty here (e.g. node-pty's helper is not executable).
		return undefined;
	}
	running = child;
	child.onData((data) => screen.feed(data));
	const exited = new Promise<number>((resolveExit) =>
		child.onExit(({ exitCode }) => resolveExit(exitCode)),
	);
	const until = async (pattern: RegExp, timeout = 10_000) => {
		const started = Date.now();
		while (!pattern.test(screen.text())) {
			if (Date.now() - started > timeout)
				throw new Error(`timed out waiting for ${pattern}:\n${screen.text()}`);
			await new Promise((resolveWait) => setTimeout(resolveWait, 25));
		}
		return screen.text();
	};
	await until(/Welcome to HitchQuill/, 20_000);
	return { screen, type: (text) => child.write(text), until, exited };
}

describe("hqai chat in a terminal", () => {
	it("answers an approval, a question and a plan from the keyboard, and stops a run with Esc", async () => {
		const session = await chat();
		if (!session) return;
		const { type, until } = session;

		type("hello");
		type("\r");
		await until(/⏺ echo: hello/);

		type("please approve\r");
		await until(/Run this command\?[\s\S]*\$ rm -rf build/);
		// Down to "don't ask again for rm -rf build", then Enter.
		type("\u001b[B");
		await until(/❯ 2\. Yes, and don't ask again for rm -rf build/);
		type("\r");
		await until(/decision=approve choice=always grant=rm -rf build/);

		type("ask me\r");
		await until(/Which database\?/);
		type("3");
		await until(/Type something else:/);
		type("MySQL\r");
		await until(/answers=\{"db":"MySQL"\}/);

		type("make a plan\r");
		await until(/Here is HitchQuill's plan:[\s\S]*Add the parser/);
		type("1");
		await until(/plan=approve/);

		type("go slow\r");
		await until(/word3/);
		type("\u001b");
		await until(/Interrupted · What should HitchQuill do instead\?/);

		// The prompt is drawn once, at the bottom, after all of it.
		const text = await until(/Try "write a test/);
		expect(text.match(/Try "write a test/g)).toHaveLength(1);

		type("\u0003");
		type("\u0003");
		expect(await session.exited).toBe(0);
		expect(session.screen.text()).toContain(
			"Resume this chat with: hqai chat --resume",
		);
	}, 60_000);

	it("folds tool output, opens the command menu and runs shell commands", async () => {
		const session = await chat();
		if (!session) return;
		const { type, until } = session;
		type("run the tools\r");
		await until(/… \+6 lines \(ctrl\+o to expand\)/);
		await until(/Updated src\/a\.ts with 1 addition and 1 removal/);
		type("\u000f");
		await until(/ok 9/);

		type("/re");
		await until(/\/resume \[ID\]\s+Pick up an earlier chat/);
		type("\u0003");

		type("!echo hi from the shell\r");
		await until(/⎿ {2}hi from the shell/);
		type("\u0004");
		expect(await session.exited).toBe(0);
	}, 60_000);

	it("answers the app's requests, shows the worktree and offers proposals", async () => {
		const session = await chat();
		if (!session) return;
		const { type, until } = session;
		type("what is your status\r");
		await until(/client=HitchQuill terminal mode=agent/);

		type("go to a worktree\r");
		await until(
			/Working in its own worktree on branch hitchquill\/fixture-branch/,
		);
		await until(/⎇ hitchquill\/fixture-branch/);

		type("suggest things\r");
		await until(
			/Start a cloud task\?[\s\S]*Upgrade the lint rules[\s\S]*Spend limit: \$5/,
		);
		type("3");
		await until(
			/Create the scheduled task "Morning check"\?[\s\S]*Every day at 9:00 AM/,
		);
		type("2");
		await until(/Scheduled "Morning check" · Every day at 9:00 AM \(paused\)/);
		const text = await until(/Try "write a test/);
		expect(text).not.toContain("Create the scheduled task");
		type("\u0004");
		expect(await session.exited).toBe(0);
	}, 60_000);
});
