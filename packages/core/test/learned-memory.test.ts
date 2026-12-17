import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	acceptEntry,
	addSuggestions,
	dismissEntry,
	emptyLearnedMemory,
	learnerPrompt,
	learningActive,
	looksSensitive,
	MAX_PENDING,
	normalizeLearnedRule,
	parseLearnedCandidates,
	pendingSuggestions,
	promoteToHandwritten,
	pruneLearned,
	readLearnedMemory,
	renderActiveLearned,
	sameRule,
	setLearningBlocked,
	updateLearnedMemory,
} from "../src/learned-memory.js";

const ctx = { sessionId: "s1", workspace: "/repo" };

describe("learned memory: what may be kept", () => {
	it("rejects credentials and personal identifiers", () => {
		for (const text of [
			"Use token ghp_abcdefghijklmnopqrstuvwxyz0123 for pushes",
			"Set password: hunter2hunter2 in the config",
			// Built at run time so the fake key is not a literal the secret scan flags.
			`Deploy with ${["sk", "ant", "api03", "abcdefghijklmnopqrstuv"].join("-")}`,
			"Email me at someone@example.com when done",
			"Connect with postgres://user:pass@db.example.com/app",
			"Key is AKIAABCDEFGHIJKLMNOP for builds",
		])
			expect(normalizeLearnedRule(text), text).toBeUndefined();
		expect(looksSensitive("Prefer small, focused commits")).toBe(false);
	});

	it("normalizes to one clean line within bounds", () => {
		expect(normalizeLearnedRule("- Keep   MR descriptions\nshort")).toBe(
			"Keep MR descriptions short",
		);
		expect(normalizeLearnedRule("tiny")).toBeUndefined();
		expect(normalizeLearnedRule("x".repeat(400))).toBeUndefined();
	});

	it("treats rewordings with mostly shared words as the same rule", () => {
		expect(
			sameRule(
				"Keep merge request descriptions short",
				"Keep merge request descriptions short.",
			),
		).toBe(true);
		expect(
			sameRule("Keep merge request descriptions short", "Always run biome"),
		).toBe(false);
	});
});

describe("learned memory: reading the model's answer", () => {
	it("keeps only well-formed, safe rules, at most three", () => {
		const raw = `\`\`\`json
{"rules":[
 {"text":"Run biome before every commit","scope":"project","category":"tooling"},
 {"text":"short"},
 {"text":"Use token ghp_abcdefghijklmnopqrstuvwxyz0123 always"},
 {"text":"Run biome before every commit!","scope":"personal"},
 {"text":"Prefer concise answers without recaps"},
 {"text":"Never post progress updates on Jira"},
 {"text":"A fourth rule that is cut off by the cap"}
]}
\`\`\``;
		const found = parseLearnedCandidates(raw);
		expect(found.map((rule) => rule.text)).toEqual([
			"Run biome before every commit",
			"Prefer concise answers without recaps",
			"Never post progress updates on Jira",
		]);
		expect(found[0]?.scope).toBe("project");
	});

	it("returns nothing for garbage", () => {
		expect(parseLearnedCandidates("not json")).toEqual([]);
		expect(parseLearnedCandidates('{"rules":"x"}')).toEqual([]);
	});

	it("builds the learner input from the person's own messages only", () => {
		const prompt = learnerPrompt([
			{ role: "user", content: "please keep MR descriptions short" },
			{ role: "assistant", content: "SECRET ASSISTANT TEXT" },
			{ role: "tool", content: "SECRET TOOL OUTPUT" },
			{ role: "user", content: "and never comment on the Jira ticket" },
		]);
		expect(prompt).toContain("keep MR descriptions short");
		expect(prompt).not.toContain("SECRET");
		expect(
			learnerPrompt([{ role: "user", content: "only one message here" }]),
		).toBeUndefined();
	});
});

describe("learned memory: suggestions and decisions", () => {
	it("adds pending suggestions that no prompt carries until accepted", () => {
		const file = emptyLearnedMemory();
		file.enabled = true;
		const created = addSuggestions(
			file,
			[{ text: "Keep merge request descriptions short", scope: "personal" }],
			ctx,
		);
		expect(created).toHaveLength(1);
		expect(created[0]?.status).toBe("pending");
		expect(renderActiveLearned(file, "/repo")).toBeUndefined();
		acceptEntry(file, created[0]?.id ?? "");
		expect(renderActiveLearned(file, "/repo")).toBe(
			"- Keep merge request descriptions short",
		);
	});

	it("notices a repeat instead of duplicating it, and ranks by it", () => {
		const file = emptyLearnedMemory();
		addSuggestions(
			file,
			[{ text: "Prefer small focused commits", scope: "personal" }],
			ctx,
		);
		addSuggestions(
			file,
			[{ text: "Prefer small focused commits.", scope: "personal" }],
			{
				...ctx,
				sessionId: "s2",
			},
		);
		expect(file.entries).toHaveLength(1);
		expect(file.entries[0]?.observations).toBe(2);
		expect(file.entries[0]?.sources).toEqual(["s1", "s2"]);
	});

	it("never proposes again what was dismissed or what memory already says", () => {
		const file = emptyLearnedMemory();
		const [entry] = addSuggestions(
			file,
			[{ text: "Always add tests for new code", scope: "personal" }],
			ctx,
		);
		dismissEntry(file, entry?.id ?? "");
		expect(
			addSuggestions(
				file,
				[{ text: "Always add tests for new code", scope: "personal" }],
				{ ...ctx, sessionId: "s3" },
			),
		).toHaveLength(0);
		expect(pendingSuggestions(file)).toHaveLength(0);
		expect(
			addSuggestions(
				file,
				[{ text: "Never post updates on Jira tickets", scope: "personal" }],
				{
					...ctx,
					handwritten:
						"# HitchQuill memory\n- Never post updates on Jira tickets\n",
				},
			),
		).toHaveLength(0);
	});

	it("caps unreviewed suggestions", () => {
		const file = emptyLearnedMemory();
		const topics = [
			"alpha",
			"bravo",
			"charlie",
			"delta",
			"echo",
			"foxtrot",
			"golf",
			"hotel",
			"india",
			"juliet",
			"kilo",
			"lima",
			"mike",
			"november",
			"oscar",
			"papa",
			"quebec",
			"romeo",
			"sierra",
			"tango",
			"uniform",
			"victor",
			"whiskey",
		];
		for (const topic of topics)
			addSuggestions(
				file,
				[
					{
						text: `Prefer ${topic} style when naming things`,
						scope: "personal",
					},
				],
				ctx,
			);
		expect(pendingSuggestions(file).length).toBe(MAX_PENDING);
	});

	it("expires old unreviewed suggestions", () => {
		const file = emptyLearnedMemory();
		addSuggestions(
			file,
			[{ text: "Prefer concise answers please", scope: "personal" }],
			{
				...ctx,
				now: new Date("2026-01-01"),
			},
		);
		pruneLearned(file, new Date("2026-03-01"));
		expect(file.entries).toHaveLength(0);
	});

	it("keeps project rules to their own workspace", () => {
		const file = emptyLearnedMemory();
		file.enabled = true;
		const [entry] = addSuggestions(
			file,
			[{ text: "Run pnpm lint before pushing", scope: "project" }],
			ctx,
		);
		expect(entry?.scope).toBe("project");
		acceptEntry(file, entry?.id ?? "");
		expect(renderActiveLearned(file, "/repo")).toContain("pnpm lint");
		expect(renderActiveLearned(file, "/other")).toBeUndefined();
		// Without a workspace a project candidate is only personal.
		expect(
			addSuggestions(
				emptyLearnedMemory(),
				[{ text: "Use the monorepo layout", scope: "project" }],
				{ sessionId: "s9" },
			)[0]?.scope,
		).toBe("personal");
	});

	it("renders nothing while learning is off, and respects the budget", () => {
		const file = emptyLearnedMemory();
		const [entry] = addSuggestions(
			file,
			[{ text: "Prefer concise answers please", scope: "personal" }],
			ctx,
		);
		acceptEntry(file, entry?.id ?? "");
		expect(renderActiveLearned(file, "/repo")).toBeUndefined();
		file.enabled = true;
		expect(renderActiveLearned(file, "/repo", 10)).toBeUndefined();
		expect(renderActiveLearned(file, "/repo")).toBeDefined();
	});

	it("rejects editing an accepted rule into a secret", () => {
		const file = emptyLearnedMemory();
		const [entry] = addSuggestions(
			file,
			[{ text: "Prefer concise answers please", scope: "personal" }],
			ctx,
		);
		expect(() =>
			acceptEntry(file, entry?.id ?? "", {
				text: "token: ghp_abcdefghijklmnopqrstuvwxyz0123",
			}),
		).toThrow();
		expect(entry?.status).toBe("pending");
	});

	it("promotes to the hand-written memory without duplicating or overflowing", () => {
		expect(promoteToHandwritten("# Mine\n", "Prefer concise answers")).toEqual({
			text: "# Mine\n- Prefer concise answers\n",
		});
		expect(
			promoteToHandwritten(
				"- Prefer concise answers\n",
				"Prefer concise answers",
			),
		).toEqual({ error: "duplicate" });
		expect(
			promoteToHandwritten("x".repeat(3_990), "Prefer concise answers"),
		).toEqual({
			error: "full",
		});
	});
});

describe("learned memory: the file", () => {
	it("round-trips privately and survives a corrupt file", async () => {
		const directory = await mkdtemp(join(tmpdir(), "learned-"));
		const path = join(directory, "learned-memory.json");
		expect((await readLearnedMemory(path)).enabled).toBe(false);
		await updateLearnedMemory((file) => {
			file.enabled = true;
			addSuggestions(
				file,
				[{ text: "Prefer concise answers please", scope: "personal" }],
				ctx,
			);
		}, path);
		expect((await stat(path)).mode & 0o777).toBe(0o600);
		const read = await readLearnedMemory(path);
		expect(read.enabled).toBe(true);
		expect(read.entries).toHaveLength(1);
		const { writeFile } = await import("node:fs/promises");
		await writeFile(path, "{broken", "utf8");
		expect((await readLearnedMemory(path)).entries).toEqual([]);
		expect(await readFile(path, "utf8")).toBe("{broken");
	});
});

describe("learned memory: organisation policy", () => {
	it("blocks learning, turns it off, and keeps accepted rules out of prompts", async () => {
		const directory = await mkdtemp(join(tmpdir(), "learned-policy-"));
		const path = join(directory, "learned-memory.json");
		await updateLearnedMemory((file) => {
			file.enabled = true;
			const [entry] = addSuggestions(
				file,
				[{ text: "Prefer concise answers please", scope: "personal" }],
				ctx,
			);
			acceptEntry(file, entry?.id ?? "");
		}, path);
		expect(
			renderActiveLearned(await readLearnedMemory(path), "/repo"),
		).toBeDefined();

		await setLearningBlocked(true, path);
		const blocked = await readLearnedMemory(path);
		expect(blocked.blocked).toBe(true);
		expect(blocked.enabled).toBe(false);
		expect(learningActive(blocked)).toBe(false);
		expect(renderActiveLearned(blocked, "/repo")).toBeUndefined();

		// Lifting the block does not turn learning back on by itself.
		await setLearningBlocked(false, path);
		const lifted = await readLearnedMemory(path);
		expect(lifted.blocked).toBeUndefined();
		expect(learningActive(lifted)).toBe(false);
	});

	it("is quiet when nothing changes", async () => {
		const directory = await mkdtemp(join(tmpdir(), "learned-policy-"));
		const path = join(directory, "learned-memory.json");
		await setLearningBlocked(false, path);
		await expect(stat(path)).rejects.toThrow();
	});
});
