import { describe, expect, it } from "vitest";
import {
	CLOSING_REPORT_NOTE,
	mergeRequestDescription,
	mergeRequestTitle,
	openMergeRequest,
} from "./merge-request.js";

const input = {
	repository: "https://gitlab.example/group/sub/project.git",
	token: "glpat-secret",
	sourceBranch: "jdoe-PROJ-1520-linker-cloud-add-comment",
	targetBranch: "jdoe-PROJ-1520-linker",
	objective: "add a one-line comment at the top of README.md",
	model: "databricks-claude-sonnet-5-5",
};

type Call = { url: string; init: RequestInit };
function fakeFetch(answers: Array<{ status: number; body: unknown } | Error>): {
	fetch: typeof globalThis.fetch;
	calls: Call[];
} {
	const calls: Call[] = [];
	const fetch = (async (url: string, init: RequestInit = {}) => {
		calls.push({ url: String(url), init });
		const answer = answers.shift();
		if (!answer) throw new Error("unexpected request");
		if (answer instanceof Error) throw answer;
		return new Response(JSON.stringify(answer.body), {
			status: answer.status,
			headers: { "content-type": "application/json" },
		});
	}) as typeof globalThis.fetch;
	return { fetch, calls };
}

describe("opening a merge request for a finished task", () => {
	it("opens a draft into the branch the chat was on, as the person", async () => {
		const { fetch, calls } = fakeFetch([
			{
				status: 201,
				body: { web_url: "https://gitlab.example/g/p/-/merge_requests/9" },
			},
		]);
		const result = await openMergeRequest({ ...input, fetch });
		expect(result).toEqual({
			url: "https://gitlab.example/g/p/-/merge_requests/9",
		});
		expect(calls[0]?.url).toBe(
			"https://gitlab.example/api/v4/projects/group%2Fsub%2Fproject/merge_requests",
		);
		const headers = calls[0]?.init.headers as Record<string, string>;
		expect(headers.authorization).toBe("Bearer glpat-secret");
		const body = JSON.parse(String(calls[0]?.init.body));
		expect(body).toMatchObject({
			source_branch: input.sourceBranch,
			target_branch: input.targetBranch,
			remove_source_branch: false,
		});
		expect(body.title).toBe(
			"Draft: add a one-line comment at the top of README.md",
		);
		expect(body.description).toContain("databricks-claude-sonnet-5-5");
		// The token is never in what is sent as content.
		expect(JSON.stringify(body)).not.toContain("glpat-secret");
	});

	it("uses the merge request that is already open for the branch", async () => {
		const { fetch, calls } = fakeFetch([
			{
				status: 409,
				body: { message: ["Another open merge request already exists"] },
			},
			{
				status: 200,
				body: [{ web_url: "https://gitlab.example/g/p/-/merge_requests/4" }],
			},
		]);
		const result = await openMergeRequest({ ...input, fetch });
		expect(result.url).toBe("https://gitlab.example/g/p/-/merge_requests/4");
		expect(calls[1]?.url).toContain(
			"source_branch=jdoe-PROJ-1520-linker-cloud-add-comment",
		);
	});

	it("says what GitLab said when it refuses, and never throws", async () => {
		const refused = await openMergeRequest({
			...input,
			fetch: fakeFetch([
				{
					status: 403,
					body: {
						message: "403 Forbidden - not allowed to create merge requests",
					},
				},
			]).fetch,
		});
		expect(refused).toEqual({
			error:
				"GitLab answered 403: 403 Forbidden - not allowed to create merge requests",
		});
		const down = await openMergeRequest({
			...input,
			fetch: fakeFetch([new Error("connect ETIMEDOUT")]).fetch,
		});
		expect(down.error).toMatch(/could not reach GitLab: connect ETIMEDOUT/);
		const notHttps = await openMergeRequest({
			...input,
			repository: "ssh://git@gitlab.example/g/p.git",
			fetch: fakeFetch([]).fetch,
		});
		expect(notHttps.error).toMatch(/not https/);
	});

	it("will not hand on a link that is not https", async () => {
		const result = await openMergeRequest({
			...input,
			fetch: fakeFetch([
				{ status: 201, body: { web_url: "javascript:alert(1)" } },
			]).fetch,
		});
		expect(result.url).toBeUndefined();
		expect(result.error).toBeDefined();
	});
});

describe("what the merge request says", () => {
	it("is a short draft title from the task", () => {
		expect(mergeRequestTitle("fix the flaky test\nmore detail")).toBe(
			"Draft: fix the flaky test",
		);
		expect(mergeRequestTitle("x".repeat(200))).toMatch(/^Draft: x{71}…$/);
		expect(mergeRequestTitle("   ")).toBe("Draft: Cloud task");
	});

	it("reads a plan as its goal, not as its lead-in and first heading", () => {
		const plan = `Carry out this plan:

## Goal
Make the MR a cloud task opens read like one you would write: a short plain title, and a concise description.

## Today
- stuff`;
		const title = mergeRequestTitle(plan);
		expect(title).toMatch(/^Draft: Make the MR a cloud task opens read like/);
		expect(title).not.toMatch(/Carry out|## |Goal/);
		expect(title.length).toBeLessThanOrEqual("Draft: ".length + 72);
		// Cut at a word, not in the middle of one.
		expect(title).toMatch(/ [a-z]+…$/);
	});

	it("tells the agent how to end, so there is a report to write from", () => {
		expect(CLOSING_REPORT_NOTE).toMatch(/what changed, why/);
		expect(CLOSING_REPORT_NOTE).toMatch(/verified/);
	});

	it("names the task, the branches, the model, and the snapshot it started from", () => {
		const text = mergeRequestDescription({
			objective: "add a comment",
			sourceBranch: "a-cloud-x",
			targetBranch: "a",
			model: "m",
			startBranch: "a-cloud-x-start",
		});
		expect(text).toContain("add a comment");
		expect(text).toContain("`a-cloud-x` into `a`");
		expect(text).toContain("**Model:** m");
		expect(text).toContain("`a-cloud-x-start`");
		expect(text).toContain("not committed");
		expect(
			mergeRequestDescription({
				objective: "o",
				sourceBranch: "s",
				targetBranch: "t",
			}),
		).not.toContain("Started from");
	});

	const report = [
		"Replaced the title and description templates with ones built from the task's goal and its closing report.",
		"",
		"Why: the old text was the whole plan.",
		"",
		"Verification: cloud-worker tests pass; not run against a live GitLab.",
		"",
		"Result: done",
	].join("\n");

	it("has the change, why, and verification, and keeps the task folded away", () => {
		const plan =
			"Carry out this plan:\n\n## Goal\nMake the MR read like a person wrote it.\n\n## Today\n- long";
		const text = mergeRequestDescription({
			objective: plan,
			sourceBranch: "a-cloud-x",
			targetBranch: "a",
			model: "m",
			startBranch: "a-cloud-x-start",
			closingText: report,
			files: ["a.ts", "b.ts"],
		});
		const section = (name: string) =>
			text.split(`**${name}**`)[1]?.split("\n\n**")[0] ?? "";
		expect(section("Change")).toContain("Replaced the title and description");
		expect(section("Change")).toContain("Files (2): `a.ts`, `b.ts`");
		expect(section("Change")).not.toContain("cloud-worker tests");
		expect(section("Why")).toContain("Make the MR read like a person wrote it");
		expect(section("Verification")).toContain("cloud-worker tests pass");
		expect(text).toContain("`a-cloud-x` into `a`");
		expect(text).toContain("**Model:** m");
		expect(text).toContain("`a-cloud-x-start`");
		// The original task is there, folded, and the text stays short.
		expect(text).toMatch(/<details>\s*<summary>The original task<\/summary>/);
		expect(text.indexOf("## Today")).toBeGreaterThan(text.indexOf("<details>"));
		expect(text.length).toBeLessThan(1_500);
	});

	it("says the verification was not stated when the report has none", () => {
		const text = mergeRequestDescription({
			objective: "fix the parser",
			sourceBranch: "s",
			targetBranch: "t",
			closingText: "Fixed the parser so it accepts empty input.",
		});
		expect(text).toContain("**Verification**\n\nnot stated by the task");
		expect(text).toContain("Fixed the parser so it accepts empty input.");
	});

	it("falls back to the task as given when there is no closing text", () => {
		for (const closingText of [undefined, "", "  \n "]) {
			const text = mergeRequestDescription({
				objective: "add a comment",
				sourceBranch: "s",
				targetBranch: "t",
				...(closingText === undefined ? {} : { closingText }),
			});
			expect(text).toContain("**The task**");
			expect(text).toContain("add a comment");
			expect(text).not.toContain("**Verification**");
			expect(text).not.toContain("<details>");
		}
	});

	it("trims a very long closing message", () => {
		const long = `${"word ".repeat(2_000)}\n\nVerification: ${"checked ".repeat(500)}`;
		const text = mergeRequestDescription({
			objective: "o",
			sourceBranch: "s",
			targetBranch: "t",
			closingText: long,
		});
		const change = text.split("**Change**")[1]?.split("\n\n**")[0] ?? "";
		expect(change.length).toBeLessThanOrEqual(1_510);
		expect(change).toMatch(/…$/);
		expect(text.length).toBeLessThan(2_600);
	});

	it("reads bullets as the change, and a verification heading as the verification", () => {
		const text = mergeRequestDescription({
			objective: "o",
			sourceBranch: "s",
			targetBranch: "t",
			closingText:
				"- Added the helper\n- Used it in the title\n\n## Verification\n- unit tests pass\n\n## Notes\nmore",
		});
		expect(text).toContain("- Added the helper\n- Used it in the title");
		expect(text).toContain("**Verification**\n\n- unit tests pass");
		expect(text).not.toContain("more\n\n**Branch");
	});
});

it("preserves unverified and limitation sections instead of claiming they passed", () => {
	const description = mergeRequestDescription({
		objective: "Fix layout",
		sourceBranch: "fix",
		targetBranch: "main",
		closingText:
			"Changed the modal layout.\n\nVerification: unit tests pass\nNot verified: end-to-end browser flow\nLimitations: mobile viewport needs review",
	});
	expect(description).toContain("**Verification**\n\n- unit tests pass");
	expect(description).toContain(
		"**Not verified**\n\n- end-to-end browser flow",
	);
	expect(description).toContain(
		"**Limitations**\n\n- mobile viewport needs review",
	);
});

it("preserves unverified headings with multi-line reports", () => {
	const description = mergeRequestDescription({
		objective: "Fix layout",
		sourceBranch: "fix",
		targetBranch: "main",
		closingText:
			"Changed layout.\n\n## Unverified\n\n- Browser flow\n- Mobile layout\n\n## Tests\n\n- Unit tests pass",
	});
	expect(description).toContain(
		"**Not verified**\n\n- Browser flow\n- Mobile layout",
	);
	expect(description).toContain("**Verification**\n\n- Unit tests pass");
});
