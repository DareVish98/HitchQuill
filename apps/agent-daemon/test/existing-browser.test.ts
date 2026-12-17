import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
	ExistingBrowser,
	type ExistingTab,
	existingTabAddress,
	existingTabRefusal,
	existingTabWindow,
} from "../src/existing-browser.js";
import { AppInput } from "../src/screen-tool.js";

const tab: ExistingTab = {
	browser: "chrome",
	id: "4:9",
	windowId: 4,
	index: 1,
	title: "Signed-in workspace",
	url: "https://work.example/",
	active: false,
	mode: "normal",
	pid: 123,
	bounds: { x: 10, y: 20, width: 800, height: 600 },
};

describe("existing browser automation", () => {
	function windowFixture(mode = "normal") {
		const entries = [
			{
				id: () => "8",
				url: () => "https://other.example",
				exists: () => true,
				title: () => "Other",
			},
			{
				id: () => "9",
				url: () => tab.url,
				exists: () => true,
				title: () => tab.title,
			},
		];
		const window = {
			exists: () => true,
			mode: () => mode,
			id: () => 4,
			bounds: () => tab.bounds,
			activeTabIndex: () => 1,
			index: 2,
			activeTab: () => entries[1],
			tabs: {
				id: () => entries.map((t) => t.id()),
				title: () => entries.map((t) => t.title()),
				url: () => entries.map((t) => t.url()),
				byId: (id) => entries.find((t) => t.id() === id),
			},
		};
		return window;
	}
	function executor(window, activated = () => {}) {
		return async (_file, args) => {
			const app = {
				running: () => true,
				windows: Object.assign(() => [window], { byId: () => window }),
				activate: activated,
			};
			const env = {
				Application: () => app,
				ObjC: { import: () => {} },
				$: {
					NSRunningApplication: {
						runningApplicationsWithBundleIdentifier: () => ({
							count: 1,
							objectAtIndex: () => ({ processIdentifier: 123 }),
						}),
					},
				},
			};
			const raw = runInNewContext(
				args[3].includes("function run") ? `${args[3]};run` : args[3],
				env,
			);
			return {
				stdout: typeof raw === "function" ? raw(args.slice(4)) : String(raw),
			};
		};
	}

	it("selects a Chromium tab by stable id after it moves to another position", async () => {
		const window = windowFixture();
		let activated = false;
		const browser = new ExistingBrowser(
			executor(window, () => {
				activated = true;
			}),
			"darwin",
		);
		await browser.select(tab);
		expect(window.activeTabIndex).toBe(2);
		expect(window.index).toBe(1);
		expect(activated).toBe(true);
	});

	it.each(["incognito", "unknown"])(
		"never reads titles or addresses from a %s window",
		async (mode) => {
			const window = windowFixture(mode);
			Object.defineProperty(window, "tabs", {
				get() {
					throw new Error("private tab metadata must not be touched");
				},
			});
			const browser = new ExistingBrowser(executor(window), "darwin");
			expect(await browser.tabs("chrome")).toEqual([]);
			await expect(browser.tab(tab)).rejects.toThrow(/Private/);
			await expect(browser.select(tab)).rejects.toThrow(/Private/);
		},
	);

	it("uses only the selected tab during active-tab checks, without enumerating siblings", async () => {
		const window = windowFixture();
		Object.defineProperty(window, "tabs", {
			get() {
				throw new Error("must not enumerate siblings");
			},
		});
		const browser = new ExistingBrowser(executor(window), "darwin");
		expect(await browser.tab(tab)).toMatchObject({
			id: "4:9",
			active: true,
			mode: "normal",
		});
	});

	it("bulk reads tab metadata only for explicit discovery", async () => {
		const window = windowFixture();
		let calls = 0;
		for (const name of ["id", "title", "url"]) {
			const read = window.tabs[name];
			window.tabs[name] = () => {
				calls++;
				return read();
			};
		}
		const browser = new ExistingBrowser(executor(window), "darwin");
		expect(await browser.tabs("chrome")).toHaveLength(2);
		expect(calls).toBe(3);
	});

	it("omits credentials, query strings and fragments regardless of token shape", () => {
		expect(
			existingTabAddress(
				"https://user:opaque@example.com/reports?anything=opaque#opaque",
			),
		).toBe("https://example.com/reports");
		for (const url of [
			"https://example.com/login",
			"https://accounts.example.com/oauth/authorize",
			"https://example.com/?code=opaque",
			"https://example.com/?session=opaque",
		])
			expect(
				existingTabRefusal({ ...tab, title: "Welcome", url }),
			).toBeTruthy();
		expect(
			existingTabRefusal({
				...tab,
				title: "Bank dashboard",
				url: "https://bank.example.com/accounts",
			}),
		).toBeUndefined();
	});

	it("sanitizes automation errors so raw URL arguments never reach tool output", async () => {
		const browser = new ExistingBrowser(async () => {
			throw new Error("osascript failed https://example.com?opaque-token");
		}, "darwin");
		await expect(browser.select(tab)).rejects.toThrow(
			"Browser automation failed or timed out",
		);
	});

	it("reports Automation permission errors without requesting a new browser profile", async () => {
		const browser = new ExistingBrowser(async () => {
			throw new Error("Not authorized to send Apple events (-1743)");
		}, "darwin");
		await expect(browser.tabs("chrome")).rejects.toThrow(
			/Privacy & Security > Automation/,
		);
	});

	it("matches window PID and bounds rather than guessing from a duplicate title", () => {
		const window = {
			id: 22,
			app: "Google Chrome",
			title: tab.title,
			pid: tab.pid,
			bounds: tab.bounds,
		};
		expect(
			existingTabWindow(tab, [window, { ...window, id: 23, pid: 999 }]).id,
		).toBe(22);
		expect(() =>
			existingTabWindow(tab, [window, { ...window, id: 23 }]),
		).toThrow(/uniquely/);
		expect(() =>
			existingTabWindow(tab, [
				{ ...window, bounds: { ...tab.bounds, x: 100 } },
			]),
		).toThrow(/uniquely/);
	});
});

type FakeElement = {
	attributes: { byName: (name: string) => { value: () => unknown } };
	uiElements: () => unknown[];
};

/** The Accessibility API (AXUIElement through JXA's ObjC bridge) over the
 * same fake elements the System Events fakes use; `window` is the app's only
 * and focused window. */
function accessibilityApi(window: unknown) {
	const app = { app: true };
	const axList = (items: unknown[]) => ({
		count: items.length,
		objectAtIndex: (i: number) => items[i],
	});
	return {
		ObjC: {
			import: () => undefined,
			castRefToObject: (value: unknown) => value,
			unwrap: (value: unknown) => value,
		},
		Ref: () => [] as unknown[],
		$: Object.assign((name: string) => name, {
			kCFBooleanTrue: true,
			AXUIElementCreateApplication: () => app,
			AXUIElementSetAttributeValue: () => -1,
			AXUIElementCopyAttributeValue: (
				element: unknown,
				name: string,
				ref: unknown[],
			) => {
				if (element === app) {
					if (name === "AXWindows") ref[0] = axList([window]);
					else if (name === "AXFocusedWindow") ref[0] = window;
					else return -1;
					return 0;
				}
				const fake = element as FakeElement;
				if (name === "AXChildren") {
					ref[0] = axList(fake.uiElements());
					return 0;
				}
				const value = fake.attributes.byName(name).value();
				if (!value) return -1;
				ref[0] = value;
				return 0;
			},
		}),
	};
}

it("reads ordinary app text while skipping secure elements and their descendants", async () => {
	const element = (
		attrs: Record<string, string>,
		children: unknown[] = [],
	) => ({
		attributes: {
			byName: (name: string) => ({ value: () => attrs[name] ?? "" }),
		},
		uiElements: () => children,
	});
	const secret = {
		attributes: {
			byName: (name: string) => ({
				value: () => {
					if (name === "AXRole") return "AXTextField";
					if (name === "AXSubrole") return "AXSecureTextField";
					throw new Error("Secure values must never be read");
				},
			}),
		},
		uiElements: () => {
			throw new Error("Secure children must never be read");
		},
	};
	const window = element({ AXRole: "AXWindow", AXTitle: "Notes" }, [
		element({ AXRole: "AXTextArea", AXValue: "Meeting notes" }),
		secret,
		element({
			AXRole: "AXTextField",
			AXTitle: "API key",
			AXValue: "private value",
		}),
	]);
	const input = new AppInput(
		async (_file, args) => ({
			stdout: String(
				runInNewContext(args[3] ?? "", {
					Application: () => ({
						applicationProcesses: {
							whose: () => () => [
								{ frontmost: () => true, windows: () => [window] },
							],
						},
					}),
					...accessibilityApi(window),
				}),
			),
		}),
		"darwin",
	);
	const text = await input.read(123);
	expect(text).toContain("Meeting notes");
	expect(text).not.toContain("private value");
	expect(text).toContain("\n");
});

it("checks visible password fields without reading their values and fails closed on incomplete page accessibility", async () => {
	const element = (role: string, children: unknown[] = [], subrole = "") => ({
		attributes: {
			byName: (name: string) => ({
				value: () => {
					if (name === "AXRole") return role;
					if (name === "AXSubrole") return subrole;
					if (name === "AXValue")
						throw new Error("must not read secret values");
					return "";
				},
			}),
		},
		uiElements: () => children,
	});
	let children: unknown[] = [
		element("AXWebArea", [element("AXTextField", [], "AXSecureTextField")]),
	];
	const window = {
		...element("AXWindow"),
		uiElements: () => children,
		position: () => [10, 20],
		size: () => [800, 600],
	};
	const input = new AppInput(
		async (_file, args) => ({
			stdout: String(
				runInNewContext(args[3] ?? "", {
					Application: () => ({
						applicationProcesses: {
							whose: () => () => [{ windows: () => [window] }],
						},
					}),
					...accessibilityApi(window),
				}),
			),
		}),
		"darwin",
	);
	const target = {
		id: 1,
		app: "Google Chrome",
		title: "Welcome",
		pid: 123,
		bounds: tab.bounds,
	};
	expect(await input.windowHasSecretFields(target)).toBe(true);
	children = [element("AXWebArea", [element("AXStaticText")])];
	expect(await input.windowHasSecretFields(target)).toBe(false);
	children = [];
	await expect(input.windowHasSecretFields(target)).rejects.toThrow(
		/accessibility/,
	);
});
