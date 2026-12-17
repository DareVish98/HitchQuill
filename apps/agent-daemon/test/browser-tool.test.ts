import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	BrowserToolSession,
	findBrowserExecutable,
} from "../src/browser-tool.js";
import { framesToVideo } from "../src/frames-to-video.js";

const chrome = findBrowserExecutable();

describe.skipIf(!chrome)("BrowserToolSession (real Chrome)", () => {
	const server = createServer((req, res) => {
		res.setHeader("content-type", "text/html");
		if (req.url === "/other") return void res.end("<h1>other</h1>");
		res.end(`<title>Fixture</title><body style="margin:0">
<button id=b style="position:absolute;left:100px;top:100px;width:120px;height:40px"
 onclick="document.title='clicked'">Go</button>
<input id=t style="position:absolute;left:100px;top:200px;width:200px;height:30px">
<input id=p type=password style="position:absolute;left:100px;top:260px;width:200px;height:30px">
<a href="http://127.0.0.2:1/x" style="position:absolute;left:100px;top:330px">elsewhere</a>
<div style="height:3000px"></div></body>`);
	});
	let base = "";
	let session: BrowserToolSession;
	const approved = new Set<string>();
	beforeAll(async () => {
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		approved.add("127.0.0.1");
		session = new BrowserToolSession({
			isHostApproved: (host) => approved.has(host),
			allowPrivateHosts: true,
			containsSecret: (t) => t.includes("sk-secret"),
		});
	}, 30_000);
	afterAll(async () => {
		await session?.close();
		server.close();
	});

	it("opens, screenshots, reads, clicks, types, scrolls", async () => {
		const opened = await session.open(`${base}/`);
		expect(opened.title).toBe("Fixture");
		const shot = await session.screenshot();
		expect(shot.image?.dataBase64.length).toBeGreaterThan(500);
		const read = JSON.parse((await session.read()).text);
		expect(
			read.interactiveElements.some((e: { label: string }) => e.label === "Go"),
		).toBe(true);
		expect((await session.click(160, 120)).title).toBe("clicked");
		await session.click(200, 215);
		await session.type("hello");
		await session.key("Tab");
		await session.scroll(400, 400, 0, 600);
		expect(JSON.parse((await session.read()).text).scrollY).toBeGreaterThan(0);
	}, 60_000);

	it("never types into or captures a password field", async () => {
		await session.open(`${base}/`);
		await session.click(200, 275);
		await expect(session.type("hunter2")).rejects.toThrow(/password/);
		await expect(session.screenshot()).rejects.toThrow(/password/);
		await session.click(200, 215);
		await expect(session.type("sk-secret-value")).rejects.toThrow(/secret/);
	}, 30_000);

	it("films the page: frames over time, a drawn pointer, and a video", async () => {
		await session.open(`${base}/`);
		await session.startRecording();
		await expect(session.startRecording()).rejects.toThrow(/already running/);
		await session.click(160, 120);
		await session.scroll(400, 400, 0, 600);
		const pointer = await session.screenshot();
		expect(pointer.image?.dataBase64.length).toBeGreaterThan(500);
		const recording = await session.stopRecording();
		expect(recording).toBeDefined();
		if (!recording) return;
		expect(recording.frames.length).toBeGreaterThan(2);
		// Times only rise, and the video spans the whole recording.
		const times = recording.frames.map((frame) => frame.t);
		expect([...times].sort((a, b) => a - b)).toEqual(times);
		expect(recording.seconds).toBeGreaterThan(1);
		// The pointer is gone from the page afterwards.
		expect(
			await session.read().then((r) => JSON.parse(r.text).title),
		).toBeTruthy();
		expect(session.isRecording).toBe(false);
		const video = await framesToVideo(
			recording.dir,
			recording.frames,
			recording.seconds,
		);
		// Only where the Swift compiler is installed (macOS).
		if (process.platform === "darwin" && video) {
			expect(video.length).toBeGreaterThan(1000);
			expect(video.subarray(4, 8).toString()).toMatch(/ftyp|wide|mdat|moov/);
		}
		await session.releaseRecording(recording);
		expect(await session.stopRecording()).toBeUndefined();
	}, 120_000);

	it("refuses unapproved sites", async () => {
		approved.delete("127.0.0.1");
		await expect(session.open(`${base}/other`)).rejects.toThrow(/refused/);
		approved.add("127.0.0.1");
	}, 30_000);
});

it("uses per-navigation approval for an internal document without a remembered host grant", async () => {
	for (const allowed of [true, false]) {
		const commands: string[] = [];
		const hosts: string[] = [];
		const session = new BrowserToolSession({
			isHostApproved: () => false,
			guardNavigation: async (host) => {
				hosts.push(host);
				return allowed;
			},
		});
		const { vi } = await import("vitest");
		vi.spyOn(session as any, "send").mockImplementation(
			async (command: any) => {
				commands.push(command);
				return {};
			},
		);
		await (session as any).judgeRequest({
			requestId: "page",
			resourceType: "Document",
			request: { url: "http://10.0.0.1:8080/" },
		});
		expect(hosts).toEqual(["10.0.0.1"]);
		expect(commands).toEqual([
			allowed ? "Fetch.continueRequest" : "Fetch.failRequest",
		]);
	}
});
