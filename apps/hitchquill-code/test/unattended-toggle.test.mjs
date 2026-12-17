import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const host = readFileSync(
	new URL("../extension/src/chat.ts", import.meta.url),
	"utf8",
);
const page = readFileSync(
	new URL("../extension/media/chat.js", import.meta.url),
	"utf8",
);

test("the model settings menu has a keep-awake switch wired both ways", () => {
	assert.match(host, /id="unattended"/);
	assert.match(page, /type: "setUnattendedPowerEnabled"/);
	assert.match(page, /data\.type === "unattended"/);
	// The setting itself changes, not only the daemon, so the next run uses it.
	assert.match(
		host,
		/update\("enabled", enabled, vscode\.ConfigurationTarget\.Global\)/,
	);
});

test("the keep-awake switch sits inside the model menu, not beside it", () => {
	const menu = host.match(
		/<details class="composer-options model-menu">[\s\S]*?<\/details>/,
	)?.[0];
	assert.ok(menu, "model menu markup");
	const opened = (menu.match(/<div\b/g) ?? []).length;
	const closed = (menu.match(/<\/div>/g) ?? []).length;
	assert.equal(opened, closed, "balanced divs in the model menu");
	// A stray row outside the menu shows in the composer toolbar and stacks it.
	const afterMenuDiv = menu.indexOf(
		"</div>",
		menu.indexOf("composer-options-menu"),
	);
	assert.ok(menu.indexOf('id="unattended"') < menu.lastIndexOf("</div>"));
	assert.match(menu, /<\/div><\/div><\/details>$/);
	assert.ok(afterMenuDiv > 0);
});

test("a live run's steps are flat in the chat, with no header, rail or duplicate running row", () => {
	const css = readFileSync(
		new URL("../extension/media/chat.css", import.meta.url),
		"utf8",
	);
	assert.match(
		css,
		/\.worklog\[data-live="true"\] > \.worklog-toggle\s*\{\s*display: none;/,
	);
	assert.match(
		css,
		/\.worklog\[data-live="true"\] > \.worklog-steps\s*\{[^}]*box-shadow: none;/,
	);
	assert.match(
		css,
		/\.worklog\[data-live="true"\] \.step-group\[data-settled="false"\]\s*\{\s*display: none;/,
	);
});

test("a plan card is a filled card with padding, not an outlined box", () => {
	const css = readFileSync(
		new URL("../extension/media/chat.css", import.meta.url),
		"utf8",
	);
	const rule = css.match(
		/\.approval-block\.plan-proposal,\s*\.worklog-steps > \.approval-block\.plan-proposal \{[^}]*\}/,
	)?.[0];
	assert.ok(rule, "plan card rule");
	assert.match(rule, /border: 0;/);
	assert.match(rule, /padding: 10px 12px;/);
	assert.doesNotMatch(rule, /border: 1px/);
});
