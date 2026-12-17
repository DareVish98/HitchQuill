import { describe, expect, it } from "vitest";
import {
	addEntries,
	type CloudPolicyDoc,
	COMMON_COMMANDS,
	changeSummary,
	describeEffect,
	describeLogs,
	draftFromDoc,
	isDirty,
	LOG_RETENTION_CHOICES,
	MAX_COMMANDS,
	parseEntries,
	removeEntry,
	savePayload,
	setLogRetention,
	setMode,
} from "./cloud-policy";

const doc: CloudPolicyDoc = {
	commands: "default",
	programs: [],
	logRetentionDays: 7,
	version: 3,
	deploymentAllowsCommands: false,
	remoteTasksEnabled: true,
};

describe("parseEntries", () => {
	it("splits on spaces, commas and lines, drops repeats, and reports what is not a name", () => {
		expect(parseEntries("git, pnpm\nnode  git")).toEqual({
			entries: ["git", "pnpm", "node"],
			invalid: [],
		});
		expect(parseEntries("git bad;name x*y")).toEqual({
			entries: ["git"],
			invalid: ["bad;name", "x*y"],
		});
		expect(parseEntries("")).toEqual({ entries: [], invalid: [] });
	});
	it("takes the program from a pasted path", () => {
		expect(parseEntries("/usr/bin/git ./tools/build.sh")).toEqual({
			entries: ["git", "build.sh"],
			invalid: [],
		});
	});
	it("refuses a name over 64 characters", () => {
		expect(parseEntries("x".repeat(65)).invalid).toHaveLength(1);
	});
});

describe("editing the list", () => {
	it("adds without repeating, up to the limit, and removes", () => {
		const draft = draftFromDoc(doc);
		const added = addEntries(draft, ["git", "pnpm", "git"]);
		expect(added.programs).toEqual(["git", "pnpm"]);
		expect(removeEntry(added, "git").programs).toEqual(["pnpm"]);
		const many = addEntries(
			draft,
			Array.from({ length: MAX_COMMANDS + 5 }, (_, i) => `c${i}`),
		);
		expect(many.programs).toHaveLength(MAX_COMMANDS);
	});
	it("the common list has no shell and no way to fetch anything", () => {
		for (const risky of ["bash", "sh", "curl", "wget", "ssh", "sudo", "eval"])
			expect(COMMON_COMMANDS).not.toContain(risky);
	});
});

describe("dirty, save and summary", () => {
	it("knows what changed, and saves against the version it looked at", () => {
		const draft = draftFromDoc(doc);
		expect(isDirty(draft, doc)).toBe(false);
		const changed = addEntries(setMode(draft, "allow"), ["git"]);
		expect(isDirty(changed, doc)).toBe(true);
		expect(savePayload(changed, doc)).toEqual({
			commands: "allow",
			programs: ["git"],
			logRetentionDays: 7,
			expectedVersion: 3,
		});
		expect(changeSummary(changed, doc)).toEqual([
			"Commands: use the deployment's setting → allow",
			"Added to the list: git",
		]);
		expect(
			isDirty(draftFromDoc({ ...doc, programs: ["a", "b"] }), {
				...doc,
				programs: ["b", "a"],
			}),
		).toBe(true);
	});
});

describe("describeEffect", () => {
	const effect = (
		commands: "default" | "allow" | "deny",
		programs: string[],
		allows = false,
	) =>
		describeEffect(
			{ commands, programs, logRetentionDays: 7 },
			{ ...doc, deploymentAllowsCommands: allows },
		).join(" ");
	it("says what the next task gets", () => {
		expect(effect("deny", ["git"])).toMatch(/No cloud task can run a command/);
		expect(effect("allow", ["git", "pnpm"])).toMatch(/only these 2 commands/);
		expect(effect("allow", ["git"])).toMatch(/only this command/);
		expect(effect("allow", [])).toMatch(
			/without asking, with nothing held back/,
		);
		expect(effect("default", [], true)).toMatch(
			/deployment lets cloud tasks run commands/,
		);
		expect(effect("default", [], false)).toMatch(/deployment does not let/);
	});
	it("warns that a list is availability, not safety", () => {
		expect(effect("allow", ["bash"])).toMatch(/not what is safe/);
	});
});

describe("keeping task logs", () => {
	it("is part of what is saved, and of what counts as a change", () => {
		const draft = setLogRetention(draftFromDoc(doc), 14);
		expect(isDirty(draft, doc)).toBe(true);
		expect(savePayload(draft, doc)).toMatchObject({
			logRetentionDays: 14,
			expectedVersion: 3,
		});
		expect(changeSummary(draft, doc)).toEqual([
			"Keeping task logs: 7 days → 14 days",
		]);
		expect(isDirty(draftFromDoc(doc), doc)).toBe(false);
	});
	it("says plainly what each choice means", () => {
		expect(describeLogs(setLogRetention(draftFromDoc(doc), 0))).toMatch(
			/not kept/,
		);
		const kept = describeLogs(setLogRetention(draftFromDoc(doc), 3));
		expect(kept).toMatch(/kept for 3 days/);
		expect(kept).toMatch(/Secrets are hidden/);
		expect(kept).toMatch(/only the person who started the task/);
	});
	it("offers none to a month and nothing longer than the server allows", () => {
		expect(LOG_RETENTION_CHOICES[0]).toBe(0);
		expect(Math.max(...LOG_RETENTION_CHOICES)).toBe(30);
	});
});
