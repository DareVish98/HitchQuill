import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	parseResumeMarker,
	RESUME_MARKER,
	resumeAfterUpdate,
	resumeMarkerPath,
} from "./resume-after-update.js";

const made: string[] = [];
afterEach(() => {
	for (const dir of made.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

const STOPPED = Date.parse("2026-12-22T10:00:00Z");

function session(
	id: string,
	runs: Array<{ status: string; updatedAt: string }>,
	contextMetadata: Record<string, unknown> = {},
) {
	return { id, runs, contextMetadata };
}

function marker(text: string): string {
	const dir = mkdtempSync(join(tmpdir(), "hq-resume-"));
	made.push(dir);
	const path = join(dir, RESUME_MARKER);
	writeFileSync(path, text);
	return path;
}

describe("resume after update", () => {
	it("reads the installer's marker", () => {
		expect(parseResumeMarker("stopped 1798452000\n/a\n/b\n/a\n\n")).toEqual({
			stoppedAt: 1798452000_000,
			folders: ["/a", "/b"],
		});
		expect(parseResumeMarker("nonsense\n/a\n")).toBeUndefined();
		expect(resumeMarkerPath({ HITCHQUILL_STATE_HOME: "/state" })).toBe(
			"/state/.hitchquill/daemon/resume-after-update",
		);
	});

	it("resumes the chats the update interrupted, once", async () => {
		const path = marker(`stopped ${STOPPED / 1000}\n/work/app\n/work/gone\n`);
		const resumed: string[] = [];
		const opened: string[] = [];
		const client = async (folder: string) => {
			opened.push(folder);
			if (folder === "/work/gone") throw new Error("not a folder");
			return {
				listSessions: async () => [
					// Cut short by the update.
					session("busy", [
						{ status: "completed", updatedAt: "2026-12-22T09:00:00Z" },
						{ status: "interrupted", updatedAt: "2026-12-22T10:00:05Z" },
					]),
					// Interrupted last week: the person left it.
					session("old", [
						{ status: "interrupted", updatedAt: "2026-12-15T10:00:00Z" },
					]),
					session("done", [
						{ status: "completed", updatedAt: "2026-12-22T09:59:00Z" },
					]),
					// An orchestration step: its orchestrator restarts it.
					session(
						"step",
						[{ status: "interrupted", updatedAt: "2026-12-22T10:00:05Z" }],
						{ orchestrationChild: true },
					),
				],
				resumeSession: async (params: { sessionId: string }) => {
					resumed.push(params.sessionId);
					return {
						sessionId: params.sessionId,
						runId: "r",
						queued: false,
						events: (async function* () {})(),
						cancel: async () => undefined,
					};
				},
			};
		};
		const logs: string[] = [];
		const count = await resumeAfterUpdate({
			markerPath: path,
			client: client as never,
			log: (message) => logs.push(message),
			now: STOPPED + 30_000,
		});
		expect(count).toBe(1);
		expect(resumed).toEqual(["busy"]);
		expect(opened).toEqual(["/work/app", "/work/gone"]);
		expect(logs.join("\n")).toContain("/work/gone");
		expect(existsSync(path)).toBe(false);
		// The marker is gone: the next launch resumes nothing.
		expect(
			await resumeAfterUpdate({
				markerPath: path,
				client: client as never,
				log: () => {},
			}),
		).toBe(0);
	});

	it("leaves the chats of an update whose app was not opened for a day", async () => {
		const path = marker(`stopped ${STOPPED / 1000}\n/work/app\n`);
		let asked = false;
		const count = await resumeAfterUpdate({
			markerPath: path,
			client: async () => {
				asked = true;
				throw new Error("not reached");
			},
			log: () => {},
			now: STOPPED + 2 * 24 * 3_600_000,
		});
		expect(count).toBe(0);
		expect(asked).toBe(false);
		expect(existsSync(path)).toBe(false);
	});
});
