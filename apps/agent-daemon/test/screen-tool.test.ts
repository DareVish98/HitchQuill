import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptParams } from "@hitchquill/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	ExistingBrowser,
	type ExistingTab,
	InTabOff,
} from "../src/existing-browser.js";
import type { ProviderEvent, ProviderRunHooks } from "../src/provider.js";
import { toolsForPrompt } from "../src/provider.js";
import {
	AppInput,
	inputRefusal,
	parseAppKey,
	parseWindows,
	protectedReason,
	type ScreenExec,
	ScreenTool,
	type ScreenWindow,
	sameBounds,
	screenPoint,
	windowAt,
} from "../src/screen-tool.js";
import { AgentServer, type AgentServerOptions } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

const win = (id: number, app: string, title: string): ScreenWindow => ({
	id,
	app,
	title,
	pid: 100 + id,
	bounds: { x: 0, y: 0, width: 800, height: 600 },
});

describe("what is never captured", () => {
	it("refuses password managers, system prompts and sign-in windows", () => {
		for (const app of [
			"1Password",
			"Bitwarden",
			"Keychain Access",
			"SecurityAgent",
			"loginwindow",
			"Passwords",
		])
			expect(protectedReason({ app, title: "x" })).toBeTruthy();
		for (const title of [
			"Sign in to Acme",
			"Enter your password",
			"Verification code",
			"Log In",
		])
			expect(protectedReason({ app: "Safari", title })).toBeTruthy();
		expect(
			protectedReason({ app: "Safari", title: "Quarterly report" }),
		).toBeUndefined();
	});
});

describe("ScreenTool", () => {
	it("reads the window list", () => {
		const list = parseWindows(
			JSON.stringify([win(1, "Notes", "Todo"), { id: "x" }]),
		);
		expect(list.map((w) => w.id)).toEqual([1]);
	});

	it("judges Screen Recording by whether other apps' titles are visible", () => {
		expect(
			ScreenTool.recordingLooksAllowed([win(1, "A", ""), win(2, "B", "")]),
		).toBe(false);
		expect(
			ScreenTool.recordingLooksAllowed([win(1, "A", ""), win(2, "B", "Doc")]),
		).toBe(true);
		expect(ScreenTool.recordingLooksAllowed([win(1, "A", "")])).toBeUndefined();
	});

	it("only works on a Mac", async () => {
		await expect(
			new ScreenTool(async () => ({ stdout: "[]" }), "linux").windows(),
		).rejects.toThrow(/Mac/);
	});

	it("captures with screencapture and shrinks the picture", async () => {
		const calls: string[][] = [];
		const exec: ScreenExec = async (file, args) => {
			calls.push([file, ...args]);
			if (file === "screencapture")
				await writeFile(args.at(-1) as string, Buffer.from("PNGDATA"));
			return { stdout: "" };
		};
		const out = await new ScreenTool(exec, "darwin").capture({ windowId: 42 });
		expect(Buffer.from(out.dataBase64, "base64").toString()).toBe("PNGDATA");
		expect(calls[0]).toContain("-l");
		expect(calls[0]).toContain("42");
		expect(calls[1]?.slice(0, 3)).toEqual(["sips", "-Z", "1500"]);
	});
});

describe("screen tool availability", () => {
	// These ask which tools exist, so they look at the full toolset; the lean
	// one lists only a core set and reaches the rest through call_tool.
	beforeEach(() => {
		process.env.HITCHQUILL_TOOLSET = "full";
	});
	afterEach(() => {
		delete process.env.HITCHQUILL_TOOLSET;
	});
	const prompt = (o: Partial<PromptParams>) =>
		({
			sessionId: "s",
			prompt: "x",
			context: [],
			images: [],
			criteria: [],
			maxFixIterations: 0,
			permissionMode: "review",
			...o,
		}) as PromptParams;
	it("is not offered to subagents or in read-only modes", () => {
		const has = (p: PromptParams) =>
			toolsForPrompt(p).some((t) => t.function.name === "screen");
		expect(has(prompt({ sessionId: "subagent:x" }))).toBe(false);
		expect(has(prompt({ mode: "Ask" }))).toBe(false);
		expect(has(prompt({}))).toBe(process.platform === "darwin");
	});
});

type Msg = {
	id?: number;
	method?: string;
	error?: { message?: string };
	params?: { event: Record<string, unknown> & { type: string } };
};

async function runScreen(
	fake: ScreenTool,
	request: Record<string, unknown>,
	permissionMode: string,
	decide?: "approve" | "deny",
) {
	const out = await runScreens(fake, [request], permissionMode, decide);
	return { result: out.results[0] ?? "", approvals: out.approvals };
}

/** Runs several tool calls in one run, answering every approval the same way. */
async function runScreens(
	fake: ScreenTool,
	requests: Array<Record<string, unknown>>,
	permissionMode: string,
	decide?:
		| "approve"
		| "deny"
		| ((
				event: Record<string, unknown>,
		  ) => "approve" | "deny" | { approve: true; grantMinutes: number }),
	appInput?: AppInput,
	existingBrowser?: ExistingBrowser,
	/** A second reply in the same chat, after the first one failed. */
	secondReply?: Array<Record<string, unknown>>,
	/** Stands in for drawing the cursor onto recordings. */
	burn?: AgentServerOptions["cursorBurn"],
) {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-screen-test-"));
	await mkdir(join(root, ".hitchquill", "chat"), { recursive: true });
	const results: string[] = [];
	const sessionId = `s-${randomUUID()}`;
	let runId = `r-${randomUUID()}`;
	const messages: Msg[] = [];
	let replies = 0;
	const provider = {
		complete(
			_i: PromptParams,
			_s: AbortSignal,
			_h?: ProviderRunHooks,
		): AsyncGenerator<ProviderEvent, void, string | undefined> {
			const reply = ++replies;
			return (async function* () {
				let n = 0;
				for (const item of reply === 1 ? requests : (secondReply ?? [])) {
					const { before, ...request } = item;
					if (typeof before === "function") await before();
					results.push(
						((yield {
							type: "tool_request",
							request: { id: `t${++n}`, ...request },
							reason: "test",
						}) as string) ?? "",
					);
				}
				if (secondReply && reply === 1) throw new Error("model went away");
				yield { type: "done" };
			})();
		},
	};
	let serverRef: AgentServer | undefined;
	const server = new AgentServer(
		provider,
		(m) => {
			messages.push(m as Msg);
			const event = (m as Msg).params?.event;
			if (decide && event?.type === "approval_request")
				void serverRef?.receive({
					jsonrpc: "2.0",
					id: 9000 + messages.length,
					method: "approval/decide",
					params: (() => {
						const answer =
							typeof decide === "function" ? decide(event) : decide;
						return {
							sessionId,
							runId,
							requestId: event.requestId,
							decision: typeof answer === "object" ? "approve" : answer,
							...(typeof answer === "object"
								? { grantMinutes: answer.grantMinutes }
								: {}),
						};
					})(),
				});
		},
		new SessionStore(join(root, ".hitchquill", "chat", "sessions.json")),
		{
			workspaceRoot: root,
			harnesses: { defaultHarnessId: "native" },
			screenTool: fake,
			...(appInput ? { appInput } : {}),
			...(existingBrowser ? { existingBrowser } : {}),
			cursorBurn: burn ?? {
				prepare: async () => undefined,
				burn: async () => undefined,
				recorder: async () => undefined,
			},
		},
	);
	serverRef = server;
	const events = (type: string) =>
		messages
			.filter(
				(m) => m.method === "session/update" && m.params?.event.type === type,
			)
			.map((m) => m.params?.event as Record<string, unknown>);
	const id = 100;
	await server.receive({
		jsonrpc: "2.0",
		id,
		method: "session/prompt",
		params: { sessionId, runId, prompt: "go", context: [], permissionMode },
	});
	await waitFor(() => messages.some((m) => m.id === id));
	await waitFor(() => events("done").length > 0 || events("error").length > 0);
	if (secondReply) {
		runId = `r-${randomUUID()}`;
		const again = id + 1;
		await server.receive({
			jsonrpc: "2.0",
			id: again,
			method: "session/prompt",
			params: {
				sessionId,
				runId,
				prompt: "again",
				context: [],
				permissionMode,
			},
		});
		await waitFor(() => messages.some((m) => m.id === again));
		await waitFor(() => events("done").length > 0);
	}
	return {
		results,
		approvals: events("approval_request"),
		notices: events("notice"),
	};
}

function fakeScreen(windows: ScreenWindow[]) {
	let captures = 0;
	const tool = new ScreenTool(async () => ({ stdout: "" }), "darwin");
	tool.windows = async () => windows;
	tool.find = async (i) => windows.find((w) => w.id === i) as ScreenWindow;
	tool.capture = async () => {
		captures++;
		return {
			mimeType: "image/png",
			dataBase64: "AAAA",
			width: 1600,
			height: 1200,
		};
	};
	return { tool, captures: () => captures };
}

/** A screen tool whose recorder is a fake screencapture: it writes a file
 * when it is told to finish, as the real one does. */
function recordingScreen(windows: ScreenWindow[]) {
	const spawned: Array<{
		args: string[];
		signals: string[];
		child: EventEmitter;
	}> = [];
	const tool = new ScreenTool(
		async () => ({ stdout: "" }),
		"darwin",
		(file, args) => {
			const child = new EventEmitter() as EventEmitter & {
				kill: (signal?: string) => boolean;
			};
			const entry = { args: [file, ...args], signals: [] as string[], child };
			child.kill = (signal = "SIGTERM") => {
				entry.signals.push(signal);
				if (signal === "SIGINT")
					void writeFile(args.at(-1) as string, Buffer.from("MOVDATA")).then(
						() => child.emit("exit"),
					);
				return true;
			};
			spawned.push(entry);
			return child as never;
		},
	);
	tool.windows = async () => windows;
	tool.find = async (i) => windows.find((w) => w.id === i) as ScreenWindow;
	return { tool, spawned, windows };
}

describe("recording a window", () => {
	const start = (windowId: number) => ({
		tool: "screen",
		action: "record_start",
		windowId,
	});
	const stop = { tool: "screen", action: "record_stop" };
	const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
	beforeEach(() => {
		process.env.HITCHQUILL_APP_INPUT = "on";
	});
	afterEach(() => {
		delete process.env.HITCHQUILL_APP_INPUT;
	});

	it("asks once for the app, records with screencapture -v and saves the video on stop", async () => {
		const f = recordingScreen([win(1, "Notes", "Shopping list")]);
		const out = await runScreens(
			f.tool,
			[start(1), stop],
			"unrestricted",
			"approve",
		);
		expect(out.approvals).toHaveLength(1);
		expect(out.approvals[0]?.subject).toBe("app-view");
		expect(String(out.approvals[0]?.reason)).toMatch(
			/record a silent video of Notes/,
		);
		expect(out.results[0]).toContain("Recording Notes");
		expect(f.spawned).toHaveLength(1);
		expect(f.spawned[0]?.args.slice(0, 3)).toEqual([
			"screencapture",
			"-x",
			"-v",
		]);
		expect(f.spawned[0]?.args).not.toContain("-V");
		expect(f.spawned[0]?.args).toContain("-l");
		expect(f.spawned[0]?.signals).toEqual(["SIGINT"]);
		expect(out.results[1]).toMatch(
			/stopped \(you stopped it\).*Saved as file:\/\/.*\.mov/,
		);
		expect(
			out.notices.some(
				(n) => n.kind === "screen_recording" && n.level === "warning",
			),
		).toBe(true);
	});

	describe("at full resolution", () => {
		/** A fake ScreenCaptureKit recorder: writes its file as soon as it
		 * starts, as the real one does with its first frame. */
		const helperScreen = (opts: { quits?: boolean } = {}) => {
			const spawned: Array<{
				file: string;
				args: string[];
				signals: string[];
			}> = [];
			const tool = new ScreenTool(
				async () => ({ stdout: "" }),
				"darwin",
				(file, args) => {
					const child = new EventEmitter() as EventEmitter & {
						kill: (signal?: string) => boolean;
					};
					const entry = { file, args, signals: [] as string[] };
					child.kill = (signal = "SIGTERM") => {
						entry.signals.push(signal);
						if (signal === "SIGINT")
							void writeFile(args.at(-1) as string, Buffer.from("HQ")).then(
								() => child.emit("exit"),
							);
						return true;
					};
					spawned.push(entry);
					if (file === "/cache/window-recorder") {
						if (opts.quits) setTimeout(() => child.emit("exit"), 20);
						else void writeFile(args.at(-1) as string, Buffer.from("frame"));
					}
					return child as never;
				},
			);
			const windows = [win(1, "Notes", "Todo")];
			tool.windows = async () => windows;
			tool.find = async (i) => windows.find((w) => w.id === i) as ScreenWindow;
			return { tool, spawned };
		};
		const noBurn = {
			prepare: async () => undefined,
			burn: async () => undefined,
			recorder: async () => "/cache/window-recorder",
		};

		it("records with the full-resolution recorder when it is built, not screencapture", async () => {
			const f = helperScreen();
			const out = await runScreens(
				f.tool,
				[start(1), stop],
				"unrestricted",
				"approve",
				undefined,
				undefined,
				undefined,
				noBurn,
			);
			expect(f.spawned).toHaveLength(1);
			expect(f.spawned[0]?.file).toBe("/cache/window-recorder");
			expect(f.spawned[0]?.args[0]).toBe("1");
			// Stopped the same way as screencapture, with SIGINT.
			expect(f.spawned[0]?.signals).toEqual(["SIGINT"]);
			expect(out.results.at(-1)).toMatch(/Saved as file:\/\/.*\.mov/);
		});

		it("falls back to screencapture when the recorder cannot start", async () => {
			const f = helperScreen({ quits: true });
			const out = await runScreens(
				f.tool,
				[start(1), stop],
				"unrestricted",
				"approve",
				undefined,
				undefined,
				undefined,
				noBurn,
			);
			expect(f.spawned.map((s) => s.file)).toEqual([
				"/cache/window-recorder",
				"screencapture",
			]);
			expect(out.results[0]).toContain("Recording Notes");
			expect(out.results.at(-1)).toMatch(/Saved as file:\/\/.*\.mov/);
		});

		it("uses screencapture when the recorder cannot be built (no Swift compiler)", async () => {
			const f = helperScreen();
			await runScreens(
				f.tool,
				[start(1), stop],
				"unrestricted",
				"approve",
				undefined,
				undefined,
				undefined,
				{ ...noBurn, recorder: async () => undefined },
			);
			expect(f.spawned.map((s) => s.file)).toEqual(["screencapture"]);
		});
	});

	describe("with the agent's cursor", () => {
		const cap = { tool: "screen", action: "capture", windowId: 1 };
		const click = {
			tool: "appInput",
			action: "click",
			windowId: 1,
			x: 800,
			y: 600,
		};
		const setup = (drawn: Buffer | undefined) => {
			const f = recordingScreen([win(1, "Notes", "Todo")]);
			f.tool.capture = async () => ({
				mimeType: "image/png",
				dataBase64: "AAAA",
				width: 1600,
				height: 1200,
			});
			const input = new AppInput(async () => ({ stdout: "" }), "darwin");
			input.checkAccess = async () => undefined;
			input.activate = async () => undefined;
			input.frontmostPid = async () => 101;
			input.focusIsSecret = async () => false;
			input.click = async () => undefined;
			input.type = async () => undefined;
			const burns: Array<{
				video: string;
				window: { width: number; height: number };
				events: Array<{ t: number; x: number; y: number; kind: string }>;
			}> = [];
			let prepared = 0;
			const burn: AgentServerOptions["cursorBurn"] = {
				prepare: async () => void prepared++,
				recorder: async () => undefined,
				burn: async (video, details) => {
					burns.push({
						video: video.toString(),
						window: details.window,
						events: details.events,
					});
					return drawn;
				},
			};
			return { f, input, burns, burn, prepared: () => prepared };
		};

		it("draws where it clicked and typed onto the video when the recording stops", async () => {
			const { f, input, burns, burn, prepared } = setup(Buffer.from("DRAWN"));
			const out = await runScreens(
				f.tool,
				[
					start(1),
					cap,
					click,
					{ tool: "appInput", action: "type", windowId: 1, text: "hi" },
					stop,
				],
				"unrestricted",
				"approve",
				input,
				undefined,
				undefined,
				burn,
			);
			// The helper starts building as the recording starts, not at the end.
			expect(prepared()).toBe(1);
			expect(burns).toHaveLength(1);
			expect(burns[0]?.video).toBe("MOVDATA");
			expect(burns[0]?.window).toMatchObject({ width: 800, height: 600 });
			// The middle of the shot lands mid-window; typing pulses at that spot.
			expect(burns[0]?.events.map((e) => [e.kind, e.x, e.y])).toEqual([
				["click", 400, 300],
				["type", 400, 300],
			]);
			expect(burns[0]?.events[0]?.t).toBeGreaterThanOrEqual(0);
			expect(out.results.at(-1)).toMatch(/cursor is drawn in the video/);
		});

		it("saves the plain video and says so when the cursor cannot be drawn", async () => {
			const { f, input, burn } = setup(undefined);
			const out = await runScreens(
				f.tool,
				[start(1), cap, click, stop],
				"unrestricted",
				"approve",
				input,
				undefined,
				undefined,
				burn,
			);
			expect(out.results.at(-1)).toMatch(/could not be drawn/);
			expect(out.results.at(-1)).toMatch(/Saved as file:\/\/.*\.mov/);
		});

		it("draws nothing when the agent did not click, type or scroll", async () => {
			const { f, input, burns, burn } = setup(Buffer.from("DRAWN"));
			const out = await runScreens(
				f.tool,
				[start(1), stop],
				"unrestricted",
				"approve",
				input,
				undefined,
				undefined,
				burn,
			);
			expect(burns).toHaveLength(0);
			expect(out.results.at(-1)).not.toMatch(/cursor/);
		});
	});

	it("is not offered in read-only modes or to background workers, so it cannot be asked for there", () => {
		process.env.HITCHQUILL_TOOLSET = "full";
		try {
			const has = (p: Partial<PromptParams>) =>
				toolsForPrompt({
					sessionId: "s",
					prompt: "x",
					context: [],
					images: [],
					criteria: [],
					maxFixIterations: 0,
					permissionMode: "review",
					...p,
				} as PromptParams).some((t) => t.function.name === "screen");
			expect(has({ mode: "Ask" })).toBe(false);
			expect(has({ sessionId: "subagent:x" })).toBe(false);
		} finally {
			delete process.env.HITCHQUILL_TOOLSET;
		}
	});

	it("does not record when the person says no", async () => {
		const f = recordingScreen([win(1, "Notes", "Shopping list")]);
		const out = await runScreens(f.tool, [start(1)], "unrestricted", "deny");
		expect(out.results[0]).toMatch(/not allowed/);
		expect(f.spawned).toHaveLength(0);
	});

	it("refuses protected and browser windows without asking", async () => {
		const f = recordingScreen([
			win(1, "1Password", "Vault"),
			win(2, "Notes", "Sign in to Bank"),
			win(3, "Google Chrome", "Docs"),
		]);
		const out = await runScreens(
			f.tool,
			[start(1), start(2), start(3)],
			"unrestricted",
			"approve",
		);
		expect(out.results[0]).toMatch(/will not record/);
		expect(out.results[1]).toMatch(/will not record/);
		expect(out.results[2]).toMatch(/browser tool/);
		expect(out.approvals).toHaveLength(0);
		expect(f.spawned).toHaveLength(0);
	});

	it("allows one recording at a time in a chat", async () => {
		const f = recordingScreen([
			win(1, "Notes", "Shopping list"),
			win(4, "Mail", "Docs"),
		]);
		const out = await runScreens(
			f.tool,
			[start(1), start(4), stop, start(4)],
			"unrestricted",
			"approve",
		);
		expect(out.results[1]).toMatch(/already running/);
		expect(f.spawned).toHaveLength(2);
		expect(out.results[3]).toContain("Recording Mail");
	});

	it("stops by itself when the window turns into a sign-in, and keeps what was recorded", async () => {
		const windows = [win(1, "Notes", "Shopping list")];
		const f = recordingScreen(windows);
		(
			AgentServer as unknown as { RECORDING_WATCH_MS: number }
		).RECORDING_WATCH_MS = 20;
		try {
			const out = await runScreens(
				f.tool,
				[
					start(1),
					{
						before: async () => {
							windows[0].title = "Sign in to Bank";
							await sleep(300);
						},
						...stop,
					},
				],
				"unrestricted",
				"approve",
			);
			expect(f.spawned[0]?.signals).toEqual(["SIGINT"]);
			expect(out.results[1]).toBe("No recording is running in this chat.");
			expect(
				out.notices.some((n) =>
					String(n.message).includes("the window became"),
				),
			).toBe(true);
		} finally {
			(
				AgentServer as unknown as { RECORDING_WATCH_MS: number }
			).RECORDING_WATCH_MS = 2000;
		}
	});

	it("ends at the length cap, when the recorder finishes on its own", async () => {
		const f = recordingScreen([win(1, "Notes", "Shopping list")]);
		(
			AgentServer as unknown as { RECORDING_WATCH_MS: number }
		).RECORDING_WATCH_MS = 20;
		try {
			const out = await runScreens(
				f.tool,
				[
					start(1),
					{
						before: async () => {
							await writeFile(f.spawned[0]?.args.at(-1) as string, "MOV");
							f.spawned[0]?.child.emit("exit");
							await sleep(300);
						},
						...stop,
					},
				],
				"unrestricted",
				"approve",
			);
			expect(out.results[1]).toBe("No recording is running in this chat.");
			expect(
				out.notices.some((n) =>
					String(n.message).includes("it reached the length limit"),
				),
			).toBe(true);
		} finally {
			(
				AgentServer as unknown as { RECORDING_WATCH_MS: number }
			).RECORDING_WATCH_MS = 2000;
		}
	});

	it("stops a recording left running when the reply ends", async () => {
		const f = recordingScreen([win(1, "Notes", "Shopping list")]);
		const out = await runScreens(f.tool, [start(1)], "unrestricted", "approve");
		await waitFor(() => (f.spawned[0]?.signals.length ?? 0) > 0);
		expect(f.spawned[0]?.signals).toEqual(["SIGINT"]);
		expect(out.results[0]).toContain("Recording Notes");
	});
});

describe("the daemon's screen tool", () => {
	const windows = [
		win(1, "Notes", "Shopping list"),
		win(2, "1Password", "Vault"),
		win(3, "Safari", "Sign in to Bank"),
	];

	it("asks, naming the app and window, even when everything else is unrestricted", async () => {
		const fake = fakeScreen(windows);
		const out = await runScreen(
			fake.tool,
			{ tool: "screen", action: "capture", windowId: 1 },
			"unrestricted",
			"approve",
		);
		expect(out.approvals).toHaveLength(1);
		expect(String(out.approvals[0]?.reason)).toContain("Shopping list");
		expect(String(out.approvals[0]?.reason)).toContain("Notes");
		// Approved under the browser effect, but it is not the browser: the
		// subject lets the chat title it "screenshots of an app".
		expect(out.approvals[0]?.effect).toBe("browser");
		expect(out.approvals[0]?.subject).toBe("app-view");
		expect(fake.captures()).toBe(1);
		expect(out.result).toContain("Screenshot taken");
	});

	const capture = (windowId: number) => ({
		tool: "screen",
		action: "capture",
		windowId,
	});

	it("asks once per app for screenshots, not for every picture, even unrestricted", async () => {
		// It asked for each one, in every permission mode: sixteen prompts in one task.
		const fake = fakeScreen(windows);
		const out = await runScreens(
			fake.tool,
			[capture(1), capture(1), capture(1)],
			"unrestricted",
			"approve",
		);
		expect(out.approvals).toHaveLength(1);
		expect(String(out.approvals[0]?.reason)).toMatch(
			/screenshots of Notes in this chat, starting with "Shopping list" in Notes/,
		);
		expect(fake.captures()).toBe(3);
		expect(out.results.every((text) => text.includes("Screenshot taken"))).toBe(
			true,
		);
	});

	it("asks again for another app", async () => {
		const fake = fakeScreen([
			win(1, "Notes", "Shopping list"),
			win(4, "Mail", "Docs"),
		]);
		const out = await runScreens(
			fake.tool,
			[capture(1), capture(4), capture(1), capture(4)],
			"unrestricted",
			"approve",
		);
		expect(out.approvals.map((a) => String(a.reason))).toEqual([
			expect.stringContaining("screenshots of Notes"),
			expect.stringContaining("screenshots of Mail"),
		]);
		expect(fake.captures()).toBe(4);
	});

	it("asks again after a no, and takes no picture", async () => {
		const fake = fakeScreen(windows);
		const out = await runScreens(
			fake.tool,
			[capture(1), capture(1)],
			"unrestricted",
			"deny",
		);
		expect(out.approvals).toHaveLength(2);
		expect(fake.captures()).toBe(0);
	});

	it("still asks every time for the whole screen", async () => {
		const fake = fakeScreen([win(1, "Notes", "Shopping list")]);
		const whole = { tool: "screen", action: "capture", display: true };
		const out = await runScreens(
			fake.tool,
			[whole, whole],
			"unrestricted",
			"approve",
		);
		expect(out.approvals).toHaveLength(2);
		expect(String(out.approvals[0]?.reason)).toContain("whole screen");
		expect(fake.captures()).toBe(2);
	});

	it("takes no picture when the person says no", async () => {
		const fake = fakeScreen(windows);
		const out = await runScreen(
			fake.tool,
			{ tool: "screen", action: "capture", windowId: 1 },
			"review",
			"deny",
		);
		expect(fake.captures()).toBe(0);
		expect(out.result).toMatch(/not allowed/);
	});

	it("never captures a password manager or sign-in window, and does not ask", async () => {
		for (const windowId of [2, 3]) {
			const fake = fakeScreen(windows);
			const out = await runScreen(
				fake.tool,
				{ tool: "screen", action: "capture", windowId },
				"unrestricted",
			);
			expect(out.approvals).toHaveLength(0);
			expect(fake.captures()).toBe(0);
			expect(out.result).toMatch(/will not capture/);
		}
	});

	it("refuses the whole screen while a protected window is showing", async () => {
		const fake = fakeScreen(windows);
		const out = await runScreen(
			fake.tool,
			{ tool: "screen", action: "capture", display: true },
			"unrestricted",
		);
		expect(fake.captures()).toBe(0);
		expect(out.result).toMatch(/1Password/);
	});

	it("lists windows after asking, leaving protected ones out", async () => {
		const out = await runScreen(
			fakeScreen(windows).tool,
			{ tool: "screen", action: "windows" },
			"review",
			"approve",
		);
		expect(out.result).toContain("Shopping list");
		expect(out.result).not.toContain("1Password");
		expect(out.result).not.toContain("Bank");
	});

	it("explains how to turn on Screen Recording when titles are hidden", async () => {
		const hidden = [win(1, "Notes", ""), win(2, "Mail", "")];
		const out = await runScreen(
			fakeScreen(hidden).tool,
			{ tool: "screen", action: "windows" },
			"unrestricted",
		);
		expect(out.result).toMatch(/Screen/);
		expect(out.result).toMatch(/System Settings/);
	});
});

describe("controlling other apps: the rules", () => {
	it("refuses terminals, settings and password managers", () => {
		for (const app of [
			"Terminal",
			"iTerm2",
			"System Settings",
			"Script Editor",
			"HitchQuill Code",
			"1Password",
		])
			expect(inputRefusal({ app, title: "x" })).toBeTruthy();
		expect(inputRefusal({ app: "Notes", title: "Todo" })).toBeUndefined();
	});
	it("allows only safe keys", () => {
		expect(parseAppKey("Enter")).toEqual({ code: 36, command: false });
		expect(parseAppKey("cmd+a")).toEqual({ code: 0, command: true });
		for (const bad of [
			"cmd+q",
			"cmd+w",
			"cmd+backspace",
			"ctrl+c",
			"option+x",
			"cmd+shift+a",
			"F4",
			"",
		])
			expect(parseAppKey(bad)).toBeUndefined();
	});
	it("places a click from the screenshot onto the screen", () => {
		const bounds = { x: 100, y: 50, width: 800, height: 600 };
		expect(
			screenPoint(bounds, { width: 1600, height: 1200 }, 800, 600),
		).toEqual({ x: 500, y: 350 });
		expect(
			screenPoint(bounds, { width: 1600, height: 1200 }, 1600, 0),
		).toBeUndefined();
		expect(screenPoint(bounds, { width: 0, height: 0 }, 1, 1)).toBeUndefined();
	});
	it("finds the window on top and notices a moved one", () => {
		const front = win(9, "Mail", "Inbox");
		front.bounds = { x: 0, y: 0, width: 400, height: 400 };
		const back = win(1, "Notes", "Todo");
		expect(windowAt([front, back], { x: 10, y: 10 })?.id).toBe(9);
		expect(windowAt([front, back], { x: 500, y: 500 })?.id).toBe(1);
		expect(sameBounds(back.bounds, { ...back.bounds, x: 1 })).toBe(true);
		expect(sameBounds(back.bounds, { ...back.bounds, x: 40 })).toBe(false);
	});
});

describe("acting without the person's mouse or focus", () => {
	const helperPath = "/cache/app-input";
	it("runs the helper for a click, scroll, typing and a key, and says what happened", async () => {
		const ran: string[][] = [];
		const input = new AppInput(
			async (file, args) => {
				ran.push([file, ...args]);
				return { stdout: "pressed\n" };
			},
			"darwin",
			undefined,
			async () => helperPath,
		);
		expect(input.backgroundCapable).toBe(true);
		expect(await input.clickInBackground(101, 40.5, 60)).toBe("pressed");
		await input.scrollInBackground(101, 10, 20, 300);
		await input.typeInBackground(101, "hi there");
		await input.keyInBackground(101, 36, true);
		expect(ran).toEqual([
			[helperPath, "click", "101", "40.5", "60"],
			// Scrolling down is a negative wheel value, as with the real mouse.
			[helperPath, "scroll", "101", "10", "20", "-300"],
			[helperPath, "type", "101", "hi there"],
			[helperPath, "key", "101", "36", "command"],
		]);
		// Nothing went through osascript, which would move the real pointer.
		expect(ran.some(([file]) => file === "osascript")).toBe(false);
	});

	it("leaves the choice to the caller when the helper is missing, fails or says nothing useful", async () => {
		const make = (
			exec: ScreenExec,
			helper: (() => Promise<string | undefined>) | undefined,
		) => new AppInput(exec, "darwin", undefined, helper);
		expect(
			await make(
				async () => ({ stdout: "pressed" }),
				async () => undefined,
			).clickInBackground(1, 2, 3),
		).toBeUndefined();
		expect(
			await make(
				async () => {
					throw new Error("boom");
				},
				async () => helperPath,
			).clickInBackground(1, 2, 3),
		).toBeUndefined();
		expect(
			await make(
				async () => ({ stdout: "?" }),
				async () => helperPath,
			).clickInBackground(1, 2, 3),
		).toBeUndefined();
		const off = make(async () => ({ stdout: "pressed" }), undefined);
		expect(off.backgroundCapable).toBe(false);
		expect(await off.clickInBackground(1, 2, 3)).toBeUndefined();
	});

	it("puts the person's pointer back when it has to use the real mouse", async () => {
		const scripts: string[] = [];
		const input = new AppInput(async (_file, args) => {
			scripts.push(args.join(" "));
			return { stdout: "" };
		}, "darwin");
		await input.click(10, 20);
		await input.scroll(10, 20, 100);
		for (const script of scripts.filter((item) => item.includes("CGEventPost")))
			expect(script).toContain("CGWarpMouseCursorPosition(home)");
	});

	const on = () => {
		process.env.HITCHQUILL_APP_INPUT = "on";
		return () => {
			delete process.env.HITCHQUILL_APP_INPUT;
		};
	};
	const click = {
		tool: "appInput",
		action: "click",
		windowId: 1,
		x: 800,
		y: 600,
	};
	const setup = (
		outcome: "pressed" | "focused" | "posted" | undefined,
		afterChanges: boolean,
	) => {
		const calls: string[] = [];
		const screen = fakeScreen([win(1, "Notes", "Todo")]);
		let shots = 0;
		screen.tool.capture = async () => {
			shots++;
			return {
				mimeType: "image/png",
				dataBase64: afterChanges && shots > 2 ? `CHANGED${shots}` : "SAME",
				width: 1600,
				height: 1200,
			};
		};
		const input = new AppInput(
			async () => ({ stdout: "" }),
			"darwin",
			undefined,
			async () => helperPath,
		);
		input.checkAccess = async () => undefined;
		input.activate = async () => void calls.push("activate");
		input.frontmostPid = async () => 101;
		input.focusIsSecret = async () => false;
		input.click = async () => void calls.push("real click");
		input.type = async () => void calls.push("real type");
		input.clickInBackground = async () => {
			calls.push("background click");
			return outcome;
		};
		input.typeInBackground = async () => {
			calls.push("background type");
			return outcome;
		};
		return { screen, input, calls };
	};
	const run = (s: ReturnType<typeof setup>, request: Record<string, unknown>) =>
		runScreens(
			s.screen.tool,
			[{ tool: "screen", action: "capture", windowId: 1 }, request],
			"unrestricted",
			"approve",
			s.input,
		);

	it("presses a control through accessibility and never touches the mouse", async () => {
		const off = on();
		const s = setup("pressed", false);
		const out = await run(s, click);
		off();
		expect(s.calls).toEqual(["background click"]);
		expect(out.results[1]).toContain("Clicked");
	});

	it("keeps a click sent to the app alone when the window changed", async () => {
		const off = on();
		const s = setup("posted", true);
		await run(s, click);
		off();
		expect(s.calls).toEqual(["background click"]);
	});

	it("repeats a posted click with the real mouse when nothing on screen changed", async () => {
		const off = on();
		const s = setup("posted", false);
		const out = await run(s, click);
		off();
		expect(s.calls).toEqual(["background click", "real click"]);
		expect(out.results[1]).toContain("repeated with the mouse and keyboard");
	});

	it("uses the real mouse when the background way is not available", async () => {
		const off = on();
		const s = setup(undefined, false);
		await run(s, click);
		off();
		expect(s.calls).toEqual(["background click", "real click"]);
	});

	it("types without bringing the app forward, and checks for a password field first", async () => {
		const off = on();
		const s = setup("posted", true);
		await run(s, {
			tool: "appInput",
			action: "type",
			windowId: 1,
			text: "hello",
		});
		expect(s.calls).toEqual(["background type"]);
		s.input.focusIsSecret = async () => true;
		const secret = await run(s, {
			tool: "appInput",
			action: "type",
			windowId: 1,
			text: "hunter2",
		});
		off();
		expect(secret.results[1]).toMatch(/password field/i);
		expect(s.calls).toEqual(["background type"]);
	});
});

describe("the agent's cursor on screen", () => {
	type Drawn = {
		from: { x: number; y: number };
		to: { x: number; y: number };
		kind: string;
		glideMs: number;
		stopped: boolean;
	};
	const make = () => {
		const drawn: Drawn[] = [];
		const input = new AppInput(
			async () => ({ stdout: "" }),
			"darwin",
			(from, to, kind, glideMs) => {
				const item: Drawn = { from, to, kind, glideMs, stopped: false };
				drawn.push(item);
				return {
					stop: () => {
						item.stopped = true;
					},
				};
			},
		);
		return { input, drawn };
	};
	const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

	it("glides to each click and scroll, from where it last was", async () => {
		const { input, drawn } = make();
		await input.click(300, 200);
		await input.scroll(500, 400, 300);
		expect(drawn.map((d) => d.kind)).toEqual(["click", "scroll"]);
		// The first comes in from the side; the next starts where that stopped.
		expect(drawn[0]?.from).not.toEqual(drawn[0]?.to);
		expect(drawn[1]?.from).toEqual({ x: 300, y: 200 });
		expect(drawn[1]?.to).toEqual({ x: 500, y: 400 });
	});

	it("takes the previous one down only after the next is up, so it never shows none or two", async () => {
		const log: string[] = [];
		const input = new AppInput(
			async () => ({ stdout: "" }),
			"darwin",
			(_from, to) => {
				log.push(`up ${to.x}`);
				return { stop: () => void log.push(`down ${to.x}`) };
			},
		);
		await input.click(300, 200);
		await input.click(320, 220);
		await sleep(400);
		expect(log).toEqual(["up 300", "up 320", "down 300"]);
	});

	it("pulses at the last spot while typing, and shows nothing before the first click", async () => {
		const { input, drawn } = make();
		await input.type("hello");
		await input.key(36, false);
		expect(drawn).toHaveLength(0);
		await input.click(300, 200);
		await input.type("hello");
		expect(drawn.at(-1)).toMatchObject({
			kind: "type",
			glideMs: 0,
			to: { x: 300, y: 200 },
		});
	});

	it("is taken down at once when control ends or the person presses Stop", async () => {
		const { input, drawn } = make();
		await input.click(300, 200);
		input.hidePointer();
		expect(drawn[0]?.stopped).toBe(true);
		// Typing after that draws nothing until the next click.
		await input.type("x");
		expect(drawn).toHaveLength(1);
		await input.click(10, 10);
		expect(drawn[1]?.from).not.toEqual({ x: 300, y: 200 });
	});

	it("draws nothing without the real input path, so tests and other platforms stay quiet", async () => {
		const input = new AppInput(async () => ({ stdout: "" }), "darwin");
		await input.click(1, 1);
		input.showTyping();
		input.hidePointer();
	});

	it("never draws the pointer into a window capture: it is a separate click-through window", () => {
		const source = readFileSync(
			new URL("../src/screen-tool.ts", import.meta.url),
			"utf8",
		);
		expect(source).toContain("win.ignoresMouseEvents = true");
		expect(source).toContain("NSScreenSaverWindowLevel");
		expect(source).toContain("NSWindowCollectionBehaviorFullScreenAuxiliary");
	});
});

describe("the daemon's app control", () => {
	const make = (secret = false) => {
		const calls: string[] = [];
		const input = new AppInput(async () => ({ stdout: "" }), "darwin");
		input.checkAccess = async () => undefined;
		input.activate = async () => undefined;
		input.frontmostPid = async () => 101;
		input.focusIsSecret = async () => secret;
		input.click = async (x, y) => void calls.push(`click ${x},${y}`);
		input.scroll = async () => void calls.push("scroll");
		input.type = async (t) => void calls.push(`type ${t}`);
		input.key = async (c) => void calls.push(`key ${c}`);
		return { input, calls };
	};
	const cap = { tool: "screen", action: "capture", windowId: 1 };
	const click = {
		tool: "appInput",
		action: "click",
		windowId: 1,
		x: 800,
		y: 600,
	};
	const on = () => {
		process.env.HITCHQUILL_APP_INPUT = "on";
		return () => {
			process.env.HITCHQUILL_APP_INPUT = undefined as unknown as string;
			delete process.env.HITCHQUILL_APP_INPUT;
		};
	};

	it("needs a screenshot of the window first, and asks nothing before that", async () => {
		const off = on();
		const { input, calls } = make();
		const out = await runScreens(
			fakeScreen([win(1, "Notes", "Todo")]).tool,
			[click],
			"unrestricted",
			"approve",
			input,
		);
		off();
		expect(out.results[0]).toMatch(/Capture this window/);
		expect(out.approvals).toHaveLength(0);
		expect(calls).toEqual([]);
	});

	it("asks once per app (even unrestricted), then clicks where the screenshot says", async () => {
		const off = on();
		const { input, calls } = make();
		const out = await runScreens(
			fakeScreen([win(1, "Notes", "Todo")]).tool,
			[cap, click, click],
			"unrestricted",
			"approve",
			input,
		);
		off();
		const reasons = out.approvals.map((a) => String(a.reason));
		expect(reasons).toHaveLength(2);
		expect(reasons[1]).toContain("control Notes");
		// Neither is the browser, whatever effect the approval is filed under.
		expect(out.approvals.map((a) => a.subject)).toEqual([
			"app-view",
			"app-control",
		]);
		expect(calls).toEqual(["click 400,300", "click 400,300"]);
		expect(out.results[1]).toMatch(/Clicked/);
	});

	it("lets control of an app cover its screenshots, as its prompt says", async () => {
		const off = on();
		const { input } = make();
		const screen = fakeScreen([win(1, "Notes", "Todo")]);
		const out = await runScreens(
			screen.tool,
			[cap, click, cap, cap],
			"unrestricted",
			"approve",
			input,
		);
		off();
		// One for the first screenshot, one for control; the two after are covered.
		// It was four: every screenshot asked again.
		const reasons = out.approvals.map((a) => String(a.reason));
		expect(reasons).toHaveLength(2);
		expect(reasons[0]).toContain("screenshots of Notes");
		expect(reasons[1]).toContain("control Notes");
		// Three screenshots, and the click's own picture of the result.
		expect(screen.captures()).toBe(4);
	});

	it("tells the chat control began with a notice it can put a Stop button on", async () => {
		const off = on();
		const { input } = make();
		const out = await runScreens(
			fakeScreen([win(1, "Notes", "Todo")]).tool,
			[cap, click],
			"unrestricted",
			"approve",
			input,
		);
		off();
		const control = out.notices.filter(
			(notice) => notice.kind === "app_control",
		);
		expect(control).toHaveLength(1);
		expect(control[0]).toMatchObject({
			level: "warning",
			message: "HitchQuill is controlling Notes.",
		});
		// Control no longer posts a macOS notification: through osascript it could
		// only appear as "Script Editor" and open Script Editor when clicked.
		expect("notify" in input).toBe(false);
	});

	it("says so when HitchQuill's own window is on top, and points to a way that needs no window", async () => {
		const off = on();
		const { input, calls } = make();
		const cover = win(9, "HitchQuill Code", "Improve Dashboard");
		const screen = fakeScreen([cover, win(1, "Notes", "Todo")]);
		cover.bounds = { x: 0, y: 0, width: 10, height: 10 };
		const out = await runScreens(
			screen.tool,
			[cap, { ...click, x: 2, y: 2 }],
			"unrestricted",
			"approve",
			input,
		);
		off();
		expect(out.results[1]).toMatch(
			/HitchQuill's own window is on top of Notes/,
		);
		expect(out.results[1]).toMatch(/browser tool's path/);
		expect(calls).toEqual([]);
	});

	it("does nothing when the person says no", async () => {
		const off = on();
		const { input, calls } = make();
		const screen = fakeScreen([win(1, "Notes", "Todo")]);
		// Approve the capture, deny the control: decide per request.
		const out = await runScreens(
			screen.tool,
			[cap, click],
			"review",
			"deny",
			input,
		);
		off();
		expect(calls).toEqual([]);
		expect(out.results[1]).toMatch(/not allowed|Capture this window/);
	});

	it("never controls a terminal or password manager", async () => {
		const off = on();
		for (const app of ["Terminal", "1Password"]) {
			const { input, calls } = make();
			const out = await runScreens(
				fakeScreen([win(1, app, "x")]).tool,
				[click],
				"unrestricted",
				"approve",
				input,
			);
			expect(out.results[0]).toMatch(/will not click or type/);
			expect(calls).toEqual([]);
		}
		off();
	});

	it("does not click through another window that covers the spot", async () => {
		const off = on();
		const { input, calls } = make();
		const cover = win(9, "Mail", "Inbox");
		const windows = [cover, win(1, "Notes", "Todo")];
		const screen = fakeScreen(windows);
		cover.bounds = { x: 0, y: 0, width: 10, height: 10 };
		const out = await runScreens(
			screen.tool,
			[cap, { ...click, x: 2, y: 2 }],
			"unrestricted",
			"approve",
			input,
		);
		off();
		expect(out.results[1]).toMatch(/Mail is covering/);
		expect(calls).toEqual([]);
	});

	it("refuses when the window moved since the screenshot", async () => {
		const off = on();
		const { input, calls } = make();
		const screen = fakeScreen([win(1, "Notes", "Todo")]);
		let moved = false;
		const list = screen.tool.windows.bind(screen.tool);
		screen.tool.windows = async () =>
			(await list()).map((w) => ({
				...w,
				bounds: { ...w.bounds, x: moved ? 300 : 0 },
			}));
		const capture = screen.tool.capture.bind(screen.tool);
		screen.tool.capture = async (target) => {
			const shot = await capture(target);
			moved = true;
			return shot;
		};
		const out = await runScreens(
			screen.tool,
			[cap, click],
			"unrestricted",
			"approve",
			input,
		);
		off();
		expect(out.results[1]).toMatch(/moved or resized/);
		expect(calls).toEqual([]);
	});

	it("will not type into a password field or press risky keys", async () => {
		const off = on();
		const secret = make(true);
		const out = await runScreens(
			fakeScreen([win(1, "Notes", "Todo")]).tool,
			[cap, { tool: "appInput", action: "type", windowId: 1, text: "hunter2" }],
			"unrestricted",
			"approve",
			secret.input,
		);
		expect(out.results[1]).toMatch(/password field/);
		expect(secret.calls).toEqual([]);
		const plain = make(false);
		const out2 = await runScreens(
			fakeScreen([win(1, "Notes", "Todo")]).tool,
			[
				cap,
				{ tool: "appInput", action: "key", windowId: 1, key: "cmd+q" },
				{ tool: "appInput", action: "type", windowId: 1, text: "hello" },
			],
			"unrestricted",
			"approve",
			plain.input,
		);
		off();
		expect(out2.results[1]).toMatch(/not allowed/);
		expect(plain.calls).toEqual(["type hello"]);
	});

	it("is only offered to the model when the host turns it on", () => {
		const prompt = {
			sessionId: "s",
			prompt: "x",
			context: [],
			images: [],
			criteria: [],
			maxFixIterations: 0,
			permissionMode: "review",
		} as unknown as PromptParams;
		// Asks which tools exist, so the full toolset (the lean one lists a core
		// set and reaches the rest through call_tool).
		process.env.HITCHQUILL_TOOLSET = "full";
		const has = () =>
			toolsForPrompt(prompt).some((t) => t.function.name === "app_input");
		delete process.env.HITCHQUILL_APP_INPUT;
		expect(has()).toBe(false);
		process.env.HITCHQUILL_APP_INPUT = "on";
		expect(has()).toBe(process.platform === "darwin");
		expect(
			toolsForPrompt({
				...prompt,
				sessionId: "subagent:x",
			} as PromptParams).some((t) => t.function.name === "app_input"),
		).toBe(false);
		delete process.env.HITCHQUILL_APP_INPUT;
		delete process.env.HITCHQUILL_TOOLSET;
	});

	it("is switched off unless the host turns it on", async () => {
		delete process.env.HITCHQUILL_APP_INPUT;
		const { input, calls } = make();
		const out = await runScreens(
			fakeScreen([win(1, "Notes", "Todo")]).tool,
			[cap, click],
			"unrestricted",
			"approve",
			input,
		);
		expect(out.results[1]).toMatch(/turned off/);
		expect(calls).toEqual([]);
	});
});

describe("the screen and app tools point to the browser's path for a page the agent built", () => {
	it("says so in each description, and that screenshots are asked once per app", async () => {
		const { readFileSync } = await import("node:fs");
		const source = readFileSync(
			new URL("../src/provider.ts", import.meta.url),
			"utf8",
		);
		expect(source).toContain(
			"for a page you built, use the browser tool's path instead",
		);
		expect(source).toContain(
			"not for a page you built: open that with the browser tool's path",
		);
		expect(source).toContain(
			"later screenshots of that app in the same task are not asked about again",
		);
		expect(source).not.toContain("The person is asked first every time");
	});
});

describe("existing browser sessions through the existing tools", () => {
	beforeEach(() => {
		process.env.HITCHQUILL_APP_INPUT = "on";
	});
	afterEach(() => {
		delete process.env.HITCHQUILL_APP_INPUT;
	});

	function fixture() {
		const window = win(1, "Google Chrome", "Team dashboard");
		const windows = [window];
		const screen = fakeScreen(windows);
		const tabs: ExistingTab[] = [
			{
				browser: "chrome",
				id: "10:20",
				windowId: 10,
				index: 1,
				title: "Team dashboard",
				url: "https://work.example/team",
				active: true,
				mode: "normal",
				pid: window.pid,
				bounds: window.bounds,
			},
		];
		const calls: string[] = [];
		const browser = new ExistingBrowser(undefined, "darwin");
		browser.tabs = async () => {
			calls.push("tabs");
			return tabs.map((t) => ({ ...t }));
		};
		browser.tab = async (ref) => {
			const t = tabs.find((t) => t.id === ref.id);
			return t ? { ...t } : undefined;
		};
		browser.select = async (_tab, raise = true) => {
			calls.push(raise ? "select" : "select quietly");
		};
		// Page scripts are off unless a test turns them on, as in a fresh Chrome.
		browser.inPage = async () => {
			calls.push("inPage");
			throw new InTabOff("chrome");
		};
		const input = new AppInput();
		input.checkAccess = async () => {
			calls.push("access");
		};
		input.activate = async () => {};
		input.focusWindow = async () => {
			calls.push("focus");
		};
		input.frontmostPid = async () => window.pid;
		input.focusIsSecret = async () => false;
		input.windowHasSecretFields = async () => false;
		input.focusedValue = async () => "";
		input.read = async () => "AXHeading | Team dashboard";
		input.click = async (x, y) => {
			calls.push(`click ${x},${y}`);
		};
		input.type = async (text) => {
			calls.push(`type ${text}`);
		};
		return {
			screen,
			browser,
			input,
			calls,
			tabs,
			window,
			windows,
		};
	}
	const list = { tool: "browser", action: "tabs", browser: "chrome" };
	const select = {
		tool: "browser",
		action: "select",
		browser: "chrome",
		tabId: "10:20",
	};

	it("lists and selects a signed-in tab, reuses screenshot coordinates and reads UI, then detaches without closing tabs", async () => {
		const f = fixture();
		const out = await runScreens(
			f.screen.tool,
			[
				list,
				select,
				{ tool: "browser", action: "click", x: 800, y: 600 },
				{ tool: "browser", action: "read" },
				{ tool: "browser", action: "close" },
			],
			"unrestricted",
			"approve",
			f.input,
			f.browser,
		);
		expect(JSON.parse(out.results[0] ?? "{}").tabs[0]).toMatchObject({
			browser: "chrome",
			tabId: "10:20",
		});
		expect(out.results[1]).toContain("Screenshot");
		expect(out.results[3]).toContain("AXHeading | Team dashboard");
		expect(out.results[4]).toContain("remain open");
		expect(f.calls).toContain("click 400,300");
		expect(f.calls.filter((c) => c === "select")).toHaveLength(1);
		expect(f.screen.captures()).toBe(3);
		// Inventory, then one prompt for the site and the app's control;
		// screenshots are covered.
		expect(out.approvals).toHaveLength(2);
		// Listing tabs is titled for what it is, not as a screenshot.
		expect(out.approvals[0]).toMatchObject({ subject: "browser-tabs" });
		expect(out.approvals[1]).toMatchObject({ subject: "app-control" });
		expect(String(out.approvals[1]?.reason)).toContain("work.example");
	});

	it("keeps the time chosen on an approval for that chat only", async () => {
		const f = fixture();
		const out = await runScreens(
			f.screen.tool,
			[list, select],
			"unrestricted",
			(e) =>
				// Choose 90 minutes on the first approval of the chat.
				e.subject === "browser-tabs"
					? { approve: true, grantMinutes: 90 }
					: "approve",
			f.input,
			f.browser,
		);
		// The tab list asked with this chat's time (the default), then the
		// control prompt named the 90 minutes chosen before it.
		expect(out.approvals[0]).toMatchObject({ grantMinutes: 30 });
		expect(out.approvals[1]).toMatchObject({ grantMinutes: 90 });
		expect(String(out.approvals[1]?.reason)).toContain("90 minutes");
		// Another chat starts from the default again.
		const f2 = fixture();
		const other = await runScreens(
			f2.screen.tool,
			[list, select],
			"unrestricted",
			"approve",
			f2.input,
			f2.browser,
		);
		expect(other.approvals[1]).toMatchObject({ grantMinutes: 30 });
		expect(String(other.approvals[1]?.reason)).toContain("30 minutes");
	});

	it("ignores a time sent with a denial", async () => {
		const f = fixture();
		const out = await runScreens(
			f.screen.tool,
			[list, list],
			"unrestricted",
			"deny",
			f.input,
			f.browser,
		);
		expect(out.approvals.every((e) => e.grantMinutes === 30)).toBe(true);
	});

	it("names the grant time the person set, not a fixed 30 minutes", async () => {
		process.env.HITCHQUILL_APP_GRANT_MINUTES = "90";
		try {
			const f = fixture();
			const out = await runScreens(
				f.screen.tool,
				[list, select],
				"unrestricted",
				"approve",
				f.input,
				f.browser,
			);
			const control = String(out.approvals[1]?.reason);
			expect(control).toContain("90 minutes");
			expect(control).not.toContain("30 minutes");
		} finally {
			delete process.env.HITCHQUILL_APP_GRANT_MINUTES;
		}
	});

	it("keeps the tab and control approvals when a reply fails, for the next reply", async () => {
		const f = fixture();
		const out = await runScreens(
			f.screen.tool,
			[list, select],
			"unrestricted",
			"approve",
			f.input,
			f.browser,
			[list, select],
		);
		// Asked once in the reply that failed, never again in the next one.
		expect(out.approvals).toHaveLength(2);
		expect(out.results).toHaveLength(4);
	});

	it("does not read browser metadata when inventory approval is denied", async () => {
		const f = fixture();
		const out = await runScreens(
			f.screen.tool,
			[list],
			"unrestricted",
			"deny",
			f.input,
			f.browser,
		);
		expect(out.results[0]).toContain("not allowed");
		expect(f.calls).toEqual([]);
	});

	it("never selects a tab that was not in the approved inventory", async () => {
		const f = fixture();
		const out = await runScreens(
			f.screen.tool,
			[select],
			"unrestricted",
			"approve",
			f.input,
			f.browser,
		);
		expect(out.results[0]).toContain("Unknown tab");
		expect(f.calls).toEqual([]);
	});

	it("stops if another tab becomes active", async () => {
		const f = fixture();
		const out = await runScreens(
			f.screen.tool,
			[
				list,
				select,
				{
					before: () => {
						f.tabs[0].active = false;
					},
					tool: "browser",
					action: "click",
					x: 800,
					y: 600,
				},
			],
			"unrestricted",
			"approve",
			f.input,
			f.browser,
		);
		expect(out.results.at(-1)).toContain("Another tab is active");
		expect(f.calls.some((c) => c.startsWith("click"))).toBe(false);
	});

	it("does not select a tab when control is switched off", async () => {
		delete process.env.HITCHQUILL_APP_INPUT;
		const f = fixture();
		const out = await runScreens(
			f.screen.tool,
			[list, select],
			"unrestricted",
			"approve",
			f.input,
			f.browser,
		);
		expect(out.results[1]).toContain("turned off");
		expect(f.calls).not.toContain("select");
	});

	it("requires a new screenshot after the selected tab navigates outside the interaction", async () => {
		const f = fixture();
		const out = await runScreens(
			f.screen.tool,
			[
				list,
				select,
				{
					before: () => {
						f.tabs[0].url = "https://work.example/other";
					},
					tool: "browser",
					action: "click",
					x: 800,
					y: 600,
				},
				{ tool: "browser", action: "screenshot" },
				{ tool: "browser", action: "click", x: 800, y: 600 },
			],
			"review",
			"approve",
			f.input,
			f.browser,
		);
		expect(out.results[2]).toContain("navigated since its last screenshot");
		expect(f.calls.filter((c) => c.startsWith("click"))).toHaveLength(1);
	});

	it("redacts every query, fragment and userinfo, and omits auth flows even with an ordinary title", async () => {
		const f = fixture();
		f.tabs[0].url =
			"https://work.example/reports?filter=opaque-query#opaque-fragment";
		f.tabs[0].title = f.tabs[0].url;
		f.tabs.push({
			...f.tabs[0],
			id: "10:21",
			title: "Welcome",
			url: "https://bank.example/login",
		});
		f.tabs.push({
			...f.tabs[0],
			id: "10:22",
			title: "Continue",
			url: "https://bank.example/?code=opaque-code",
		});
		f.tabs.push({
			...f.tabs[0],
			id: "10:23",
			title: "Docs",
			url: "https://user:opaque-password@work.example/docs",
		});
		const out = await runScreens(
			f.screen.tool,
			[list],
			"review",
			"approve",
			f.input,
			f.browser,
		);
		const shown = JSON.parse(out.results[0]);
		expect(shown.tabs).toHaveLength(1);
		expect(shown.tabs[0].url).toBe("https://work.example/reports");
		expect(out.results[0]).not.toMatch(/opaque-|user:/);
	});

	it.each(["review", "unrestricted", "bypass"])(
		"site selection can be denied in %s mode",
		async (mode) => {
			const f = fixture();
			const out = await runScreens(
				f.screen.tool,
				[list, select],
				mode,
				// The site and the app's control are one prompt now.
				(e) => (e.subject === "app-control" ? "deny" : "approve"),
				f.input,
				f.browser,
			);
			expect(out.results[1]).toContain("not allowed");
			expect(f.calls).not.toContain("select");
			expect(f.screen.captures()).toBe(0);
		},
	);

	it("asks before exposing an internal host reached from a public page, including screenshot rebaselining", async () => {
		const f = fixture();
		const out = await runScreens(
			f.screen.tool,
			[
				list,
				select,
				{
					before: () => {
						f.tabs[0].url = "http://10.0.0.1/dashboard";
					},
					tool: "browser",
					action: "screenshot",
				},
			],
			"bypass",
			(e) =>
				String(e.reason).includes("internal address") ? "deny" : "approve",
			f.input,
			f.browser,
		);
		expect(out.results[2]).toContain("not allowed");
		expect(
			out.approvals.some((e) =>
				String(e.reason).includes("read public web pages"),
			),
		).toBe(true);
		expect(f.screen.captures()).toBe(1);
	});

	it("asks about a public destination after an internal read", async () => {
		const f = fixture();
		f.tabs[0].url = "http://10.0.0.1/dashboard";
		const out = await runScreens(
			f.screen.tool,
			[
				list,
				select,
				{
					before: () => {
						f.tabs[0].url = "https://outside.example/home";
					},
					tool: "browser",
					action: "screenshot",
				},
			],
			"unrestricted",
			(e) =>
				String(e.reason).includes("has read internal pages")
					? "deny"
					: "approve",
			f.input,
			f.browser,
		);
		expect(out.results[2]).toContain("not allowed");
		expect(f.screen.captures()).toBe(1);
	});

	it("blocks metadata after navigation before the automatic screenshot", async () => {
		const f = fixture();
		f.input.click = async () => {
			f.tabs[0].url = "http://169.254.169.254/latest/meta-data";
		};
		const out = await runScreens(
			f.screen.tool,
			[list, select, { tool: "browser", action: "click", x: 800, y: 600 }],
			"unrestricted",
			"approve",
			f.input,
			f.browser,
		);
		expect(out.results[2]).toMatch(/metadata/i);
		expect(f.screen.captures()).toBe(1);
	});

	it("does not return read text if navigation crosses to a denied site during the read", async () => {
		const f = fixture();
		f.input.read = async () => {
			f.tabs[0].url = "http://10.0.0.1/private";
			return "PRIVATE_READ_MUST_NOT_RETURN";
		};
		const out = await runScreens(
			f.screen.tool,
			[list, select, { tool: "browser", action: "read" }],
			"bypass",
			(e) =>
				String(e.reason).includes("internal address") ? "deny" : "approve",
			f.input,
			f.browser,
		);
		expect(out.results[2]).not.toContain("PRIVATE_READ_MUST_NOT_RETURN");
		expect(out.results[2]).toContain("not allowed");
		expect(f.screen.captures()).toBe(1);
	});

	it("rechecks tab identity after the user decides", async () => {
		const f = fixture();
		const out = await runScreens(
			f.screen.tool,
			[list, select],
			"review",
			(e) => {
				if (e.subject === "app-control")
					f.tabs[0].url = "https://different.example/";
				return "approve";
			},
			f.input,
			f.browser,
		);
		expect(out.results[1]).toContain("changed during approval");
		expect(f.screen.captures()).toBe(0);
	});

	it("refuses visible password forms on neutral URLs and titles", async () => {
		const f = fixture();
		f.input.windowHasSecretFields = async () => true;
		const out = await runScreens(
			f.screen.tool,
			[list, select],
			"review",
			"approve",
			f.input,
			f.browser,
		);
		expect(out.results[1]).toContain("password or secret field");
		expect(f.screen.captures()).toBe(0);
	});

	it("asks about an internal site once per chat, not before every action, even in bypass mode", async () => {
		const f = fixture();
		// A private-network address, like a dev server on the office network
		// (this computer's own address is not asked about at all).
		f.tabs[0].url = "http://10.20.30.40/dashboard";
		f.browser.inPage = async (_tab, command) => ({
			ok: true,
			did: `Did ${command.action}`,
		});
		const out = await runScreens(
			f.screen.tool,
			[
				list,
				select,
				{ tool: "browser", action: "screenshot" },
				{ tool: "browser", action: "click", x: 50, y: 60 },
				{ tool: "browser", action: "type", text: "hello" },
				{ tool: "browser", action: "screenshot" },
			],
			"bypass",
			"approve",
			f.input,
			f.browser,
		);
		expect(out.results[3]).toContain("Did click");
		expect(out.results[4]).toContain("Did type");
		expect(out.results[5]).toContain("Screenshot");
		expect(
			out.approvals.filter((e) =>
				String(e.reason).includes("internal address"),
			),
		).toHaveLength(1);
	});

	it("does not ask again to type an address on a site already allowed in this chat", async () => {
		const f = fixture();
		f.tabs[0].url = "http://10.20.30.40/dashboard";
		f.browser.inPage = async (_tab, command) => ({
			ok: true,
			did: `Did ${command.action}`,
		});
		const out = await runScreens(
			f.screen.tool,
			[
				list,
				select,
				{ tool: "browser", action: "screenshot" },
				{ tool: "browser", action: "type", text: "http://10.20.30.40/reports" },
				{ tool: "browser", action: "type", text: "http://10.20.30.40/reports" },
				{ tool: "browser", action: "type", text: "http://10.20.30.41/other" },
				{ tool: "browser", action: "type", text: "http://10.20.30.41/other" },
			],
			"bypass",
			"approve",
			f.input,
			f.browser,
		);
		for (const result of out.results.slice(3))
			expect(result).toContain("Did type");
		const navigation = out.approvals.filter((e) =>
			String(e.reason).includes("Navigate the existing browser to"),
		);
		// The site picked with the tab and the same host again: no questions. A
		// different internal host is asked about once, not on every address.
		expect(navigation.map((e) => String(e.reason))).toEqual([
			expect.stringContaining("10.20.30.41"),
		]);
	});

	it("clicks and types inside the tab while its window is covered, without the real mouse", async () => {
		const f = fixture();
		const page: string[] = [];
		f.browser.inPage = async (_tab, command) => {
			page.push(
				`${command.action}${command.x === undefined ? "" : ` ${command.x},${command.y}`}${command.text ? ` ${command.text}` : ""}`,
			);
			return {
				ok: true,
				did:
					command.action === "click"
						? 'Clicked textbox "Search reports"'
						: "Typed 5 characters",
			};
		};
		// HitchQuill's own window covers the whole browser window.
		f.windows.unshift({
			...f.window,
			id: 99,
			app: "HitchQuill",
			title: "HitchQuill",
			pid: 4242,
		});
		const out = await runScreens(
			f.screen.tool,
			[
				list,
				select,
				{ tool: "browser", action: "click", x: 50, y: 60 },
				{ tool: "browser", action: "type", text: "hello" },
			],
			"unrestricted",
			"approve",
			f.input,
			f.browser,
		);
		expect(out.results[2]).toContain('Clicked textbox "Search reports"');
		expect(out.results[2]).toContain("inside the tab");
		expect(out.results[3]).toContain("Typed 5 characters");
		// select checks the page can be driven before anything else.
		expect(page[0]).toBe("read");
		expect(page[1]).toMatch(/^click \d+,\d+$/);
		expect(page).toContain("type hello");
		expect(f.calls).toContain("select quietly");
		expect(
			f.calls.some((c) => c.startsWith("click") || c.startsWith("type")),
		).toBe(false);
	});

	it("navigates from inside the tab, asks about a new site and never uses the real keyboard", async () => {
		const f = fixture();
		const sent: Array<{ action: string; url?: string }> = [];
		f.browser.inPage = async (_tab, command) => {
			sent.push({ action: command.action, url: command.url });
			if (command.action === "navigate" && command.url)
				f.tabs[0].url = command.url;
			return { ok: true, did: `Did ${command.action}` };
		};
		const out = await runScreens(
			f.screen.tool,
			[
				list,
				select,
				{
					tool: "browser",
					action: "navigate",
					url: "https://other.example/reports?id=7",
				},
				{ tool: "browser", action: "navigate", url: "/inbox" },
			],
			"review",
			"approve",
			f.input,
			f.browser,
		);
		expect(out.results[2]).toContain("Did navigate");
		expect(out.results[3]).toContain("Did navigate");
		expect(sent.filter((c) => c.action === "navigate")).toEqual([
			{ action: "navigate", url: "https://other.example/reports?id=7" },
			{ action: "navigate", url: "https://other.example/inbox" },
		]);
		expect(
			out.approvals.some((e) =>
				String(e.reason).includes(
					"Navigate the existing browser to other.example",
				),
			),
		).toBe(true);
		expect(f.calls.some((c) => /^(type|click|focus)/.test(c))).toBe(false);
		expect(f.calls.filter((c) => c === "select")).toHaveLength(0);
	});

	it("asks before navigating to an internal address and does not navigate when it is refused", async () => {
		const f = fixture();
		const sent: string[] = [];
		f.browser.inPage = async (_tab, command) => {
			sent.push(command.action);
			return { ok: true, did: `Did ${command.action}` };
		};
		const asked: string[] = [];
		const out = await runScreens(
			f.screen.tool,
			[
				list,
				select,
				{
					tool: "browser",
					action: "navigate",
					url: "http://10.20.30.40/admin",
				},
			],
			"bypass",
			(event) => {
				const reason = String(event.reason ?? "");
				asked.push(reason);
				return reason.includes("10.20.30.40") ? "deny" : "approve";
			},
			f.input,
			f.browser,
		);
		expect(asked.some((r) => r.includes("10.20.30.40"))).toBe(true);
		expect(out.results[2]).toMatch(/not allowed|denied|declined/i);
		expect(sent).not.toContain("navigate");
		expect(f.calls.some((c) => /^(type|click)/.test(c))).toBe(false);
	});

	it("never navigates to a cloud metadata address, or with a non-web scheme", async () => {
		const f = fixture();
		const sent: string[] = [];
		f.browser.inPage = async (_tab, command) => {
			sent.push(command.action);
			return { ok: true, did: "ok" };
		};
		const out = await runScreens(
			f.screen.tool,
			[
				list,
				select,
				{
					tool: "browser",
					action: "navigate",
					url: "http://169.254.169.254/latest/meta-data",
				},
				{ tool: "browser", action: "navigate", url: "javascript:alert(1)" },
				{ tool: "browser", action: "navigate" },
			],
			"bypass",
			"approve",
			f.input,
			f.browser,
		);
		expect(out.results[2]).toMatch(/metadata/);
		expect(out.results[3]).toMatch(/only http and https/);
		expect(out.results[4]).toMatch(/needs a url/);
		expect(sent).not.toContain("navigate");
	});

	it("does not fall back to the address bar when page scripts are off", async () => {
		const f = fixture();
		const out = await runScreens(
			f.screen.tool,
			[
				list,
				select,
				{ tool: "browser", action: "navigate", url: "https://other.example/" },
			],
			"unrestricted",
			"approve",
			f.input,
			f.browser,
		);
		expect(out.results[2]).toMatch(/Allow JavaScript from Apple Events/);
		expect(f.calls.some((c) => /^(type|focus|click)/.test(c))).toBe(false);
		// Only the select raised the browser; navigate did not.
		expect(f.calls.filter((c) => c === "select")).toHaveLength(1);
		// Select itself says why the browser had to come forward.
		expect(out.results[1]).toMatch(/Allow JavaScript from Apple Events/);
	});

	it("lists the page's links and buttons on read: public and same-site addresses only, none from secret fields", async () => {
		const f = fixture();
		f.browser.inPage = async (_tab, command) =>
			command.action === "read"
				? {
						ok: true,
						did: "Read the page",
						text: "# Team dashboard\nWelcome",
						targets: [
							{
								kind: "link",
								name: "Reports",
								href: "https://work.example/reports",
							},
							{ kind: "link", name: "Docs", href: "https://8.8.8.8/docs" },
							{ kind: "link", name: "Wiki", href: "http://10.1.2.3/wiki" },
							{ kind: "button", name: "Export" },
						],
					}
				: { ok: true, did: `Did ${command.action}` };
		const out = await runScreens(
			f.screen.tool,
			[list, select, { tool: "browser", action: "read" }],
			"unrestricted",
			"approve",
			f.input,
			f.browser,
		);
		const read = out.results[2] ?? "";
		expect(read).toContain('- "Reports" -> https://work.example/reports');
		expect(read).toContain('- "Docs" -> https://8.8.8.8/docs');
		expect(read).toContain('- "Wiki"');
		expect(read).not.toContain("10.1.2.3");
		expect(read).toContain('- "Export"');
	});

	it("says how to turn on in-tab control when HitchQuill covers the tab and page scripts are off", async () => {
		const f = fixture();
		f.windows.unshift({
			...f.window,
			id: 99,
			app: "HitchQuill",
			title: "HitchQuill",
			pid: 4242,
		});
		const out = await runScreens(
			f.screen.tool,
			[list, select, { tool: "browser", action: "click", x: 50, y: 60 }],
			"unrestricted",
			"approve",
			f.input,
			f.browser,
		);
		expect(out.results[2]).toMatch(/HitchQuill's own window is on top/);
		expect(out.results[2]).toMatch(/Allow JavaScript from Apple Events/);
	});

	it("blocks input when a password form appears after the last screenshot", async () => {
		const f = fixture();
		const out = await runScreens(
			f.screen.tool,
			[
				list,
				select,
				{
					before: () => {
						f.input.windowHasSecretFields = async () => true;
					},
					tool: "browser",
					action: "click",
					x: 800,
					y: 600,
				},
			],
			"review",
			"approve",
			f.input,
			f.browser,
		);
		expect(out.results[2]).toContain("password or secret field");
		expect(f.calls.some((c) => c.startsWith("click"))).toBe(false);
		expect(f.screen.captures()).toBe(1);
	});

	it("does not rescan the tab inventory around actions", async () => {
		const f = fixture();
		await runScreens(
			f.screen.tool,
			[list, select, { tool: "browser", action: "screenshot" }],
			"review",
			"approve",
			f.input,
			f.browser,
		);
		expect(f.calls.filter((c) => c === "tabs")).toHaveLength(1);
	});

	it("rejects direct screen/app input on browser windows", async () => {
		const f = fixture();
		const out = await runScreens(
			f.screen.tool,
			[
				{ tool: "screen", action: "capture", windowId: 1 },
				{ tool: "appInput", action: "focus", windowId: 1 },
			],
			"bypass",
			"approve",
			f.input,
			f.browser,
		);
		expect(out.results.every((r) => r.includes("browser tabs/select"))).toBe(
			true,
		);
		expect(f.screen.captures()).toBe(0);
	});

	it("preflights metadata address-bar input before it is typed", async () => {
		const f = fixture();
		const out = await runScreens(
			f.screen.tool,
			[
				list,
				select,
				{
					tool: "browser",
					action: "type",
					text: "http://169.254.169.254/latest/meta-data",
				},
			],
			"bypass",
			"approve",
			f.input,
			f.browser,
		);
		expect(out.results[2]).toMatch(/metadata/);
		expect(f.calls.some((c) => c.startsWith("type"))).toBe(false);
	});

	it("focuses and reads an app window without requiring an earlier screenshot", async () => {
		const f = fixture();
		f.window.app = "Notes";
		const out = await runScreens(
			f.screen.tool,
			[
				{ tool: "appInput", action: "focus", windowId: 1 },
				{ tool: "appInput", action: "read", windowId: 1 },
			],
			"review",
			"approve",
			f.input,
		);
		expect(out.results[0]).toContain("Focused Notes");
		expect(out.results[1]).toContain("AXHeading | Team dashboard");
		expect(out.approvals).toHaveLength(1);
		expect(f.screen.captures()).toBe(2);
	});

	it("refuses to type into another window of the same application", async () => {
		const f = fixture();
		f.window.app = "Notes";
		const other = { ...f.window, id: 2, title: "Other window" };
		f.screen.tool.windows = async () => [other, f.window];
		const out = await runScreens(
			f.screen.tool,
			[
				{ tool: "screen", action: "capture", windowId: 1 },
				{ tool: "appInput", action: "type", windowId: 1, text: "hello" },
			],
			"review",
			"approve",
			f.input,
		);
		expect(out.results[1]).toContain("Another window");
		expect(f.calls).not.toContain("type hello");
	});
});

describe("Accessibility errors", () => {
	const failing = (message: string) =>
		new AppInput(async () => {
			throw new Error(message);
		}, "darwin");

	it("says Accessibility is off when macOS says so", async () => {
		for (const message of [
			"System Events got an error: osascript is not allowed assistive access. (-25211)",
			"System Events got an error: osascript is not allowed to send keystrokes. (1002)",
		])
			await expect(failing(message).frontmostPid()).rejects.toThrow(
				/not allowed to control other apps/,
			);
	});

	it("does not call a missing window a missing permission", async () => {
		await expect(
			failing(
				"System Events got an error: Invalid index. (-1719)",
			).frontmostPid(),
		).rejects.toThrow(/Invalid index/);
	});
});
