import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readChatFolders } from "@shell/chatFolders";
import { afterEach, describe, expect, it } from "vitest";
import { fileSlackChat, SLACK_FOLDER } from "./slack-bridge.js";
import { archivedNow, autoArchiveFolderIds } from "./workspace.js";

const DAY = 86_400_000;
const now = Date.parse("2026-12-30T12:00:00Z");
const ago = (days: number) => new Date(now - days * DAY).toISOString();

const folders = [
	{ id: "slack", name: "From Slack" },
	{ id: "sched", name: "Scheduled tasks" },
	{ id: "sweep", name: "MR sweep", parentId: "sched" },
	{ id: "mine", name: "MR Reviews" },
];
const auto = new Map([["c", autoArchiveFolderIds(folders)]]);
const chat = (
	id: string,
	days: number,
	folderId?: string,
	status = "done",
) => ({
	id,
	updatedAt: ago(days),
	status,
	city: "c",
	...(folderId ? { folderId } : {}),
});

describe("chats that archive themselves", () => {
	it("takes the Slack and scheduled folders and their subfolders only", () => {
		expect([...autoArchiveFolderIds(folders).keys()].sort()).toEqual(
			["slack", "sched", "sweep"].sort(),
		);
	});

	it("archives quiet chats there, not running ones or the person's own", () => {
		const { record, changed } = archivedNow(
			{},
			[
				chat("old-slack", 8, "slack"),
				chat("old-sweep", 30, "sweep"),
				// A Slack conversation goes once it is quiet for an hour; a
				// scheduled task's run stays a week.
				chat("hour-slack", 61 / 1440, "slack"),
				chat("new-slack", 50 / 1440, "slack"),
				chat("new-sweep", 2, "sweep"),
				chat("running", 9, "slack", "running"),
				chat("asking", 9, "slack", "waiting_approval"),
				chat("mine", 60, "mine"),
				chat("top", 60),
			],
			auto,
			now,
		);
		expect(changed).toBe(true);
		expect(Object.keys(record).sort()).toEqual([
			"hour-slack",
			"old-slack",
			"old-sweep",
		]);
	});

	it("brings a chat back when something new happens in it", () => {
		const { record, changed } = archivedNow(
			{ revived: ago(3), still: ago(1), away: ago(1) },
			[chat("revived", 1, "slack"), chat("still", 2, "mine")],
			auto,
			now,
		);
		expect(changed).toBe(true);
		// "revived" changed after it was archived; "away" is on a computer that
		// is off, so it keeps its mark.
		expect(Object.keys(record).sort()).toEqual(["away", "still"]);
		expect(
			archivedNow(record, [chat("still", 2, "mine")], auto, now).changed,
		).toBe(false);
	});
});

describe("filing a chat from Slack", () => {
	const made: string[] = [];
	afterEach(async () => {
		for (const dir of made.splice(0))
			await rm(dir, { recursive: true, force: true });
	});

	it("puts it in the project's From Slack folder, made once", async () => {
		const root = await mkdtemp(join(tmpdir(), "slack-file-"));
		made.push(root);
		fileSlackChat(root, "s1");
		fileSlackChat(root, "s2");
		const layout = readChatFolders(root, true);
		const slack = layout.folders.filter((item) => item.name === SLACK_FOLDER);
		expect(slack).toHaveLength(1);
		expect(layout.membership).toEqual({ s1: slack[0]?.id, s2: slack[0]?.id });
	});
});
