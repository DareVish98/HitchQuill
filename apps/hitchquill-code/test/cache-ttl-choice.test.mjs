import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (relative) =>
	readFileSync(new URL(relative, import.meta.url), "utf8");

test("a chat's cache lifetime is a developer-only, per-chat choice that travels with each prompt", () => {
	const chat = read("../extension/src/chat.ts");
	// Saved with the chat, not global, and never accepted in the business view.
	assert.match(
		chat,
		/message\.type === "setCacheTtl" && !isBusiness\(\)[\s\S]{0,260}this\.draft\.cacheTtl =[\s\S]{0,120}"5m" \|\| choice === "1h"/,
	);
	assert.match(chat, /isBusiness\(\) \? undefined : this\.draft\.cacheTtl/);
	// Sent to the webview on load and on change.
	assert.match(chat, /type: "cacheTtlChanged"/);
	assert.match(chat, /this\.postCacheTtl\(\);\s*this\.postPermissionMode\(\);/);

	const rpc = read("../extension/src/rpc.ts");
	// "auto" is the default: nothing is sent, so HitchQuill keeps choosing.
	assert.match(
		rpc,
		/\.\.\.\(cacheTtl && cacheTtl !== "auto" \? \{ cacheTtl \} : \{\}\)/,
	);

	const draft = read("../extension/src/draftStore.ts");
	assert.match(draft, /cacheTtl\?: "auto" \| "5m" \| "1h"/);
});

test("the control is in the chat's context popover, not shown in the business view", () => {
	const js = read("../extension/media/chat.js");
	// The developer view has it in the model menu, with the other settings of
	// the chat; the business view has no such menu and keeps only its limit.
	assert.match(
		js,
		/host\.replaceChildren\(chatLimitControl\(\), cacheTtlControl\(\)\)/,
	);
	assert.match(js, /if \(BUSINESS\) section\.append\(chatLimitControl\(\)\)/);
	assert.doesNotMatch(js, /section\.append\(cacheTtlControl\(\)\)/);
	const chat = read("../extension/src/chat.ts");
	assert.match(chat, /id="chat-settings-rows" class="model-menu-group"/);
	assert.match(chat, /id="chat-flags" class="t-chip chat-flags" hidden/);
	assert.match(js, /"Cache lifetime"/);
	// A radio group of three choices, each a plain button.
	assert.match(js, /group\.setAttribute\("role", "radiogroup"\)/);
	for (const value of ["auto", "5m", "1h"])
		assert.match(js, new RegExp(`\\["${value}", `));
	assert.match(js, /type: "setCacheTtl", value \}/);
	assert.match(js, /data\.type === "cacheTtlChanged"/);
	// Each choice says what it costs, so nobody has to open a tooltip.
	assert.match(js, /Writes at 1\.25× input price/);
	assert.match(js, /Writes at 2× input price/);
});

test("the limit and cache controls line up: one row height, a $ prefix on the limit", () => {
	const css = read("../extension/media/chat.css");
	assert.match(css, /\.ctx-field \{[^}]*height: 28px/);
	assert.match(css, /\.ctx-seg-option\[aria-checked="true"\]/);
	const js = read("../extension/media/chat.js");
	assert.match(js, /unit\.textContent = "\$"/);
});
