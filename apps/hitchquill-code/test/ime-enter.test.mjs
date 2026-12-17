import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const chat = readFileSync(
	new URL("../extension/media/chat.js", import.meta.url),
	"utf8",
);

test("Enter that commits an input-method composition does not send, anywhere text is entered", () => {
	// One test for "this key belongs to an input method".
	assert.match(
		chat,
		/function composing\(event\) \{\s*return event\.isComposing \|\| event\.keyCode === 229;\s*\}/,
	);
	// Every handler where Enter sends or commits starts by ignoring those keys:
	// the composer, the clarification card's free text, a rejection reason,
	// the editor of a sent note and the settings field.
	const guarded = [
		/prompt\.addEventListener\("keydown", \(event\) => \{\s*if \(composing\(event\)\) return;/,
		/other\.addEventListener\("keydown", \(keyEvent\) => \{\s*if \(composing\(keyEvent\)\) return;/,
		/reason\.addEventListener\("keydown", \(keyEvent\) => \{\s*if \(composing\(keyEvent\)\) return;/,
		/editor\.addEventListener\("keydown", \(event\) => \{\s*if \(composing\(event\)\) return;\s*if \(event\.key === "Enter" && !event\.shiftKey\) \{\s*event\.preventDefault\(\);\s*done\(true\);/,
		/input\.addEventListener\("keydown", \(keyEvent\) => \{\s*if \(composing\(keyEvent\)\) return;\s*if \(keyEvent\.key === "Enter"\) \{/,
	];
	for (const pattern of guarded) assert.match(chat, pattern);
});
