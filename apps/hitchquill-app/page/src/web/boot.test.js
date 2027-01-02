import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** A page element that keeps the text and buttons put into it. */
function node() {
	/** @type {any} */
	const made = {
		children: [],
		own: "",
		clicks: [],
		hidden: false,
		style: {},
		classList: { add() {} },
		setAttribute() {},
		append: (...more) => made.children.push(...more),
		replaceChildren: (...more) => {
			made.children = more;
		},
		addEventListener: (_kind, run) => made.clicks.push(run),
		remove() {},
		set textContent(value) {
			made.own = value;
		},
		get textContent() {
			return [made.own, ...made.children.map((one) => one.textContent)].join(
				" ",
			);
		},
	};
	return made;
}

const find = (from, text) =>
	from.own === text
		? from
		: from.children.map((one) => find(one, text)).find(Boolean);

describe("the browser's line to the workspace", () => {
	let screen;
	let body;
	let computer;
	let calls;
	let sockets;
	/** The code each new socket closes with; undefined keeps it open. */
	let close;

	const answer = (value) => ({
		ok: true,
		status: 200,
		headers: { get: () => "application/json" },
		json: async () => value,
	});
	const count = (path) => calls.filter((url) => url.endsWith(path)).length;

	beforeEach(() => {
		vi.useFakeTimers();
		vi.resetModules();
		screen = node();
		body = node();
		computer = { kind: "cloud", online: true, computerId: "c" };
		calls = [];
		sockets = [];
		close = undefined;
		vi.stubGlobal("document", {
			getElementById: (id) => (id === "screen" ? screen : node()),
			createElement: node,
			body,
		});
		vi.stubGlobal("window", globalThis);
		vi.stubGlobal("location", { origin: "http://x", reload: vi.fn() });
		vi.stubGlobal("sessionStorage", { getItem: () => null, removeItem() {} });
		vi.stubGlobal("BroadcastChannel", undefined);
		vi.stubGlobal("fetch", async (url) => {
			calls.push(url);
			if (url.endsWith("/web/workspace")) return answer({ enabled: true });
			if (url.endsWith("/computers")) return answer({ computers: [computer] });
			return answer({ path: "/s", ticket: "t" });
		});
		vi.stubGlobal(
			"WebSocket",
			class {
				constructor() {
					this.readyState = 1;
					this.listeners = {};
					sockets.push(this);
					const code = close;
					if (code) setTimeout(() => this.fire("close", { code, reason: "" }));
				}
				addEventListener(kind, run) {
					this.listeners[kind] = [...(this.listeners[kind] ?? []), run];
				}
				fire(kind, event) {
					for (const run of this.listeners[kind] ?? []) run(event);
				}
				close() {}
				send() {}
			},
		);
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	const online = () =>
		sockets.at(-1).fire("message", {
			data: JSON.stringify({ type: "computer", state: "online" }),
		});

	it("waits longer each time before the page has loaded, then asks", async () => {
		close = 4004;
		await import("./boot.js");
		await vi.advanceTimersByTimeAsync(10_000);
		expect(sockets.length).toBeLessThanOrEqual(4);
		await vi.advanceTimersByTimeAsync(300_000);
		expect(sockets).toHaveLength(7);
		expect(screen.textContent).toContain("Can't connect to your workspace");
	});

	it("says when too many tabs are open, and does not dial again", async () => {
		close = 4029;
		await import("./boot.js");
		await vi.advanceTimersByTimeAsync(300_000);
		expect(sockets).toHaveLength(1);
		expect(screen.textContent).toContain("Too many tabs are open");
		close = undefined;
		find(screen, "Try again").clicks[0]();
		await vi.advanceTimersByTimeAsync(100);
		expect(sockets).toHaveLength(2);
	});

	it("offers to start a workspace that stopped under a loaded page", async () => {
		await import("./boot.js");
		await vi.advanceTimersByTimeAsync(100);
		online();
		computer = {
			...computer,
			online: false,
			workspace: { state: "stopped" },
		};
		sockets[0].fire("close", { code: 4004, reason: "" });
		await vi.advanceTimersByTimeAsync(100);
		expect(body.textContent).toContain("Your workspace has stopped.");
		expect(count("/workspace/start")).toBe(0);
		find(body, "Start it").clicks[0]();
		await vi.advanceTimersByTimeAsync(100);
		expect(count("/workspace/start")).toBe(1);
		// Asking dials at once, and the redial that was planned is dropped.
		expect(sockets).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(sockets).toHaveLength(2);
	});
});
