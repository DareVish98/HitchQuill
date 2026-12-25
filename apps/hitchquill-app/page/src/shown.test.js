import { afterEach, describe, expect, it, vi } from "vitest";

/** Just enough of an element for shown(): a parent, a hidden attribute and
 * the root it sits in. */
function node(parent, { hidden = false, root } = {}) {
	return {
		parentElement: parent,
		isConnected: true,
		hasAttribute: (name) => name === "hidden" && hidden,
		getRootNode: () => root ?? {},
	};
}

describe("shown", () => {
	afterEach(() => vi.unstubAllGlobals());

	async function load(hidden = false) {
		class FakeShadowRoot {
			constructor(host) {
				this.host = host;
			}
		}
		vi.stubGlobal("document", { hidden });
		vi.stubGlobal("ShadowRoot", FakeShadowRoot);
		vi.resetModules();
		const { shown } = await import("./shown.js");
		return { shown, FakeShadowRoot };
	}

	it("is false under a hidden screen, inside a shadow root too", async () => {
		const { shown, FakeShadowRoot } = await load();
		const screen = node(null, { hidden: true });
		const host = node(screen);
		const inside = node(null, { root: new FakeShadowRoot(host) });
		expect(shown(node(screen))).toBe(false);
		expect(shown(inside)).toBe(false);
		const open = node(null);
		expect(shown(node(open))).toBe(true);
		expect(shown(node(null, { root: new FakeShadowRoot(node(open)) }))).toBe(
			true,
		);
	});

	it("is false with the window hidden or the node gone", async () => {
		const { shown } = await load(true);
		expect(shown(node(null))).toBe(false);
		const again = await load(false);
		expect(again.shown({ ...node(null), isConnected: false })).toBe(false);
		expect(again.shown(undefined)).toBe(false);
	});
});
