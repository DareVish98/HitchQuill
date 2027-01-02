import { mkdtemp, readFile, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Settings } from "./settings.js";

it("leaves the file alone when a saved value changes nothing", async () => {
	const path = join(
		await mkdtemp(join(tmpdir(), "hitchquill-settings-")),
		"settings.json",
	);
	const settings = new Settings(path);
	await settings.set("state", { known: { a: 1 } });
	const before = new Date(2020, 1, 1);
	await utimes(path, before, before);
	await settings.set("state", { known: { a: 1 } });
	expect((await stat(path)).mtimeMs).toBe(before.getTime());
	// A value changed in place is still a change.
	const state = settings.get<{ known: Record<string, number> }>("state");
	if (state) state.known.a = 2;
	await settings.set("state", state);
	expect(JSON.parse(await readFile(path, "utf8")).state.known.a).toBe(2);
});
