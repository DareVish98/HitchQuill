import assert from "node:assert/strict";
import test from "node:test";
import { fakeVscode } from "./context-harness.mjs";
import { fakePanel, loadExtensionModule } from "./module-harness.mjs";

const panels = [];
globalThis.__hitchquillModuleTestVscode = {
	...fakeVscode(),
	ViewColumn: { Active: -1 },
	window: {
		createWebviewPanel: (_type, title) => {
			const panel = fakePanel(title);
			panels.push(panel);
			return panel;
		},
	},
};
const { OrchestrationViews } = await loadExtensionModule("orchestrationView");

const data = (overrides = {}) => ({
	id: "folder-1",
	title: "Fix the P0 and P1 findings",
	objective: "Carry out this plan",
	parentSessionId: "parent",
	children: [{ id: "c1", title: "G1 Draft store", status: "completed" }],
	...overrides,
});

const lastState = (panel) =>
	panel.sent.filter((m) => m.type === "state").at(-1);

function opened() {
	panels.length = 0;
	const views = new OrchestrationViews(
		{ fsPath: "/ext", scheme: "file", path: "/ext" },
		{
			openChat() {},
			openOnGrid() {},
			tellParent() {},
		},
	);
	views.open("folder-1", data());
	const panel = panels[0];
	panel.fromPage({ type: "ready" });
	return { views, panel };
}

test("an open orchestration tab shows its data when the page is ready", () => {
	const { panel } = opened();
	assert.equal(lastState(panel).orchestration.id, "folder-1");
	assert.equal(lastState(panel).orchestration.children.length, 1);
	assert.match(panel.title, /Orchestration · Fix the P0 and P1 findings/);
});

test("fresh data repaints the tab, and the tab recovers after a list that lacked it", () => {
	const { views, panel } = opened();
	views.update([data({ title: "Renamed", children: [] })]);
	assert.equal(lastState(panel).orchestration.title, "Renamed");
	assert.match(panel.title, /Renamed/);
	// A list without this orchestration (as when the host reads no folders)
	// tells the page it is gone: the page then says "no longer available".
	// A caller must therefore never hand it a list it did not read.
	views.update([]);
	assert.equal(lastState(panel).orchestration, null);
	// The next real list brings it back.
	views.update([data()]);
	assert.equal(lastState(panel).orchestration.id, "folder-1");
});

test("another orchestration in the list does not repaint this tab with its data", () => {
	const { views, panel } = opened();
	views.update([data({ id: "folder-2", title: "Another" })]);
	assert.equal(lastState(panel).orchestration, null);
	views.update([data({ id: "folder-2", title: "Another" }), data()]);
	assert.equal(lastState(panel).orchestration.id, "folder-1");
});

test("closing the tab tells the host, and a closed tab is not painted again", () => {
	panels.length = 0;
	let closed;
	const views = new OrchestrationViews(
		{ fsPath: "/ext", scheme: "file", path: "/ext" },
		{
			openChat() {},
			openOnGrid() {},
			tellParent() {},
			closed: (id) => {
				closed = id;
			},
		},
	);
	views.open("folder-1", data());
	const panel = panels[0];
	panel.dispose();
	assert.equal(closed, "folder-1");
	const before = panel.sent.length;
	views.update([data()]);
	assert.equal(panel.sent.length, before);
});
