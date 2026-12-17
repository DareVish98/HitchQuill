import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AuthContext } from "./auth.js";
import type {
	OperationalRepository,
	ResourceKind,
	StoredResource,
} from "./operational-store.js";

const USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
const GROUP_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Group";
const LIST_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
const PATCH_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
const ERROR_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:Error";

const Role = z.enum(["user", "operator", "admin"]);
const ScimUserInput = z
	.object({
		schemas: z.array(z.string()).optional(),
		externalId: z.string().min(1).optional(),
		userName: z.string().trim().min(1),
		name: z
			.object({
				formatted: z.string().optional(),
				familyName: z.string().optional(),
				givenName: z.string().optional(),
			})
			.optional(),
		displayName: z.string().optional(),
		active: z.boolean().default(true),
		emails: z
			.array(
				z.object({
					value: z.string().email(),
					type: z.string().optional(),
					primary: z.boolean().optional(),
				}),
			)
			.optional(),
		roles: z.array(Role).default(["user"]),
	})
	.passthrough();

const ScimGroupInput = z
	.object({
		schemas: z.array(z.string()).optional(),
		externalId: z.string().min(1).optional(),
		displayName: z.string().trim().min(1),
		members: z
			.array(
				z.object({
					value: z.string().min(1),
					display: z.string().optional(),
					type: z.enum(["User", "Group"]).default("User"),
					$ref: z.string().optional(),
				}),
			)
			.default([]),
	})
	.passthrough();

type ScimUser = z.infer<typeof ScimUserInput> & { id: string };
type ScimGroup = z.infer<typeof ScimGroupInput> & { id: string };
type ScimResource = ScimUser | ScimGroup;
type PatchOperation = { op: string; path?: string; value?: unknown };

export class ScimError extends Error {
	constructor(
		readonly status: number,
		message: string,
		readonly scimType?: string,
	) {
		super(message);
	}
}

export function sendScimError(reply: FastifyReply, error: ScimError) {
	return reply
		.code(error.status)
		.type("application/scim+json")
		.send({
			schemas: [ERROR_SCHEMA],
			status: String(error.status),
			detail: error.message,
			...(error.scimType ? { scimType: error.scimType } : {}),
		});
}

export function registerScimRoutes(
	app: FastifyInstance,
	store: OperationalRepository,
	authFor: (request: FastifyRequest) => AuthContext,
): void {
	registerResourceRoutes(app, store, authFor, {
		path: "Users",
		kind: "scim-user",
		schema: USER_SCHEMA,
		input: ScimUserInput,
		uniqueAttribute: "userName",
	});
	registerResourceRoutes(app, store, authFor, {
		path: "Groups",
		kind: "scim-group",
		schema: GROUP_SCHEMA,
		input: ScimGroupInput,
		uniqueAttribute: "displayName",
	});
}

function registerResourceRoutes(
	app: FastifyInstance,
	store: OperationalRepository,
	authFor: (request: FastifyRequest) => AuthContext,
	config: {
		path: "Users" | "Groups";
		kind: ResourceKind;
		schema: string;
		input: typeof ScimUserInput | typeof ScimGroupInput;
		uniqueAttribute: "userName" | "displayName";
	},
): void {
	const collection = `/scim/v2/${config.path}`;
	app.get(collection, async (request, reply) => {
		try {
			const context = authFor(request);
			const query = request.query as Record<string, string | undefined>;
			const startIndex = parsePositiveInteger(
				query.startIndex,
				1,
				"startIndex",
			);
			const count = Math.min(
				parsePositiveInteger(query.count, 100, "count", true),
				200,
			);
			const predicate = query.filter ? parseFilter(query.filter) : () => true;
			const resources = (
				await store.listResources<ScimResource>(context.tenantId, config.kind)
			)
				.filter(predicate)
				.map((resource) => present(resource, config.schema, collection));
			const page = resources.slice(startIndex - 1, startIndex - 1 + count);
			return reply.type("application/scim+json").send({
				schemas: [LIST_SCHEMA],
				totalResults: resources.length,
				startIndex,
				itemsPerPage: page.length,
				Resources: page,
			});
		} catch (error) {
			return handle(reply, error);
		}
	});

	app.get(`${collection}/:id`, async (request, reply) => {
		try {
			const context = authFor(request);
			const id = resourceId(request);
			const resource = await store.getResource<ScimResource>(
				context.tenantId,
				config.kind,
				id,
			);
			if (!resource)
				throw new ScimError(404, `${config.path.slice(0, -1)} not found`);
			return reply
				.header("etag", weakEtag(resource))
				.type("application/scim+json")
				.send(present(resource, config.schema, collection));
		} catch (error) {
			return handle(reply, error);
		}
	});

	app.post(collection, async (request, reply) => {
		try {
			const context = authFor(request);
			const input = parseInput(config.input, request.body, config.schema);
			await assertUnique(
				store,
				context.tenantId,
				config.kind,
				config.uniqueAttribute,
				input[config.uniqueAttribute],
			);
			if (input.externalId)
				await assertUnique(
					store,
					context.tenantId,
					config.kind,
					"externalId",
					input.externalId,
				);
			if (config.kind === "scim-group")
				await validateMembers(store, context.tenantId, input as ScimGroup);
			const resource = {
				...input,
				schemas: [config.schema],
				id: randomUUID(),
			} as ScimResource;
			const stored = await store.putResource(
				context.tenantId,
				config.kind,
				resource.id,
				resource,
				context.userId,
			);
			return reply
				.code(201)
				.header("location", `${collection}/${encodeURIComponent(resource.id)}`)
				.header("etag", weakEtag(stored))
				.type("application/scim+json")
				.send(present(stored, config.schema, collection));
		} catch (error) {
			return handle(reply, error);
		}
	});

	app.patch(`${collection}/:id`, async (request, reply) => {
		try {
			const context = authFor(request);
			const id = resourceId(request);
			const current = await store.getResource<ScimResource>(
				context.tenantId,
				config.kind,
				id,
			);
			if (!current)
				throw new ScimError(404, `${config.path.slice(0, -1)} not found`);
			const operations = parsePatch(request.body);
			const patched = operations.reduce(
				(value, operation) => applyPatch(value, operation),
				stripMetadata(current),
			);
			const input = parseInput(config.input, patched, config.schema);
			await assertUnique(
				store,
				context.tenantId,
				config.kind,
				config.uniqueAttribute,
				input[config.uniqueAttribute],
				id,
			);
			if (input.externalId)
				await assertUnique(
					store,
					context.tenantId,
					config.kind,
					"externalId",
					input.externalId,
					id,
				);
			if (config.kind === "scim-group")
				await validateMembers(store, context.tenantId, input as ScimGroup, id);
			const resource = {
				...input,
				schemas: [config.schema],
				id,
			} as ScimResource;
			const stored = await store.putResource(
				context.tenantId,
				config.kind,
				id,
				resource,
				context.userId,
				current.version,
			);
			return reply
				.header("etag", weakEtag(stored))
				.type("application/scim+json")
				.send(present(stored, config.schema, collection));
		} catch (error) {
			return handle(reply, error);
		}
	});

	app.put(`${collection}/:id`, async (request, reply) => {
		try {
			const context = authFor(request);
			const id = resourceId(request);
			const current = await store.getResource<ScimResource>(
				context.tenantId,
				config.kind,
				id,
			);
			if (!current)
				throw new ScimError(404, `${config.path.slice(0, -1)} not found`);
			const input = parseInput(config.input, request.body, config.schema);
			await assertUnique(
				store,
				context.tenantId,
				config.kind,
				config.uniqueAttribute,
				input[config.uniqueAttribute],
				id,
			);
			if (input.externalId)
				await assertUnique(
					store,
					context.tenantId,
					config.kind,
					"externalId",
					input.externalId,
					id,
				);
			if (config.kind === "scim-group")
				await validateMembers(store, context.tenantId, input as ScimGroup, id);
			const resource = {
				...input,
				schemas: [config.schema],
				id,
			} as ScimResource;
			const stored = await store.putResource(
				context.tenantId,
				config.kind,
				id,
				resource,
				context.userId,
				current.version,
			);
			return reply
				.header("etag", weakEtag(stored))
				.type("application/scim+json")
				.send(present(stored, config.schema, collection));
		} catch (error) {
			return handle(reply, error);
		}
	});

	app.delete(`${collection}/:id`, async (request, reply) => {
		try {
			const context = authFor(request);
			const id = resourceId(request);
			if (
				!(await store.deleteResource(
					context.tenantId,
					config.kind,
					id,
					context.userId,
				))
			)
				throw new ScimError(404, `${config.path.slice(0, -1)} not found`);
			await removeMemberFromGroups(
				store,
				context,
				id,
				config.kind === "scim-user" ? "User" : "Group",
			);
			return reply.code(204).send();
		} catch (error) {
			return handle(reply, error);
		}
	});
}

function parseInput(
	schema: typeof ScimUserInput | typeof ScimGroupInput,
	body: unknown,
	requiredSchema: string,
): Record<string, unknown> {
	try {
		const input = schema.parse(body) as Record<string, unknown>;
		const schemas = input.schemas as string[] | undefined;
		if (schemas && !schemas.includes(requiredSchema))
			throw new ScimError(
				400,
				`schemas must include ${requiredSchema}`,
				"invalidSyntax",
			);
		delete input.id;
		delete input.meta;
		return input;
	} catch (error) {
		if (error instanceof ScimError) throw error;
		throw new ScimError(
			400,
			error instanceof Error ? error.message : "invalid SCIM resource",
			"invalidValue",
		);
	}
}

function parsePatch(body: unknown): PatchOperation[] {
	const value = body as { schemas?: unknown; Operations?: unknown } | undefined;
	// Retain compatibility with the original HitchQuill partial-object PATCH while all
	// newly documented clients use RFC 7644 PatchOp envelopes.
	if (value && value.schemas === undefined && value.Operations === undefined) {
		return Object.entries(value)
			.filter(([path]) => path !== "id" && path !== "meta")
			.map(([path, operationValue]) => ({
				op: "replace",
				path,
				value: operationValue,
			}));
	}
	if (
		!value ||
		!Array.isArray(value.schemas) ||
		!value.schemas.includes(PATCH_SCHEMA) ||
		!Array.isArray(value.Operations) ||
		value.Operations.length === 0
	)
		throw new ScimError(
			400,
			"PATCH requires the PatchOp schema and at least one operation",
			"invalidSyntax",
		);
	return value.Operations.map((operation) => {
		if (!operation || typeof operation !== "object")
			throw new ScimError(400, "invalid PATCH operation", "invalidSyntax");
		const item = operation as PatchOperation;
		const op = String(item.op ?? "").toLowerCase();
		if (!new Set(["add", "remove", "replace"]).has(op))
			throw new ScimError(
				400,
				`unsupported PATCH operation ${item.op ?? ""}`,
				"invalidSyntax",
			);
		if (op !== "remove" && item.value === undefined)
			throw new ScimError(
				400,
				`${op} operation requires value`,
				"invalidValue",
			);
		return { op, path: item.path, value: item.value };
	});
}

function applyPatch(
	resource: Record<string, unknown>,
	operation: PatchOperation,
): Record<string, unknown> {
	const next = structuredClone(resource);
	if (!operation.path) {
		if (
			operation.op === "remove" ||
			!operation.value ||
			typeof operation.value !== "object" ||
			Array.isArray(operation.value)
		)
			throw new ScimError(
				400,
				"pathless add/replace requires an object value",
				"invalidValue",
			);
		return { ...next, ...(operation.value as Record<string, unknown>) };
	}
	const memberFilter = operation.path.match(
		/^members\[value\s+eq\s+"([^"]+)"\]$/i,
	);
	if (memberFilter) {
		const members = Array.isArray(next.members)
			? ([...next.members] as Array<Record<string, unknown>>)
			: [];
		const memberId = memberFilter[1] as string;
		const index = members.findIndex(
			(member) => String(member.value) === memberId,
		);
		if (operation.op === "remove") {
			if (index >= 0) members.splice(index, 1);
		} else if (index >= 0)
			members[index] = { ...members[index], ...(operation.value as object) };
		else if (operation.op === "add")
			members.push({ value: memberId, ...(operation.value as object) });
		else throw new ScimError(400, "member filter matched no value", "noTarget");
		next.members = members;
		return next;
	}
	if (
		!/^[A-Za-z][A-Za-z0-9$]*(?:\.[A-Za-z][A-Za-z0-9$]*)?$/.test(operation.path)
	)
		throw new ScimError(
			400,
			`unsupported PATCH path ${operation.path}`,
			"invalidPath",
		);
	const [attribute = "", subAttribute] = operation.path.split(".");
	if (["id", "meta", "schemas"].includes(attribute))
		throw new ScimError(400, `${attribute} is immutable`, "mutability");
	if (subAttribute) {
		const parent = next[attribute];
		if (!parent || typeof parent !== "object" || Array.isArray(parent))
			throw new ScimError(
				400,
				`PATCH target ${attribute} is not complex`,
				"noTarget",
			);
		const child = { ...(parent as Record<string, unknown>) };
		if (operation.op === "remove") delete child[subAttribute];
		else child[subAttribute] = operation.value;
		next[attribute] = child;
		return next;
	}
	if (operation.op === "remove") delete next[attribute];
	else if (operation.op === "add" && Array.isArray(next[attribute])) {
		next[attribute] = [
			...(next[attribute] as unknown[]),
			...(Array.isArray(operation.value) ? operation.value : [operation.value]),
		];
	} else next[attribute] = operation.value;
	return next;
}

function parseFilter(
	source: string,
): (resource: Record<string, unknown>) => boolean {
	const expression = stripOuterParentheses(source.trim());
	const alternatives = splitLogical(expression, "or");
	if (alternatives.length > 1) {
		const predicates = alternatives.map(parseFilter);
		return (resource) => predicates.some((predicate) => predicate(resource));
	}
	const conjunctions = splitLogical(expression, "and");
	if (conjunctions.length > 1) {
		const predicates = conjunctions.map(parseFilter);
		return (resource) => predicates.every((predicate) => predicate(resource));
	}
	if (/^not\s+/i.test(expression)) {
		const predicate = parseFilter(expression.replace(/^not\s+/i, ""));
		return (resource) => !predicate(resource);
	}
	const match = expression
		.trim()
		.match(
			/^([A-Za-z][A-Za-z0-9.]*)\s+(eq|ne|co|sw|ew|gt|ge|lt|le|pr)(?:\s+(?:"((?:[^"\\]|\\.)*)"|(true|false)|(-?\d+(?:\.\d+)?)))?$/i,
		);
	if (!match)
		throw new ScimError(
			400,
			"unsupported or malformed SCIM filter",
			"invalidFilter",
		);
	const path = match[1] as string;
	const rawOperator = match[2] as string;
	const quoted = match[3];
	const bool = match[4];
	const number = match[5];
	const canonicalPath = new Map([
		["id", "id"],
		["externalid", "externalId"],
		["username", "userName"],
		["displayname", "displayName"],
		["active", "active"],
	]).get(path.toLocaleLowerCase());
	if (!canonicalPath)
		throw new ScimError(
			400,
			`filter attribute ${path} is not supported`,
			"invalidFilter",
		);
	const operator = rawOperator.toLowerCase();
	if (
		operator !== "pr" &&
		quoted === undefined &&
		bool === undefined &&
		number === undefined
	)
		throw new ScimError(
			400,
			"filter comparison value is required",
			"invalidFilter",
		);
	const expected: unknown =
		bool !== undefined
			? bool === "true"
			: number !== undefined
				? Number(number)
				: quoted?.replace(/\\"/g, '"');
	return (resource) => {
		const actual = resource[canonicalPath];
		if (operator === "pr")
			return actual !== undefined && actual !== null && actual !== "";
		if (typeof actual === "boolean")
			return operator === "eq"
				? actual === expected
				: operator === "ne" && actual !== expected;
		const left = String(actual ?? "").toLocaleLowerCase();
		const right = String(expected ?? "").toLocaleLowerCase();
		if (operator === "eq") return left === right;
		if (operator === "ne") return left !== right;
		if (operator === "co") return left.includes(right);
		if (operator === "sw") return left.startsWith(right);
		if (operator === "ew") return left.endsWith(right);
		const comparison =
			typeof actual === "number" && typeof expected === "number"
				? actual - expected
				: left.localeCompare(right);
		if (operator === "gt") return comparison > 0;
		if (operator === "ge") return comparison >= 0;
		if (operator === "lt") return comparison < 0;
		if (operator === "le") return comparison <= 0;
		return false;
	};
}

function stripOuterParentheses(source: string): string {
	let value = source;
	while (value.startsWith("(") && value.endsWith(")")) {
		let depth = 0;
		let quoted = false;
		let enclosesAll = true;
		for (let index = 0; index < value.length; index++) {
			const character = value[index];
			if (character === '"' && value[index - 1] !== "\\") quoted = !quoted;
			if (quoted) continue;
			if (character === "(") depth++;
			if (character === ")") depth--;
			if (depth === 0 && index < value.length - 1) enclosesAll = false;
			if (depth < 0)
				throw new ScimError(
					400,
					"malformed SCIM filter parentheses",
					"invalidFilter",
				);
		}
		if (depth !== 0 || quoted)
			throw new ScimError(400, "malformed SCIM filter", "invalidFilter");
		if (!enclosesAll) break;
		value = value.slice(1, -1).trim();
	}
	return value;
}

function splitLogical(source: string, operator: "and" | "or"): string[] {
	const parts: string[] = [];
	let start = 0;
	let depth = 0;
	let quoted = false;
	for (let index = 0; index < source.length; index++) {
		const character = source[index];
		if (character === '"' && source[index - 1] !== "\\") quoted = !quoted;
		if (quoted) continue;
		if (character === "(") depth++;
		else if (character === ")") depth--;
		else if (
			depth === 0 &&
			source.slice(index).match(new RegExp(`^\\s+${operator}\\s+`, "i"))
		) {
			const separator = source
				.slice(index)
				.match(new RegExp(`^\\s+${operator}\\s+`, "i"))?.[0] as string;
			parts.push(source.slice(start, index).trim());
			index += separator.length - 1;
			start = index + 1;
		}
	}
	if (depth !== 0 || quoted)
		throw new ScimError(400, "malformed SCIM filter", "invalidFilter");
	parts.push(source.slice(start).trim());
	return parts;
}

async function assertUnique(
	store: OperationalRepository,
	tenantId: string,
	kind: ResourceKind,
	attribute: string,
	value: unknown,
	excludeId?: string,
) {
	const normalized = String(value ?? "").toLocaleLowerCase();
	const duplicate = (
		await store.listResources<Record<string, unknown>>(tenantId, kind)
	).find(
		(item) =>
			item.id !== excludeId &&
			String(item[attribute] ?? "").toLocaleLowerCase() === normalized,
	);
	if (duplicate)
		throw new ScimError(409, `${attribute} must be unique`, "uniqueness");
}

async function validateMembers(
	store: OperationalRepository,
	tenantId: string,
	group: ScimGroup,
	groupId?: string,
) {
	const seen = new Set<string>();
	const groups = await store.listResources<ScimGroup>(tenantId, "scim-group");
	const groupMembers = new Map(
		groups.map((candidate) => [
			candidate.id,
			candidate.members.filter((member) => member.type === "Group"),
		]),
	);
	if (groupId)
		groupMembers.set(
			groupId,
			(group.members ?? []).filter((member) => member.type === "Group"),
		);
	for (const member of group.members ?? []) {
		const key = `${member.type}:${member.value}`;
		if (seen.has(key))
			throw new ScimError(
				400,
				`duplicate group member ${member.value}`,
				"invalidValue",
			);
		seen.add(key);
		if (member.type === "Group" && member.value === groupId)
			throw new ScimError(400, "a group cannot contain itself", "invalidValue");
		if (
			member.type === "Group" &&
			groupId &&
			reachesGroup(groupMembers, member.value, groupId)
		)
			throw new ScimError(
				400,
				"nested group membership would create a cycle",
				"invalidValue",
			);
		const kind: ResourceKind =
			member.type === "Group" ? "scim-group" : "scim-user";
		if (!(await store.getResource(tenantId, kind, member.value)))
			throw new ScimError(
				400,
				`group member ${member.value} does not exist in this tenant`,
				"invalidValue",
			);
	}
}

function reachesGroup(
	graph: Map<string, Array<{ value: string; type: "User" | "Group" }>>,
	start: string,
	target: string,
): boolean {
	const pending = [start];
	const visited = new Set<string>();
	while (pending.length > 0) {
		const current = pending.pop() as string;
		if (current === target) return true;
		if (visited.has(current)) continue;
		visited.add(current);
		for (const member of graph.get(current) ?? []) pending.push(member.value);
	}
	return false;
}

async function removeMemberFromGroups(
	store: OperationalRepository,
	context: AuthContext,
	memberId: string,
	memberType: "User" | "Group",
) {
	for (const group of await store.listResources<ScimGroup>(
		context.tenantId,
		"scim-group",
	)) {
		const members = group.members.filter(
			(member) => !(member.type === memberType && member.value === memberId),
		);
		if (members.length !== group.members.length)
			await store.putResource(
				context.tenantId,
				"scim-group",
				group.id,
				{ ...stripMetadata(group), members },
				context.userId,
				group.version,
			);
	}
}

function present(
	resource: StoredResource<ScimResource>,
	schema: string,
	collection: string,
) {
	const clean = stripMetadata(resource);
	return {
		...clean,
		schemas: [schema],
		meta: {
			resourceType: schema === USER_SCHEMA ? "User" : "Group",
			...(resource.updatedAt
				? { lastModified: new Date(resource.updatedAt).toISOString() }
				: {}),
			version: weakEtag(resource),
			location: `${collection}/${encodeURIComponent(String(resource.id))}`,
		},
	};
}

function stripMetadata<T extends Record<string, unknown>>(
	resource: T,
): Record<string, unknown> {
	const {
		version: _version,
		updatedAt: _updatedAt,
		meta: _meta,
		...clean
	} = resource;
	return clean;
}

function weakEtag(resource: { version?: number }) {
	return `W/"${resource.version ?? 1}"`;
}
function resourceId(request: FastifyRequest) {
	return z.object({ id: z.string().min(1) }).parse(request.params).id;
}
function parsePositiveInteger(
	value: string | undefined,
	fallback: number,
	name: string,
	allowZero = false,
) {
	if (value === undefined) return fallback;
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed < (allowZero ? 0 : 1))
		throw new ScimError(
			400,
			`${name} must be ${allowZero ? "a non-negative" : "a positive"} integer`,
			"invalidValue",
		);
	return parsed;
}
function handle(reply: FastifyReply, error: unknown) {
	if (error instanceof ScimError) return sendScimError(reply, error);
	if (error instanceof z.ZodError)
		return sendScimError(
			reply,
			new ScimError(400, error.message, "invalidValue"),
		);
	if (
		error &&
		typeof error === "object" &&
		"code" in error &&
		error.code === "23505"
	)
		return sendScimError(
			reply,
			new ScimError(409, "SCIM uniqueness constraint violated", "uniqueness"),
		);
	if (
		error &&
		typeof error === "object" &&
		"statusCode" in error &&
		typeof error.statusCode === "number"
	)
		return sendScimError(
			reply,
			new ScimError(
				error.statusCode,
				error instanceof Error
					? error.message
					: "SCIM storage operation failed",
				error.statusCode === 409 ? "mutability" : undefined,
			),
		);
	throw error;
}
