import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	deliverablesOf,
	foldersCommandEntered,
	type HistoryFinds,
	jiraDetailsInTranscript,
	jiraNeedsSignIn,
	madeFilesIn,
	madeKindOf,
	mergeRequestsInTranscript,
	readHistory,
	reviewTranscript,
	withRegistryLinks,
	withTranscriptDetails,
} from "./review.js";

type Saved = Parameters<typeof reviewTranscript>[0][number];

const AT = "2026-12-01T10:00:00.000Z";
const call = (
	id: string,
	tool: string,
	args: Record<string, unknown>,
	createdAt = AT,
): Saved =>
	({
		id: `m-${id}`,
		role: "assistant",
		content: "",
		runId: "r1",
		createdAt,
		toolRequest: { id, tool, arguments: args },
	}) as unknown as Saved;
const result = (id: string, content: string): Saved =>
	({
		id: `m-${id}-r`,
		role: "tool",
		toolCallId: id,
		content,
	}) as unknown as Saved;
const reply = (content: string): Saved =>
	({
		id: `m-${content.length}`,
		role: "assistant",
		content,
	}) as unknown as Saved;

const GL = "https://gitlab.example.com";
const MR = (project: string, iid: number) =>
	`${GL}/${project}/-/merge_requests/${iid}`;

describe("merge requests a chat worked on", () => {
	it("finds created, linked, delegated and viewed ones, not listed ones", () => {
		const found = mergeRequestsInTranscript([
			// Created with glab inside a shell wrapper.
			call("c1", "run", {
				command: "sh",
				args: ["-c", "cd ~/orders && glab mr create --draft --title 'X'"],
			}),
			result(
				"c1",
				`Creating draft merge request\n${MR("team/orders", 4016)}\n`,
			),
			// Named in a reply to the person.
			reply(`Opened ${MR("team/web", 21056)} for the panel.`),
			// A sub-agent told to work on one.
			call("t1", "task", {
				description: "Fix CI",
				prompt: `Push the fix to ${MR("team/search", 492)}`,
			}),
			result("t1", "Done."),
			// `glab mr view 3595` prints that one (and links to others).
			call("v1", "run", {
				command: "glab",
				args: ["mr", "view", "3595", "--output", "json"],
			}),
			result(
				"v1",
				`{"web_url":"${MR("team/orders", 3595)}","description":"see ${MR("team/orders", 1)}"}`,
			),
			// A list and the browser's tabs name merge requests nobody worked on.
			call("l1", "run", { command: "glab", args: ["mr", "list"] }),
			result("l1", `${MR("team/orders", 7)}\n${MR("team/orders", 8)}`),
			call("b1", "browser", { action: "tabs" }),
			result("b1", `{"tabs":[{"url":"${MR("team/other", 9)}"}]}`),
			// A failed view counts for nothing.
			call("f1", "run", { command: "glab", args: ["mr", "view", "10"] }),
			result("f1", `Tool failed: ${MR("team/orders", 10)}`),
		]);
		expect([...new Set(found)].sort()).toEqual(
			[
				MR("team/orders", 4016),
				MR("team/web", 21056),
				MR("team/search", 492),
				MR("team/orders", 3595),
			].sort(),
		);
	});

	it("reads the merge request a mergeRequest call summarised", () => {
		expect(
			mergeRequestsInTranscript([
				call("s1", "mergeRequest", {
					action: "summary",
					url: MR("team/web", 21056),
				}),
				result("s1", `{"url": "${MR("team/web", 21056)}"}`),
			]),
		).toContain(MR("team/web", 21056));
	});
});

describe("Jira tickets the chat read", () => {
	const issue = JSON.stringify({
		content: [
			{
				type: "text",
				text: JSON.stringify({
					data: {
						key: "PROJ-1968",
						fields: {
							summary: "Page context",
							status: {
								name: "In Progress",
								statusCategory: { key: "indeterminate" },
							},
						},
					},
				}),
			},
		],
	});

	it("keeps the summary and status from the chat's own reads", () => {
		const details = jiraDetailsInTranscript([
			call("j1", "mcpTool", {
				serverId: "catalog-atlassian",
				name: "getJiraIssue",
				arguments: { cloudId: "c", issueIdOrKey: "PROJ-1968" },
			}),
			result("j1", issue),
		]);
		expect(details.get("PROJ-1968")).toMatchObject({
			title: "Page context",
			status: "In Progress",
			statusCategory: "inprogress",
		});
	});

	it("fills what Jira's own read left out, and says when to connect", () => {
		expect(
			withTranscriptDetails(
				{ key: "A-1", error: "No enabled tool server named atlassian" },
				{ title: "From the chat", status: "Done" },
			),
		).toMatchObject({ key: "A-1", title: "From the chat", status: "Done" });
		expect(
			withTranscriptDetails({ key: "A-1", title: "Live" }, { title: "Old" })
				.title,
		).toBe("Live");
		expect(
			jiraNeedsSignIn(
				"No enabled tool server named atlassian or jira was found",
			),
		).toBe(true);
		expect(jiraNeedsSignIn("Failed reading the ticket: 401 Unauthorized")).toBe(
			true,
		);
		expect(jiraNeedsSignIn("Failed reading the ticket: timeout")).toBe(false);
		expect(jiraNeedsSignIn(undefined)).toBe(false);
	});
});

describe("what a chat made", () => {
	// Not under the system's temporary folder: files there are scratch work.
	const root = mkdtempSync(join(process.cwd(), ".made-test-"));
	afterAll(() => rmSync(root, { recursive: true, force: true }));
	const city = join(root, "city");
	const worktree = join(root, "worktree");
	for (const folder of [
		join(city, "canvases", "media"),
		join(city, "artifacts"),
		join(worktree, ".hitchquill", "browser-artifacts"),
	])
		mkdirSync(folder, { recursive: true });
	const at = Date.parse(AT);
	const file = (path: string) => {
		writeFileSync(path, "x");
		const when = new Date(at + 60_000);
		utimesSync(path, when, when);
		return path;
	};
	const canvas = file(join(city, "canvases", "showcase.html"));
	const share = file(join(city, "canvases", "showcase-share.html"));
	const video = file(join(city, "canvases", "media", "hero.mp4"));
	const page = file(join(city, "artifacts", "demo.html"));
	const shot = file(
		join(worktree, ".hitchquill", "browser-artifacts", "a.png"),
	);

	it("groups canvases, pages and videos, leaving tool folders out", () => {
		expect(madeKindOf(canvas)).toBe("canvas");
		expect(madeKindOf(join(root, "x.canvas.tsx"))).toBe("canvas");
		expect(madeKindOf(page)).toBe("page");
		expect(madeKindOf(video)).toBe("video");
		expect(madeKindOf(shot)).toBeUndefined();
		// A chat's own worktree lives in a tool folder, and is a repository.
		for (const tool of [".hitchquill", ".claude"]) {
			const tree = `/code/app/${tool}/worktrees/fix-1`;
			expect(madeKindOf(`${tree}/report.html`)).toBe("page");
			expect(madeKindOf(`${tree}/.hitchquill/shot.png`)).toBeUndefined();
			expect(madeKindOf(`/code/app/${tool}/shot.png`)).toBeUndefined();
		}
		expect(madeKindOf(join(root, "main.py"))).toBeUndefined();
	});

	it("knows the folders a script moved into", () => {
		expect(
			foldersCommandEntered("sh -c cd /a/b && ls; cd 'c d' ; (cd $X) && cd -"),
		).toEqual(["/a/b", "c d"]);
	});

	it("finds files written, made by commands and named in replies, under any base", () => {
		const transcript = reviewTranscript([
			// Relative to the city's folder, not the worktree.
			call("w1", "writeFile", { path: "canvases/showcase.html", content: "" }),
			result("w1", "ok"),
			// A script run after moving into the canvases folder.
			call("r1", "run", {
				command: "sh",
				args: [
					"-c",
					`cd ${join(city, "canvases")} && node build.mjs showcase-share.html media/hero.mp4`,
				],
			}),
			result("r1", "built"),
			reply(`The demo is in \`${page}\`.`),
			// The browser tool's own screenshot is not something made.
			call("r2", "run", { command: "open", args: [shot] }),
			result("r2", ""),
		]);
		const bases = [worktree, city];
		const made = madeFilesIn(transcript, bases);
		expect(made.map((item) => item.path).sort()).toEqual(
			[canvas, share, video, page].sort(),
		);
		const items = deliverablesOf(made, [], bases, new Set([page]));
		expect(
			Object.fromEntries(
				["canvas", "video", "page"].map((kind) => [
					kind,
					items.filter((item) => item.kind === kind).length,
				]),
			),
		).toEqual({ canvas: 2, video: 1, page: 0 });
	});
});

describe("reading a chat's older history", () => {
	/** A daemon whose archive holds `messages`, served newest first, `size`
	 * at a time, in segments of `segment` messages. */
	const daemon = (messages: Saved[], size: number, segment: number) => {
		const asked: Array<{ sequence: number; index: number } | undefined> = [];
		return {
			asked,
			client: {
				async getSessionHistoryPage(params: {
					cursor?: { sequence: number; index: number };
					limit?: number;
				}) {
					asked.push(params.cursor);
					const end = params.cursor
						? params.cursor.sequence * segment + params.cursor.index + 1
						: messages.length;
					const start = Math.max(0, end - size);
					const next = start - 1;
					return {
						messages: messages.slice(start, end) as never,
						hasMore: start > 0,
						...(start > 0
							? {
									nextCursor: {
										sequence: Math.floor(next / segment),
										index: next % segment,
									},
								}
							: {}),
					};
				},
			},
		};
	};
	const empty = (): HistoryFinds => ({
		mrs: [],
		tickets: [],
		details: {},
		made: [],
		published: [],
	});
	// A merge request whose command and output fall on two pages.
	const archive: Saved[] = [
		reply("Starting."),
		call("c1", "run", { command: "glab", args: ["mr", "create"] }),
		result("c1", MR("team/orders", 3595)),
		reply(`Later: ${MR("team/orders", 4016)}`),
		reply("More."),
		reply("Even more."),
	];

	it("reads every page once, pairs requests with results, and keeps it", async () => {
		const { client } = daemon(archive, 2, 2);
		const saved: HistoryFinds[] = [];
		const finds = await readHistory(
			client,
			"s1",
			2,
			empty(),
			[],
			async (next) => {
				saved.push(next);
			},
			async () => undefined,
		);
		expect(finds.mrs.sort()).toEqual(
			[MR("team/orders", 3595), MR("team/orders", 4016)].sort(),
		);
		expect(finds.through).toBe(2);
		expect(finds.resume).toBeUndefined();
		expect(saved.at(-1)).toEqual(finds);
	});

	it("reads only the segments added since the last read", async () => {
		const { client, asked } = daemon(archive, 2, 2);
		const finds = await readHistory(
			client,
			"s1",
			2,
			{ ...empty(), through: 1 },
			[],
			async () => undefined,
			async () => undefined,
		);
		// Segment 2 alone: one page, then the cursor points into segment 1.
		expect(asked).toEqual([undefined]);
		expect(finds.through).toBe(2);
		expect(finds.mrs).toEqual([]);
	});
});

describe("withRegistryLinks", () => {
	it("marks a file published from elsewhere, on the current server", () => {
		const base = mkdtempSync(join(tmpdir(), "made-links-"));
		mkdirSync(join(base, ".hitchquill"), { recursive: true });
		const path = join(base, "canvases", "show.html");
		mkdirSync(join(base, "canvases"), { recursive: true });
		writeFileSync(path, "<html></html>");
		const old = new Date(Date.now() - 3_600_000);
		utimesSync(path, old, old);
		writeFileSync(
			join(base, ".hitchquill", "artifacts.json"),
			JSON.stringify({
				version: 1,
				artifacts: {
					"canvases/show.html": {
						artifactId: "abc",
						serverUrl: "https://old.example.com",
						url: "https://old.example.com/artifact/abc",
						publishedAt: new Date().toISOString(),
					},
				},
			}),
		);
		const [item] = withRegistryLinks(
			[
				{
					id: `file:${path}`,
					kind: "canvas",
					title: "Show",
					path,
					action: "created",
					at: Date.now(),
				} as never,
			],
			[base],
			"https://new.example.com",
		);
		expect(item?.shared).toBe("https://new.example.com/artifact/abc");
		expect(item?.changed).toBe(false);
	});
});
