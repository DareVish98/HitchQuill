import { describe, expect, it } from "vitest";
import { clientScopeAllows, workerScopeAllows } from "./auth.js";
import { isUserMutationRoute } from "./request-policy.js";

const TASK = "0b9ffd3c-9a5b-4a1e-8e5c-0e4f2f1d7a11";

describe("who may reach the sign-in and secret routes", () => {
	it("a pod may fetch tokens for its own run only, and cannot reach anything that changes a sign-in or a secret", () => {
		expect(
			workerScopeAllows("r1", "GET", "/v1/agent-runs/r1/connections"),
		).toBe(true);
		expect(
			workerScopeAllows("r1", "GET", "/v1/agent-runs/r2/connections"),
		).toBe(false);
		expect(
			workerScopeAllows("r1", "POST", "/v1/agent-runs/r1/connections"),
		).toBe(false);
		expect(workerScopeAllows("r1", "GET", "/v1/cloud-connections")).toBe(false);
		expect(workerScopeAllows("r1", "POST", "/v1/cloud-connections")).toBe(
			false,
		);
		expect(
			workerScopeAllows("r1", "DELETE", `/v1/cloud-connections/${TASK}`),
		).toBe(false);
		expect(
			workerScopeAllows("r1", "GET", `/v1/scheduled-tasks/${TASK}/secrets`),
		).toBe(false);
		expect(
			workerScopeAllows("r1", "PUT", `/v1/scheduled-tasks/${TASK}/secrets`),
		).toBe(false);
	});

	it("a command-line token with the tasks scope manages its owner's sign-ins and secrets, others do not", () => {
		const tasks = ["tasks"];
		expect(clientScopeAllows(tasks, "GET", "/v1/cloud-connections")).toBe(true);
		expect(clientScopeAllows(tasks, "POST", "/v1/cloud-connections")).toBe(
			true,
		);
		expect(
			clientScopeAllows(tasks, "POST", `/v1/cloud-connections/${TASK}/sign-in`),
		).toBe(true);
		expect(
			clientScopeAllows(tasks, "DELETE", `/v1/cloud-connections/${TASK}`),
		).toBe(true);
		expect(
			clientScopeAllows(tasks, "PUT", `/v1/scheduled-tasks/${TASK}/secrets`),
		).toBe(true);
		expect(
			clientScopeAllows(tasks, "GET", `/v1/scheduled-tasks/${TASK}/secrets`),
		).toBe(true);
		expect(
			clientScopeAllows(
				tasks,
				"DELETE",
				`/v1/scheduled-tasks/${TASK}/secrets/SLACK_TOKEN`,
			),
		).toBe(true);
		expect(
			clientScopeAllows(
				tasks,
				"PUT",
				`/v1/scheduled-tasks/${TASK}/connections`,
			),
		).toBe(true);
		// Odd shapes and other scopes are refused.
		expect(
			clientScopeAllows(
				tasks,
				"DELETE",
				`/v1/scheduled-tasks/${TASK}/secrets/lower`,
			),
		).toBe(false);
		expect(
			clientScopeAllows(tasks, "GET", "/v1/cloud-connections/../admin"),
		).toBe(false);
		expect(clientScopeAllows(tasks, "PUT", "/v1/cloud-connections")).toBe(
			false,
		);
		for (const scope of [["usage"], ["artifacts"], ["catalog"]]) {
			expect(clientScopeAllows(scope, "GET", "/v1/cloud-connections")).toBe(
				false,
			);
			expect(
				clientScopeAllows(scope, "PUT", `/v1/scheduled-tasks/${TASK}/secrets`),
			).toBe(false);
		}
	});

	it("any signed-in user may call them (the handlers answer 'mine')", () => {
		for (const route of [
			"/v1/cloud-connections",
			"/v1/cloud-connections/:id",
			"/v1/cloud-connections/:id/sign-in",
			"/v1/scheduled-tasks/:id/connections",
			"/v1/scheduled-tasks/:id/secrets",
			"/v1/scheduled-tasks/:id/secrets/:name",
		])
			expect(isUserMutationRoute(route), route).toBe(true);
	});
});
