import { describe, expect, it } from "vitest";
import { HitchQuillAgent } from "../src/index.js";

type Call = { url: string; method: string; body?: unknown };

function agent(answer: (call: Call) => Response) {
	const calls: Call[] = [];
	const client = HitchQuillAgent.create({
		baseUrl: "https://hitchquill.example.test/",
		token: "hitchquill-cli.x",
		fetch: (async (url: string, init?: RequestInit) => {
			const call: Call = {
				url,
				method: init?.method ?? "GET",
				...(typeof init?.body === "string"
					? { body: JSON.parse(init.body) }
					: {}),
			};
			calls.push(call);
			return answer(call);
		}) as typeof fetch,
	});
	return { client, calls };
}

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

describe("sign-ins and secrets for cloud tasks (SDK)", () => {
	it("hands over a sign-in and gets back a view with no token in it", async () => {
		const { client, calls } = agent(() =>
			json({
				connection: {
					id: "c1",
					kind: "databricks",
					name: "prod",
					host: "https://x.cloud.databricks.com",
					status: "active",
					createdAt: "2026-01-01T00:00:00Z",
				},
			}),
		);
		const connection = await client.addCloudConnection({
			name: "prod",
			host: "https://x.cloud.databricks.com",
			refreshToken: "dapi-refresh",
		});
		expect(connection.name).toBe("prod");
		expect(JSON.stringify(connection)).not.toContain("dapi-refresh");
		expect(calls[0]).toMatchObject({
			method: "POST",
			url: "https://hitchquill.example.test/v1/cloud-connections",
			body: { name: "prod", refreshToken: "dapi-refresh" },
		});
	});

	it("adds a Slack sign-in with its client id and no host", async () => {
		const { client, calls } = agent(() =>
			json({
				connection: {
					id: "s1",
					kind: "slack",
					name: "slack",
					host: "https://slack.com",
					status: "active",
					createdAt: "2026-01-01T00:00:00Z",
				},
			}),
		);
		const connection = await client.addCloudConnection({
			kind: "slack",
			name: "slack",
			refreshToken: "xoxe-refresh",
			clientId: "slack-client",
		});
		expect(connection.kind).toBe("slack");
		expect(JSON.stringify(connection)).not.toContain("xoxe-refresh");
		expect(calls[0]).toMatchObject({
			method: "POST",
			body: { kind: "slack", clientId: "slack-client" },
		});
		expect(calls[0]?.body).not.toHaveProperty("host");
	});

	it("signs in again, removes, and lists with the consent sentence", async () => {
		const { client, calls } = agent((call) =>
			call.method === "DELETE"
				? new Response(null, { status: 204 })
				: call.url.endsWith("/v1/cloud-connections")
					? json({ connections: [], consent: "This task will act as you" })
					: json({ connection: { id: "c 1", name: "prod" } }),
		);
		expect((await client.listCloudConnections()).consent).toMatch(/act as you/);
		await client.signInCloudConnectionAgain("c 1", "new-refresh");
		await client.removeCloudConnection("c 1");
		await client.updateCloudConnection("c 1", { name: "work" });
		expect(calls[1]?.url).toBe(
			"https://hitchquill.example.test/v1/cloud-connections/c%201/sign-in",
		);
		expect(calls[2]).toMatchObject({ method: "DELETE" });
		expect(calls[3]).toMatchObject({
			method: "PATCH",
			url: "https://hitchquill.example.test/v1/cloud-connections/c%201",
		});
	});

	it("sets a scheduled task's sign-ins with consent, and its secrets by name", async () => {
		const { client, calls } = agent((call) =>
			call.method === "DELETE"
				? new Response(null, { status: 204 })
				: json({
						connections: [{ id: "c1", default: true }],
						secrets: [
							{ name: "SLACK_TOKEN", updatedAt: "2026-01-01T00:00:00Z" },
						],
					}),
		);
		await client.setScheduledTaskConnections("t1", [{ id: "c1" }], true);
		expect(calls[0]).toMatchObject({
			method: "PUT",
			url: "https://hitchquill.example.test/v1/scheduled-tasks/t1/connections",
			body: { connections: [{ id: "c1" }], consent: true },
		});
		const names = await client.setScheduledTaskSecrets("t1", {
			SLACK_TOKEN: "xoxb-secret-value",
		});
		expect(names).toEqual([
			{ name: "SLACK_TOKEN", updatedAt: "2026-01-01T00:00:00Z" },
		]);
		// The listing is names only.
		expect(
			JSON.stringify(await client.listScheduledTaskSecrets("t1")),
		).not.toContain("xoxb-secret-value");
		await client.deleteScheduledTaskSecret("t1", "SLACK_TOKEN");
		expect(calls.at(-1)?.url).toBe(
			"https://hitchquill.example.test/v1/scheduled-tasks/t1/secrets/SLACK_TOKEN",
		);
	});

	it("sends a one-off task's sign-ins, consent and secrets with it", async () => {
		const { client, calls } = agent(() =>
			json({ run: { id: "r1", status: "queued" } }),
		);
		await client.startCloudTask({
			objective: "Check the stock price",
			connections: [{ id: "c1" }],
			connectionsConsent: true,
			secrets: { API_KEY: "k-123456789" },
		});
		expect(calls[0]?.body).toMatchObject({
			connections: [{ id: "c1" }],
			connectionsConsent: true,
			secrets: { API_KEY: "k-123456789" },
		});
	});
});

describe("scheduled task controls (SDK)", () => {
	it("stops a run, and makes and removes a task's webhook", async () => {
		const { client, calls } = agent((call) =>
			call.method === "DELETE"
				? new Response(null, { status: 204 })
				: call.url.endsWith("/cancel")
					? json(
							{
								run: {
									id: "r1",
									slot: "2026-01-01T00:00:00Z",
									status: "skipped",
									reason: "Stopped",
									trigger: "webhook",
									costMicros: null,
									createdAt: "2026-01-01T00:00:00Z",
									updatedAt: "2026-01-01T00:00:00Z",
								},
							},
							202,
						)
					: json(
							{
								url: "https://hitchquill.example.test/v1/hooks/scheduled/tsh_x",
								token: "tsh_x",
								task: { id: "t1" },
							},
							201,
						),
		);
		const run = await client.cancelScheduledRun("t1", "r1");
		expect(run).toMatchObject({ status: "skipped", trigger: "webhook" });
		expect(await client.enableScheduledTaskWebhook("t1")).toEqual({
			url: "https://hitchquill.example.test/v1/hooks/scheduled/tsh_x",
			token: "tsh_x",
		});
		await client.disableScheduledTaskWebhook("t1");
		expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
			"POST https://hitchquill.example.test/v1/scheduled-tasks/t1/runs/r1/cancel",
			"POST https://hitchquill.example.test/v1/scheduled-tasks/t1/webhook",
			"DELETE https://hitchquill.example.test/v1/scheduled-tasks/t1/webhook",
		]);
	});

	it("sends a spending cap and a webhook filter with the task", async () => {
		const { client, calls } = agent(() =>
			json({ task: { id: "t1", spendCapUsd: 3, webhookFilter: "any" } }, 201),
		);
		await client.createScheduledTask({
			name: "n",
			prompt: "p",
			workspace: "empty",
			schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
			spendCapUsd: 3,
			webhookFilter: "gitlab-merge-request-opened",
		});
		expect(calls[0]?.body).toMatchObject({
			spendCapUsd: 3,
			webhookFilter: "gitlab-merge-request-opened",
		});
	});
});
