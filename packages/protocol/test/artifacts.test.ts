import { describe, expect, it } from "vitest";
import {
	AgentEvent,
	ArtifactPublishParams,
	ArtifactPublishResult,
	Message,
	RunArtifact,
	ToolRequest,
} from "../src/index.ts";

describe("HitchQuill Artifacts protocol", () => {
	it("accepts the publishArtifact tool request", () => {
		expect(
			ToolRequest.parse({
				id: "tool-1",
				tool: "publishArtifact",
				path: "artifacts/report.html",
				title: "Report",
				visibility: "org",
				artifactId: "Abc123_-xyz",
			}),
		).toMatchObject({ tool: "publishArtifact", visibility: "org" });
		expect(() =>
			ToolRequest.parse({
				id: "tool-1",
				tool: "publishArtifact",
				path: "artifacts/report.html",
				visibility: "public",
			}),
		).toThrow();
		expect(() =>
			ToolRequest.parse({
				id: "tool-1",
				tool: "publishArtifact",
				path: "a.html",
				artifactId: "../../etc",
			}),
		).toThrow();
		expect(
			Message.parse({
				id: "m1",
				role: "assistant",
				content: "",
				createdAt: "2026-10-20T00:00:00.000Z",
				toolRequest: { id: "t", tool: "publishArtifact", arguments: {} },
			}).toolRequest?.tool,
		).toBe("publishArtifact");
	});

	it("defines the artifact agent event contract", () => {
		const event = {
			type: "artifact",
			action: "published",
			sessionId: "s1",
			runId: "r1",
			path: "artifacts/report.html",
			title: "Report",
			url: "https://hitchquill.example.com/artifact/Abc123xyz",
			artifactId: "Abc123xyz",
			version: 1,
			visibility: "private",
			publishedAt: "2026-10-20T00:00:00.000Z",
		};
		expect(AgentEvent.parse(event)).toEqual(event);
		const { runId: _runId, ...withoutRun } = event;
		expect(
			AgentEvent.parse({ ...withoutRun, action: "updated" }),
		).toMatchObject({ action: "updated" });
		expect(() => AgentEvent.parse({ ...event, url: "not a url" })).toThrow();
		expect(() => AgentEvent.parse({ ...event, version: 0 })).toThrow();
	});

	it("adds an optional url to run artifacts and validates RPC payloads", () => {
		expect(
			RunArtifact.parse({
				id: "artifact-1",
				kind: "report",
				uri: "artifacts/report.html",
				url: "https://hitchquill.example.com/artifact/Abc123xyz",
				createdAt: "2026-10-20T00:00:00.000Z",
			}).url,
		).toBe("https://hitchquill.example.com/artifact/Abc123xyz");
		expect(ArtifactPublishParams.parse({ path: "a.html" })).toEqual({
			path: "a.html",
		});
		expect(
			ArtifactPublishResult.parse({
				action: "updated",
				artifactId: "Abc123xyz",
				url: "https://hitchquill.example.com/artifact/Abc123xyz",
				version: 2,
				visibility: "org",
				title: "Report",
				path: "artifacts/report.html",
				publishedAt: "2026-10-20T00:00:00.000Z",
				files: ["artifacts/report.html"],
				sizeBytes: 10,
			}).version,
		).toBe(2);
	});
});
