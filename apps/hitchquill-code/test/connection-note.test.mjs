import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const { connectionNote, SHOW_AFTER_MS, OFFER_RESTART_AFTER_MS } = await import(
	new URL("../extension/media/connection-note.mjs", import.meta.url)
);

test("a quick reconnect shows nothing, and asks to be checked again when it would matter", () => {
	const result = connectionNote({ state: "reconnecting", outageMs: 2_000 });
	assert.equal(result.note, undefined);
	assert.equal(result.recheckInMs, SHOW_AFTER_MS - 2_000);
});

test("a longer outage shows a calm note, then offers a restart", () => {
	const calm = connectionNote({
		state: "reconnecting",
		outageMs: SHOW_AFTER_MS,
	});
	assert.match(calm.note.text, /Your chats are safe/);
	assert.deepEqual(calm.note.actions, []);
	assert.equal(calm.recheckInMs, OFFER_RESTART_AFTER_MS - SHOW_AFTER_MS);
	const stuck = connectionNote({
		state: "reconnecting",
		outageMs: OFFER_RESTART_AFTER_MS,
	});
	assert.equal(stuck.note.actions[0].type, "restartHitchQuill");
	assert.equal(stuck.recheckInMs, undefined);
});

test("giving up shows the restart at once", () => {
	const note = connectionNote({ state: "disconnected", outageMs: 0 }).note;
	assert.equal(note.actions[0].type, "restartHitchQuill");
	assert.doesNotMatch(note.text, /daemon|provider/i);
});

test("connected means nothing to show, whatever the outage was, so the note cannot go stale", () => {
	for (const outageMs of [0, 5_000, 600_000])
		assert.deepEqual(connectionNote({ state: "connected", outageMs }), {});
});

test("a failed start is shown until it is cleared, even if the connection looks fine", () => {
	const failure = {
		text: "HitchQuill keeps stopping.",
		actions: [{ label: "Restart HitchQuill", type: "restartHitchQuill" }],
	};
	assert.equal(
		connectionNote({ state: "connected", outageMs: 0, startupFailure: failure })
			.note.text,
		"HitchQuill keeps stopping.",
	);
	assert.deepEqual(
		connectionNote({
			state: "connected",
			outageMs: 0,
			startupFailure: undefined,
		}),
		{},
	);
});

test("the window draws the note from state alone and clears a failed start when HitchQuill is ready", () => {
	const js = readFileSync(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	assert.match(js, /renderConnectionNote\(connectionState\)/);
	assert.match(js, /data\.type === "startupFailure"/);
	const ts = readFileSync(
		new URL("../extension/src/chat.ts", import.meta.url),
		"utf8",
	);
	// Business windows do not receive the old one-off connection banners.
	assert.match(ts, /if \(!isBusiness\(\)\)\s*this\.post\(\{\s*type: "banner"/);
	const ext = readFileSync(
		new URL("../extension/src/extension.ts", import.meta.url),
		"utf8",
	);
	assert.match(ext, /chat\.onStartupFailure\(undefined\)/);
	assert.match(ext, /chat\.hasOpenChat\(\)/);
});

test("during an outage a business user's message waits and sends itself, and developers are unchanged", () => {
	const js = readFileSync(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	// Arming happens only for business, and only when there is a draft.
	assert.match(js, /if \(BUSINESS && hasDraft\) armSendWhenBack\(delivery\)/);
	// It fires when the connection returns and when the settings finish loading.
	assert.match(
		js,
		/renderConnectionNote\(connectionState\);\s*sendNowIfWaiting\(\);/,
	);
	assert.match(
		js,
		/data\.type === "composerReady"[\s\S]{0,200}sendNowIfWaiting\(\)/,
	);
	// The draft is never cleared while waiting; cancel only drops the pending send.
	const arm = js.slice(
		js.indexOf("function armSendWhenBack"),
		js.indexOf("function submit("),
	);
	assert.doesNotMatch(arm, /prompt\.value\s*=/);
	// The Send button stays enabled during an outage for business users only.
	assert.match(
		js,
		/if \(typeof BUSINESS !== "undefined" && BUSINESS\) send\.disabled = false;/,
	);
});
