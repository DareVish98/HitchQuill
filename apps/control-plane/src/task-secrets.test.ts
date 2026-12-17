import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseSecretKeys, SecretBox } from "./secret-box.js";
import {
	checkSecretName,
	checkSecretSet,
	checkSecretValue,
	InMemorySecretRows,
	SecretError,
	TaskSecrets,
} from "./task-secrets.js";

const key = (id = "k1") => `${id}:${randomBytes(32).toString("base64")}`;

function setup(keys = key()) {
	const rows = new InMemorySecretRows();
	const audit: Array<Record<string, unknown>> = [];
	const secrets = new TaskSecrets({
		rows,
		box: new SecretBox(parseSecretKeys(keys)),
		audit: (event) => {
			audit.push(event);
		},
	});
	return { rows, secrets, audit };
}

describe("secret names and values", () => {
	it("names are environment-safe and not the ones that change how things run", () => {
		for (const ok of ["SLACK_TOKEN", "API_KEY", "A", "DB_PASSWORD_2"])
			expect(checkSecretName(ok), ok).toBeUndefined();
		for (const bad of [
			"lower",
			"1ABC",
			"HAS SPACE",
			"A-B",
			"",
			"X".repeat(65),
			"PATH",
			"HOME",
			"LD_PRELOAD",
			"LD_LIBRARY_PATH",
			"DYLD_INSERT_LIBRARIES",
			"NODE_OPTIONS",
			"HITCHQUILL_WORKER_TOKEN",
			"HITCHQUILL",
			"DATABRICKS_TOKEN",
			"DATABRICKS_HOST",
			"BASH_ENV",
			"PYTHONPATH",
			"GIT_ASKPASS",
			"GIT_SSH_COMMAND",
			"HTTPS_PROXY",
			"LANG",
			"LC_ALL",
		])
			expect(checkSecretName(bad), bad).toBeDefined();
	});

	it("values are present, without NUL, and bounded", () => {
		expect(checkSecretValue("sk-1")).toBeUndefined();
		expect(checkSecretValue("line1\nline2")).toBeUndefined();
		expect(checkSecretValue("")).toBeDefined();
		expect(checkSecretValue("a\u0000b")).toBeDefined();
		expect(checkSecretValue("x".repeat(9000))).toBeDefined();
	});

	it("a whole set is bounded in count and in size", () => {
		expect(checkSecretSet({ A: "1", B: "2" })).toBeUndefined();
		const many = Object.fromEntries(
			Array.from({ length: 31 }, (_, i) => [`S${i}`, "x"]),
		);
		expect(checkSecretSet(many)).toMatch(/30/);
		const big = Object.fromEntries(
			Array.from({ length: 10 }, (_, i) => [`S${i}`, "x".repeat(7000)]),
		);
		expect(checkSecretSet(big)).toMatch(/in all/);
		expect(checkSecretSet({ PATH: "/tmp" })).toMatch(/PATH/);
	});
});

describe("a task's secrets", () => {
	it("are stored sealed, listed by name only, and given back to the owner's run", async () => {
		const { secrets, rows, audit } = setup();
		const names = await secrets.set("t", "alice", "task-1", {
			SLACK_TOKEN: "xoxb-very-secret",
			API_KEY: "key-value-9",
		});
		expect(names.map((n) => n.name)).toEqual(["API_KEY", "SLACK_TOKEN"]);
		expect(JSON.stringify(names)).not.toContain("xoxb");
		expect(JSON.stringify(await rows.list("t", "task-1"))).not.toContain(
			"xoxb",
		);
		expect(await secrets.valuesForRun("t", "alice", "task-1", "run-1")).toEqual(
			{
				SLACK_TOKEN: "xoxb-very-secret",
				API_KEY: "key-value-9",
			},
		);
		// The trail has names, and never a value.
		const trail = JSON.stringify(audit);
		expect(trail).toContain("SLACK_TOKEN");
		expect(trail).toContain("task-secret.use");
		expect(trail).not.toContain("xoxb");
		expect(trail).not.toContain("key-value-9");
	});

	it("replace one value, remove one, remove all", async () => {
		const { secrets } = setup();
		await secrets.set("t", "alice", "task-1", { A: "1", B: "2" });
		await secrets.set("t", "alice", "task-1", { A: "11" });
		expect(await secrets.valuesForRun("t", "alice", "task-1", "r")).toEqual({
			A: "11",
			B: "2",
		});
		expect(await secrets.remove("t", "alice", "task-1", "A")).toBe(true);
		expect(await secrets.remove("t", "alice", "task-1", "A")).toBe(false);
		expect(await secrets.removeAll("t", "alice", "task-1")).toBe(1);
		expect(await secrets.names("t", "task-1")).toEqual([]);
	});

	it("never gives another person's value to a run, and cannot overwrite it", async () => {
		const { secrets } = setup();
		await secrets.set("t", "alice", "task-1", { A: "alice-secret" });
		// A task id someone else guessed: their write is ignored, and their run gets nothing of alice's.
		await secrets.set("t", "mallory", "task-1", { A: "mallory-value" });
		expect(await secrets.valuesForRun("t", "mallory", "task-1", "r")).toEqual(
			{},
		);
		expect(await secrets.valuesForRun("t", "alice", "task-1", "r")).toEqual({
			A: "alice-secret",
		});
		// And another tenant's rows are not visible.
		expect(await secrets.names("t2", "task-1")).toEqual([]);
	});

	it("refuses a bad name or value without storing anything, and the 31st secret", async () => {
		const { secrets } = setup();
		await expect(
			secrets.set("t", "alice", "task-1", { PATH: "/x" }),
		).rejects.toThrow(SecretError);
		await expect(
			secrets.set("t", "alice", "task-1", { OK: "" }),
		).rejects.toThrow(SecretError);
		expect(await secrets.names("t", "task-1")).toEqual([]);
		const thirty = Object.fromEntries(
			Array.from({ length: 30 }, (_, i) => [`S${i}`, "x"]),
		);
		await secrets.set("t", "alice", "task-1", thirty);
		await expect(
			secrets.set("t", "alice", "task-1", { EXTRA: "x" }),
		).rejects.toThrow(/30/);
	});

	it("rewraps under a rotated master key", async () => {
		const first = key("k1");
		const rows = new InMemorySecretRows();
		const make = (text: string) =>
			new TaskSecrets({ rows, box: new SecretBox(parseSecretKeys(text)) });
		await make(first).set("t", "alice", "task-1", { A: "1" });
		const second = key("k2");
		const rotated = make(`${second},${first}`);
		expect(await rotated.rewrapAll()).toBe(1);
		expect(await rotated.rewrapAll()).toBe(0);
		expect(
			await make(second).valuesForRun("t", "alice", "task-1", "r"),
		).toEqual({ A: "1" });
	});
});
