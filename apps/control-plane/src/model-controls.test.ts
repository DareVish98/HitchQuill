import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { clientScopeAllows, workerScopeAllows } from "./auth.js";
import {
	InMemoryModelControls,
	ModelControlsInput,
	modelGroupsForAdmin,
} from "./model-controls.js";
import { isAdminOnly } from "./request-policy.js";

describe("who may reach the model controls", () => {
	it("keeps changing and the admin view to admins, and lets people read the list", () => {
		expect(
			isAdminOnly("/v1/admin/model-controls", "/v1/admin/model-controls"),
		).toBe(true);
		expect(isAdminOnly(undefined, "/v1/%61dmin/model-controls")).toBe(true);
		// Everyone signed in reads the (small) list so their app can enforce it.
		expect(isAdminOnly("/v1/model-controls", "/v1/model-controls")).toBe(false);
	});

	it("lets the app's tokens and a cloud task's pod read it, and nothing wider", () => {
		for (const scope of ["catalog", "usage"])
			expect(clientScopeAllows([scope], "GET", "/v1/model-controls")).toBe(
				true,
			);
		expect(clientScopeAllows(["artifacts"], "GET", "/v1/model-controls")).toBe(
			false,
		);
		for (const scope of ["catalog", "usage"]) {
			expect(clientScopeAllows([scope], "PUT", "/v1/model-controls")).toBe(
				false,
			);
			expect(
				clientScopeAllows([scope], "GET", "/v1/admin/model-controls"),
			).toBe(false);
			expect(
				clientScopeAllows([scope], "PUT", "/v1/admin/model-controls"),
			).toBe(false);
		}
		expect(workerScopeAllows("run-1", "GET", "/v1/model-controls")).toBe(true);
		expect(workerScopeAllows("run-1", "PUT", "/v1/admin/model-controls")).toBe(
			false,
		);
	});
});

describe("what an admin may save", () => {
	it("accepts families, the open-source umbrella, names and patterns", () => {
		expect(
			ModelControlsInput.parse({
				disabledGroups: ["xai", "open-source"],
				disabledModels: ["gpt-5.6-sol", "claude-opus-*"],
			}),
		).toBeTruthy();
	});

	it("rejects a family that does not exist, instead of silently ignoring it", () => {
		expect(() =>
			ModelControlsInput.parse({
				disabledGroups: ["opnai"],
				disabledModels: [],
			}),
		).toThrow();
	});

	it("lists the families and the umbrella for the admin screen", () => {
		const keys = modelGroupsForAdmin().map((group) => group.key);
		expect(keys).toEqual(
			expect.arrayContaining([
				"anthropic",
				"openai",
				"google",
				"xai",
				"meta",
				"open-source",
			]),
		);
	});
});

describe("model control routes", () => {
	let app: FastifyInstance;
	let store: InMemoryModelControls;
	beforeEach(async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-model-controls-"));
		store = new InMemoryModelControls([
			{
				model: "claude-opus-5-5",
				group: "anthropic",
				calls: 540,
				lastUsedAt: "2026-11-18T10:00:00.000Z",
			},
			{
				model: "gpt-6-1-sol",
				group: "openai",
				calls: 120,
				lastUsedAt: "2026-11-18T09:00:00.000Z",
			},
		]);
		app = createApp({
			eventStorePath: join(root, "events.json"),
			authOptions: { allowDevelopmentBypass: true },
			modelControls: store,
		});
	});
	afterEach(async () => app.close());

	const send = (method: "GET" | "PUT", url: string, payload?: unknown) =>
		app.inject({ method, url, ...(payload === undefined ? {} : { payload }) });

	it("starts with nothing switched off", async () => {
		const response = await send("GET", "/v1/model-controls");
		expect(response.statusCode).toBe(200);
		expect(response.json()).toMatchObject({
			disabledGroups: [],
			disabledModels: [],
			version: 0,
		});
	});

	it("saves what the admin switches off, and people then read it", async () => {
		const saved = await send("PUT", "/v1/admin/model-controls", {
			disabledGroups: ["xai", "open-source"],
			disabledModels: ["gpt-5.6-sol"],
		});
		expect(saved.statusCode).toBe(200);
		expect(saved.json()).toMatchObject({ version: 1 });
		const read = await send("GET", "/v1/model-controls");
		expect(read.json()).toMatchObject({
			disabledGroups: ["xai", "open-source"],
			disabledModels: ["gpt-5.6-sol"],
			version: 1,
		});
		// The person's copy carries no admin details.
		expect(read.json()).not.toHaveProperty("updatedBy");
		expect(read.json()).not.toHaveProperty("catalog");
	});

	it("shows the admin the groups and the models people have used", async () => {
		const response = await send("GET", "/v1/admin/model-controls");
		expect(response.statusCode).toBe(200);
		const body = response.json();
		expect(body.catalog.map((item: { model: string }) => item.model)).toEqual([
			"claude-opus-5-5",
			"gpt-6-1-sol",
		]);
		expect(body.groups.map((group: { key: string }) => group.key)).toContain(
			"open-source",
		);
	});

	it("turns a model back on, and counts each save as a new version", async () => {
		await send("PUT", "/v1/admin/model-controls", {
			disabledGroups: ["xai"],
			disabledModels: [],
		});
		const second = await send("PUT", "/v1/admin/model-controls", {
			disabledGroups: [],
			disabledModels: [],
		});
		expect(second.json()).toMatchObject({ version: 2, disabledGroups: [] });
		expect(store.audit).toHaveLength(2);
		expect(store.audit[1]?.change).toMatchObject({ groupsTurnedOn: "xai" });
	});

	it("refuses a save made from an out-of-date screen", async () => {
		await send("PUT", "/v1/admin/model-controls", {
			disabledGroups: ["xai"],
			disabledModels: [],
		});
		const stale = await send("PUT", "/v1/admin/model-controls", {
			disabledGroups: [],
			disabledModels: [],
			expectedVersion: 0,
		});
		expect(stale.statusCode).toBe(409);
		expect((await send("GET", "/v1/model-controls")).json()).toMatchObject({
			disabledGroups: ["xai"],
		});
	});

	it("rejects an unknown family with a 400", async () => {
		const response = await send("PUT", "/v1/admin/model-controls", {
			disabledGroups: ["opnai"],
			disabledModels: [],
		});
		expect(response.statusCode).toBe(400);
	});
});
