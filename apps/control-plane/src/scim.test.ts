import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuthContext } from "./auth.js";
import { InMemoryOperationalRepository } from "./operational-store.js";
import { registerScimRoutes } from "./scim.js";

const USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
const GROUP_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Group";
const PATCH_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:PatchOp";

describe("SCIM 2.0 provisioning", () => {
	let app = Fastify();
	let store = new InMemoryOperationalRepository();

	beforeEach(() => {
		app = Fastify();
		store = new InMemoryOperationalRepository();
		registerScimRoutes(
			app,
			store,
			(request) =>
				({
					tenantId: String(request.headers["x-test-tenant"] ?? "tenant-a"),
					userId: "provisioner",
					roles: ["admin"],
					teams: [],
					via: "bearer",
				}) satisfies AuthContext,
		);
	});

	afterEach(async () => app.close());

	it("isolates tenants and returns canonical uniqueness errors", async () => {
		const first = await createUser(app, "tenant-a", "Ada@Example.test");
		expect(first.statusCode).toBe(201);
		expect(first.headers["content-type"]).toContain("application/scim+json");
		expect(first.json()).toMatchObject({
			schemas: [USER_SCHEMA],
			userName: "Ada@Example.test",
			meta: { resourceType: "User", version: 'W/"1"' },
		});

		const duplicate = await createUser(app, "tenant-a", "ada@example.test");
		expect(duplicate.statusCode).toBe(409);
		expect(duplicate.json()).toMatchObject({
			status: "409",
			scimType: "uniqueness",
		});

		expect(
			(await createUser(app, "tenant-b", "ada@example.test")).statusCode,
		).toBe(201);
		const tenantA = await app.inject({
			method: "GET",
			url: "/scim/v2/Users",
			headers: { "x-test-tenant": "tenant-a" },
		});
		expect(tenantA.json().totalResults).toBe(1);
		expect(tenantA.json().Resources[0].userName).toBe("Ada@Example.test");
	});

	it("filters and paginates users with SCIM list metadata", async () => {
		await createUser(app, "tenant-a", "ada@example.test", "Ada Lovelace");
		await createUser(app, "tenant-a", "grace@example.test", "Grace Hopper");
		const response = await app.inject({
			method: "GET",
			url: `/scim/v2/Users?filter=${encodeURIComponent('displayName sw "Ada"')}&startIndex=1&count=1`,
		});
		expect(response.statusCode).toBe(200);
		expect(response.json()).toMatchObject({
			totalResults: 1,
			startIndex: 1,
			itemsPerPage: 1,
			Resources: [{ displayName: "Ada Lovelace" }],
		});

		const invalid = await app.inject({
			method: "GET",
			url: `/scim/v2/Users?filter=${encodeURIComponent('password eq "secret"')}`,
		});
		expect(invalid.statusCode).toBe(400);
		expect(invalid.json()).toMatchObject({
			status: "400",
			scimType: "invalidFilter",
		});

		const compound = await app.inject({
			method: "GET",
			url: `/scim/v2/Users?filter=${encodeURIComponent('(displayName co "a" or userName sw "grace") and not (active eq false)')}`,
		});
		expect(compound.statusCode, compound.body).toBe(200);
		expect(compound.json().totalResults).toBe(2);
	});

	it("applies PatchOp operations and retains legacy partial patch compatibility", async () => {
		const created = await createUser(app, "tenant-a", "ada@example.test");
		const id = created.json().id;
		const patched = await app.inject({
			method: "PATCH",
			url: `/scim/v2/Users/${id}`,
			payload: {
				schemas: [PATCH_SCHEMA],
				Operations: [
					{ op: "replace", path: "active", value: false },
					{ op: "add", path: "roles", value: ["operator"] },
				],
			},
		});
		expect(patched.statusCode).toBe(200);
		expect(patched.json()).toMatchObject({
			active: false,
			roles: ["user", "operator"],
		});
		expect(patched.headers.etag).toBe('W/"2"');

		const legacy = await app.inject({
			method: "PATCH",
			url: `/scim/v2/Users/${id}`,
			payload: { displayName: "Ada Lovelace" },
		});
		expect(legacy.statusCode).toBe(200);
		expect(legacy.json().displayName).toBe("Ada Lovelace");
	});

	it("provisions groups, validates tenant-bound members, and patches membership", async () => {
		const user = await createUser(app, "tenant-a", "ada@example.test");
		const userId = user.json().id;
		const group = await app.inject({
			method: "POST",
			url: "/scim/v2/Groups",
			payload: {
				schemas: [GROUP_SCHEMA],
				displayName: "Engineers",
				members: [{ value: userId, type: "User" }],
			},
		});
		expect(group.statusCode, group.body).toBe(201);
		const groupId = group.json().id;

		const removed = await app.inject({
			method: "PATCH",
			url: `/scim/v2/Groups/${groupId}`,
			payload: {
				schemas: [PATCH_SCHEMA],
				Operations: [{ op: "remove", path: `members[value eq "${userId}"]` }],
			},
		});
		expect(removed.statusCode).toBe(200);
		expect(removed.json().members).toEqual([]);

		const crossTenant = await app.inject({
			method: "POST",
			url: "/scim/v2/Groups",
			headers: { "x-test-tenant": "tenant-b" },
			payload: {
				displayName: "Foreign",
				members: [{ value: userId, type: "User" }],
			},
		});
		expect(crossTenant.statusCode).toBe(400);
		expect(crossTenant.json()).toMatchObject({ scimType: "invalidValue" });
	});

	it("removes a deleted user from all tenant-local groups", async () => {
		const user = await createUser(app, "tenant-a", "ada@example.test");
		const userId = user.json().id;
		const group = await app.inject({
			method: "POST",
			url: "/scim/v2/Groups",
			payload: {
				displayName: "Engineers",
				members: [{ value: userId, type: "User" }],
			},
		});
		expect(
			(await app.inject({ method: "DELETE", url: `/scim/v2/Users/${userId}` }))
				.statusCode,
		).toBe(204);
		const refreshed = await app.inject({
			method: "GET",
			url: `/scim/v2/Groups/${group.json().id}`,
		});
		expect(refreshed.json().members).toEqual([]);
	});

	it("rejects indirect nested-group cycles", async () => {
		const first = await app.inject({
			method: "POST",
			url: "/scim/v2/Groups",
			payload: { displayName: "First" },
		});
		const second = await app.inject({
			method: "POST",
			url: "/scim/v2/Groups",
			payload: {
				displayName: "Second",
				members: [{ value: first.json().id, type: "Group" }],
			},
		});
		const cycle = await app.inject({
			method: "PATCH",
			url: `/scim/v2/Groups/${first.json().id}`,
			payload: {
				schemas: [PATCH_SCHEMA],
				Operations: [
					{
						op: "add",
						path: "members",
						value: [{ value: second.json().id, type: "Group" }],
					},
				],
			},
		});
		expect(cycle.statusCode).toBe(400);
		expect(cycle.json()).toMatchObject({ scimType: "invalidValue" });
	});
});

function createUser(
	app: ReturnType<typeof Fastify>,
	tenant: string,
	userName: string,
	displayName?: string,
) {
	return app.inject({
		method: "POST",
		url: "/scim/v2/Users",
		headers: { "x-test-tenant": tenant },
		payload: { schemas: [USER_SCHEMA], userName, displayName },
	});
}
