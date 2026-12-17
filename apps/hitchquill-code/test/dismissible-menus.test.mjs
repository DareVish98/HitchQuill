import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { installDismissibleMenus } from "../extension/media/dismissible-menus.mjs";

function eventTarget() {
	const listeners = new Map();
	return {
		addEventListener(type, listener) {
			const group = listeners.get(type) || [];
			group.push(listener);
			listeners.set(type, group);
		},
		emit(type, event = {}) {
			for (const listener of listeners.get(type) || []) listener(event);
		},
	};
}

function menu() {
	const target = eventTarget();
	const summary = {
		focused: false,
		focus() {
			this.focused = true;
		},
	};
	return {
		...target,
		open: false,
		contains(value) {
			return value?.menu === this;
		},
		querySelector(value) {
			return value === "summary" ? summary : null;
		},
		summary,
	};
}

test("action menus dismiss on outside click, action, Escape, and webview blur", () => {
	const first = menu();
	const second = menu();
	const doc = {
		...eventTarget(),
		querySelectorAll() {
			return [first, second];
		},
	};
	const view = eventTarget();
	installDismissibleMenus(".action-menu", doc, view);

	first.open = true;
	doc.emit("pointerdown", { target: { menu: first } });
	assert.equal(first.open, true);
	doc.emit("pointerdown", { target: {} });
	assert.equal(first.open, false);

	first.open = true;
	second.open = true;
	second.emit("toggle");
	assert.equal(first.open, false);
	assert.equal(second.open, true);

	doc.emit("click", { target: { menu: second, closest: () => ({}) } });
	assert.equal(second.open, false);
	first.open = true;
	doc.emit("keydown", { key: "Escape" });
	assert.equal(first.open, false);
	assert.equal(first.summary.focused, true);
	second.open = true;
	view.emit("blur");
	assert.equal(second.open, false);
});

test("a keep-open button changes a setting without closing its menu", () => {
	const open = menu();
	const doc = {
		...eventTarget(),
		querySelectorAll() {
			return [open];
		},
	};
	installDismissibleMenus(".action-menu", doc, eventTarget());
	open.open = true;
	const keep = { hasAttribute: (name) => name === "data-keep-open" };
	doc.emit("click", { target: { menu: open, closest: () => keep } });
	assert.equal(open.open, true);
	const plain = { hasAttribute: () => false };
	doc.emit("click", { target: { menu: open, closest: () => plain } });
	assert.equal(open.open, false);
});

test("menus rendered after install are dismissed too", () => {
	const present = menu();
	const doc = {
		...eventTarget(),
		menus: [present],
		querySelectorAll() {
			return this.menus;
		},
	};
	const view = eventTarget();
	installDismissibleMenus(".action-menu", doc, view);
	const later = menu();
	doc.menus = [present, later];
	later.open = true;
	doc.emit("pointerdown", { target: {} });
	assert.equal(later.open, false);
	present.open = true;
	later.open = true;
	doc.emit("toggle", { target: later });
	assert.equal(present.open, false);
	assert.equal(later.open, true);
});

test("chat, navigator, and monitor menus share dismissal behavior", async () => {
	const [chat, launcher, workspace] = await Promise.all([
		readFile(new URL("../extension/media/chat.js", import.meta.url), "utf8"),
		readFile(
			new URL("../extension/media/launcher.js", import.meta.url),
			"utf8",
		),
		readFile(
			new URL("../extension/media/workspace.js", import.meta.url),
			"utf8",
		),
	]);
	assert.match(
		chat,
		/installDismissibleMenus\("\.composer-options, \.empty-setup"\)/,
	);
	assert.match(launcher, /installDismissibleMenus\("\.new-more"\)/);
	assert.match(workspace, /installDismissibleMenus\("\.action-menu"\)/);
});
