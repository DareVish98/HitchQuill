import assert from "node:assert/strict";
import test from "node:test";
import { continueList } from "../extension/media/chat-ui.mjs";

const apply = (text, caret = text.length) => {
	const edit = continueList(text, caret);
	if (!edit) return undefined;
	return text.slice(0, edit.from) + edit.insert + text.slice(edit.to);
};

test("numbered lists count up", () => {
	assert.equal(apply("1. one"), "1. one\n2. ");
	assert.equal(apply("9) nine"), "9) nine\n10) ");
	assert.equal(apply("intro\n3. three"), "intro\n3. three\n4. ");
});

test("bullets carry on with the same marker and indentation", () => {
	assert.equal(apply("- a"), "- a\n- ");
	assert.equal(apply("* a"), "* a\n* ");
	assert.equal(apply("+ a"), "+ a\n+ ");
	assert.equal(apply("• a"), "• a\n• ");
	assert.equal(apply("  - nested"), "  - nested\n  - ");
});

test("task items continue unchecked", () => {
	assert.equal(apply("- [x] done"), "- [x] done\n- [ ] ");
	assert.equal(apply("- [ ] todo"), "- [ ] todo\n- [ ] ");
});

test("an empty item ends the list instead of adding another", () => {
	assert.equal(apply("- a\n- "), "- a\n");
	assert.equal(apply("1. a\n2. "), "1. a\n");
	assert.equal(apply("  - a\n  - "), "  - a\n  ");
});

test("the caret mid-item splits it and keeps the rest on the new item", () => {
	assert.equal(apply("1. onetwo", 6), "1. one\n2. two");
});

test("anything that is not a list item is an ordinary newline", () => {
	assert.equal(continueList("hello", 5), undefined);
	assert.equal(continueList("1.5 apples", 10), undefined);
	assert.equal(continueList("-dash", 5), undefined);
	assert.equal(continueList("- a", 1), undefined, "caret inside the marker");
	assert.equal(continueList("", 0), undefined);
});
