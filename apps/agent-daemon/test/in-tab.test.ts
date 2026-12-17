import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
	ExistingBrowser,
	type ExistingTab,
	InTabOff,
} from "../src/existing-browser.js";
import { inTabKey, inTabScript } from "../src/in-tab.js";

const tab: ExistingTab = {
	browser: "chrome",
	id: "4:9",
	windowId: 4,
	index: 1,
	title: "Switchboard",
	url: "https://work.example/",
	active: true,
	mode: "normal",
	pid: 123,
	bounds: { x: 0, y: 0, width: 800, height: 600 },
};

/** Runs the osascript the browser sends against a fake Chrome whose active
 * tab hands its `execute` script to `page`. */
function chrome(page: (source: string) => string, mode = "normal") {
	const scripts: string[] = [];
	const exec = async (_file: string, args: string[]) => {
		const active = {
			id: () => 9,
			url: () => tab.url,
			execute: ({ javascript }: { javascript: string }) => {
				scripts.push(javascript);
				return page(javascript);
			},
		};
		const window = {
			exists: () => true,
			mode: () => mode,
			activeTab: () => active,
		};
		const env = {
			Application: () => ({ windows: { byId: () => window } }),
		};
		const run = runInNewContext(`${args[3]};run`, env);
		return { stdout: String(run(args.slice(4))) };
	};
	return { browser: new ExistingBrowser(exec, "darwin"), scripts };
}

describe("driving a page from inside the tab", () => {
	it("runs the fixed page script in the active tab and returns its answer", async () => {
		const { browser, scripts } = chrome(() =>
			JSON.stringify({ ok: true, did: 'Clicked button "Send"' }),
		);
		expect(
			await browser.inPage(tab, { action: "click", x: 10, y: 20 }),
		).toEqual({ ok: true, did: 'Clicked button "Send"' });
		expect(scripts[0]).toContain('"action":"click","x":10,"y":20');
	});

	it("explains how to turn it on when the browser does not allow page scripts", async () => {
		const { browser } = chrome(() => {
			throw new Error(
				"Executing JavaScript through AppleScript is turned off. To turn it on, from the menu bar, go to View > Developer > Allow JavaScript from Apple Events.",
			);
		});
		const failure = browser.inPage(tab, { action: "read" });
		await expect(failure).rejects.toBeInstanceOf(InTabOff);
		await expect(failure).rejects.toThrow(
			/View > Developer > Allow JavaScript from Apple Events/,
		);
		expect(await browser.inPageReady(tab)).toBe(false);
	});

	it("never runs anything in a private window", async () => {
		const { browser, scripts } = chrome(() => "{}", "incognito");
		await expect(browser.inPage(tab, { action: "read" })).rejects.toThrow(
			/Private/,
		);
		expect(scripts).toHaveLength(0);
	});

	it("keeps the model's text as data, never as script", () => {
		const source = inTabScript({
			action: "type",
			text: "'); alert(1); ('",
		});
		expect(source).toContain(JSON.stringify("'); alert(1); ('"));
		expect(() => new Function(`return ${source}`)).not.toThrow();
	});

	it("draws HitchQuill's pointer on the page without innerHTML", () => {
		const source = inTabScript({ action: "click", x: 10, y: 10 });
		expect(source).toContain("__hitchquillPointer");
		expect(source).toContain("createElementNS");
		// Pages with Trusted Types refuse innerHTML, so the arrow is built from DOM calls.
		expect(source).not.toContain("innerHTML");
	});

	it("sends plain keys to the page and leaves cmd shortcuts to the keyboard", () => {
		expect(inTabKey("Enter")).toBe("Enter");
		expect(inTabKey("page_down")).toBe("PageDown");
		expect(inTabKey("cmd+l")).toBeUndefined();
	});
});
