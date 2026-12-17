import { describe, expect, it } from "vitest";
import { clientScopeAllows, workerScopeAllows } from "./auth.js";

describe("who may reach the file routes", () => {
	it("lets a pod fetch its own run's files and save its own outputs, nothing wider", () => {
		expect(workerScopeAllows("r1", "GET", "/v1/agent-runs/r1/bundle")).toBe(
			true,
		);
		expect(workerScopeAllows("r1", "POST", "/v1/agent-runs/r1/outputs")).toBe(
			true,
		);
		expect(workerScopeAllows("r1", "GET", "/v1/agent-runs/r2/bundle")).toBe(
			false,
		);
		expect(workerScopeAllows("r1", "POST", "/v1/agent-runs/r2/outputs")).toBe(
			false,
		);
		expect(workerScopeAllows("r1", "GET", "/v1/agent-runs/r1/outputs")).toBe(
			false,
		);
		expect(workerScopeAllows("r1", "POST", "/v1/remote-tasks/bundles")).toBe(
			false,
		);
	});

	it("lets a pod publish and update artifacts, but not read, list or delete them", () => {
		expect(workerScopeAllows("r1", "POST", "/v1/artifacts")).toBe(true);
		expect(workerScopeAllows("r1", "PUT", "/v1/artifacts/abc_DEF-123")).toBe(
			true,
		);
		expect(workerScopeAllows("r1", "GET", "/v1/artifacts")).toBe(false);
		expect(workerScopeAllows("r1", "GET", "/v1/artifacts/abc")).toBe(false);
		expect(workerScopeAllows("r1", "DELETE", "/v1/artifacts/abc")).toBe(false);
		expect(
			workerScopeAllows("r1", "PATCH", "/v1/artifacts/abc/visibility"),
		).toBe(false);
		expect(workerScopeAllows("r1", "PUT", "/v1/artifacts/a/b")).toBe(false);
	});

	it("lets a command-line token with the tasks scope upload, delete and read outputs", () => {
		const tasks = ["tasks"];
		expect(clientScopeAllows(tasks, "POST", "/v1/remote-tasks/bundles")).toBe(
			true,
		);
		expect(
			clientScopeAllows(tasks, "DELETE", "/v1/remote-tasks/bundles/abc-1"),
		).toBe(true);
		expect(
			clientScopeAllows(tasks, "GET", "/v1/remote-tasks/abc-1/outputs"),
		).toBe(true);
		expect(
			clientScopeAllows(tasks, "GET", "/v1/remote-tasks/abc-1/outputs/files"),
		).toBe(true);
		expect(
			clientScopeAllows(["usage"], "POST", "/v1/remote-tasks/bundles"),
		).toBe(false);
		expect(
			clientScopeAllows(tasks, "DELETE", "/v1/remote-tasks/abc-1/outputs"),
		).toBe(false);
	});
});
