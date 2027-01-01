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

	it("archives quiet scheduled runs, not running ones or the person's own", () => {
		const { record, changed } = archivedNow(
			{},
			[
				chat("old-sweep", 30, "sweep"),
				chat("new-sweep", 2, "sweep"),
				chat("running-sweep", 9, "sweep", "running"),
				chat("mine", 60, "mine"),
				chat("top", 60),
			],
			auto,
			now,
		);
		expect(changed).toBe(true);
		expect(Object.keys(record)).toEqual(["old-sweep"]);
	});

	it("keeps Slack's chats out of the list, new, running or answered again", () => {
		const { record, changed } = archivedNow(
			{ answered: ago(3) },
			[
				chat("new", 0, "slack"),
				chat("running", 0, "slack", "running"),
				chat("answered", 1, "slack"),
			],
			auto,
			now,
		);
		expect(changed).toBe(true);
		expect(Object.keys(record).sort()).toEqual(["answered", "new", "running"]);
		expect(record.answered).toBe(ago(3));
	});

	it("brings a chat back when something new happens in it", () => {
		const { record, changed } = archivedNow(
			{ revived: ago(3), still: ago(1), away: ago(1) },
			[chat("revived", 1, "sweep"), chat("still", 2, "mine")],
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

	it("keeps a chat archived when it is only opened, not added to", () => {
		// Opening it wrote the session (updatedAt is now), but its last
		// message is older than the archive mark.
		const opened = { ...chat("opened", 0, "mine"), activityAt: ago(5) };
		const { record, changed } = archivedNow(
			{ opened: ago(3) },
			[opened],
			auto,
			now,
		);
		expect(changed).toBe(false);
		expect(Object.keys(record)).toEqual(["opened"]);
		const answered = { ...opened, activityAt: ago(1) };
		expect(
			Object.keys(archivedNow(record, [answered], auto, now).record),
		).toEqual([]);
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
