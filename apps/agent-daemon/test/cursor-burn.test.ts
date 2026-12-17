import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	burnCursorIntoVideo,
	CURSOR_BURN_SOURCE,
	type CursorBurnExec,
	prepareCursorBurn,
} from "../src/cursor-burn.js";

const cache = () => mkdtemp(join(tmpdir(), "hitchquill-cursor-test-"));

/** A fake toolchain: "swiftc" writes the helper, and the helper writes its
 * output file, so nothing is really compiled. */
const toolchain = () => {
	const calls: Array<{ file: string; args: string[] }> = [];
	const configs: Array<Record<string, unknown>> = [];
	const exec: CursorBurnExec = async (file, args) => {
		calls.push({ file, args });
		if (file === "swiftc") {
			await writeFile(args[args.indexOf("-o") + 1] as string, "#!/bin/sh\n");
			return;
		}
		// The helper: in.mov out.mov events.json
		configs.push(JSON.parse(await readFile(args[2] as string, "utf8")));
		await writeFile(
			args[1] as string,
			`${await readFile(args[0] as string)}+CURSOR`,
		);
	};
	return { exec, calls, configs };
};

describe("drawing the agent's cursor into a recording", () => {
	it("compiles the helper once and keeps it, even for two recordings at the same time", async () => {
		const dir = await cache();
		const t = toolchain();
		const [a, b] = await Promise.all([
			prepareCursorBurn({ exec: t.exec, cacheDir: dir, platform: "darwin" }),
			prepareCursorBurn({ exec: t.exec, cacheDir: dir, platform: "darwin" }),
		]);
		expect(a).toBeDefined();
		expect(b).toBe(a);
		expect((await stat(a as string)).mode & 0o111).not.toBe(0);
		await prepareCursorBurn({
			exec: t.exec,
			cacheDir: dir,
			platform: "darwin",
		});
		expect(t.calls.filter((c) => c.file === "swiftc")).toHaveLength(1);
	});

	it("gives up quietly when there is no Swift compiler, and tries again next time", async () => {
		const dir = await cache();
		const missing: CursorBurnExec = async () => {
			throw new Error("swiftc: command not found");
		};
		expect(
			await prepareCursorBurn({
				exec: missing,
				cacheDir: dir,
				platform: "darwin",
			}),
		).toBeUndefined();
		const t = toolchain();
		expect(
			await prepareCursorBurn({
				exec: t.exec,
				cacheDir: dir,
				platform: "darwin",
			}),
		).toBeDefined();
	});

	it("does nothing off a Mac", async () => {
		expect(
			await prepareCursorBurn({ cacheDir: await cache(), platform: "linux" }),
		).toBeUndefined();
	});

	it("hands the helper the window size, the clock and the pointer's path, and returns the new video", async () => {
		const t = toolchain();
		const events = [
			{ t: 1.2, x: 40, y: 50, kind: "click" as const },
			{ t: 2.5, x: 60, y: 80, kind: "scroll" as const },
		];
		const out = await burnCursorIntoVideo(
			Buffer.from("VIDEO"),
			{ window: { width: 800, height: 600 }, events, wallSeconds: 4 },
			{ exec: t.exec, cacheDir: await cache(), platform: "darwin" },
		);
		expect(out?.toString()).toBe("VIDEO+CURSOR");
		expect(t.configs[0]).toEqual({
			winW: 800,
			winH: 600,
			wall: 4,
			events,
		});
	});

	it("keeps the original video when there is nothing to draw or the export fails", async () => {
		const t = toolchain();
		const options = {
			exec: t.exec,
			cacheDir: await cache(),
			platform: "darwin",
		};
		expect(
			await burnCursorIntoVideo(
				Buffer.from("V"),
				{ window: { width: 800, height: 600 }, events: [], wallSeconds: 1 },
				options,
			),
		).toBeUndefined();
		const broken: CursorBurnExec = async (file, args) => {
			if (file === "swiftc") return t.exec(file, args);
			throw new Error("export failed");
		};
		expect(
			await burnCursorIntoVideo(
				Buffer.from("V"),
				{
					window: { width: 800, height: 600 },
					events: [{ t: 1, x: 1, y: 1, kind: "click" }],
					wallSeconds: 2,
				},
				{ ...options, exec: broken },
			),
		).toBeUndefined();
	});

	it("draws the same arrow and ring as the one on screen, and only into the video", () => {
		expect(CURSOR_BURN_SOURCE).toContain("AVVideoCompositionCoreAnimationTool");
		// Same blue and the same ring size as the on-screen pointer.
		expect(CURSOR_BURN_SOURCE).toContain("srgbRed: 0.42, green: 0.45, blue: 1");
		expect(CURSOR_BURN_SOURCE).toContain("let r = 15 * s");
	});
});

describe("the full-resolution window recorder", () => {
	it("is built with the same cache as the other helpers, and records through ScreenCaptureKit", async () => {
		const { prepareWindowRecorder, WINDOW_RECORDER_SOURCE } = await import(
			"../src/window-recorder.js"
		);
		const t = toolchain();
		const path = await prepareWindowRecorder({
			exec: t.exec,
			cacheDir: await cache(),
			platform: "darwin",
		});
		expect(path).toMatch(/window-recorder-/);
		expect(t.calls[0]?.args).toContain("-swift-version");
		expect(WINDOW_RECORDER_SOURCE).toContain("SCContentFilter");
		// The window's own pixel size, not a reduced one, and a bitrate for text.
		expect(WINDOW_RECORDER_SOURCE).toContain("pointPixelScale");
		expect(WINDOW_RECORDER_SOURCE).toContain("AVVideoAverageBitRateKey");
	});
});
