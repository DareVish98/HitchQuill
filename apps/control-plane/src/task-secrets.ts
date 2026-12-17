import type pg from "pg";
import { type SecretBox, sealAad } from "./secret-box.js";

/**
 * Named secrets a scheduled cloud task is given (API keys, the values of a
 * .env file): migration 0028, sealed with secret-box.ts. The app lists names
 * and never receives a value back; a pod receives them as environment
 * variables for the agent's commands, never in the prompt. A one-off task's
 * secrets are not stored at all: they go straight into the run's own
 * Kubernetes Secret, which goes with the run.
 */

export const MAX_SECRETS_PER_TASK = 30;
export const MAX_SECRET_VALUE_BYTES = 8 * 1024;
export const MAX_SECRETS_TOTAL_BYTES = 64 * 1024;

export class SecretError extends Error {
	constructor(
		message: string,
		readonly status = 400,
	) {
		super(message);
	}
}

const NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
/** Names that change how a process or the worker itself runs, or belong to
 * HitchQuill's own credentials. A task cannot set them whatever the app sends. */
const RESERVED =
	/^(PATH|HOME|USER|LOGNAME|SHELL|PWD|OLDPWD|TMPDIR|TMP|TEMP|LANG|LANGUAGE|LC_.*|LD_.*|DYLD_.*|NODE_.*|HITCHQUILL.*|DATABRICKS_.*|KUBERNETES_.*|BASH_ENV|ENV|IFS|PS[0-9]|PROMPT_COMMAND|PYTHONPATH|PYTHONHOME|PYTHONSTARTUP|GIT_ASKPASS|GIT_SSH.*|GIT_CONFIG.*|SSH_.*|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|http_proxy|https_proxy)$/;

export function checkSecretName(name: string): string | undefined {
	if (!NAME.test(name))
		return "a secret's name is capital letters, digits and _ (like SLACK_TOKEN), up to 64";
	if (RESERVED.test(name))
		return `${name} is a name HitchQuill or the system uses; choose another`;
	return undefined;
}

export function checkSecretValue(value: string): string | undefined {
	if (!value) return "a secret needs a value";
	if (value.includes("\u0000")) return "a secret cannot contain a NUL byte";
	if (Buffer.byteLength(value) > MAX_SECRET_VALUE_BYTES)
		return `a secret can be up to ${MAX_SECRET_VALUE_BYTES / 1024} KB`;
	return undefined;
}

/** Checks a whole set sent with a one-off task. */
export function checkSecretSet(
	values: Record<string, string>,
): string | undefined {
	const names = Object.keys(values);
	if (names.length > MAX_SECRETS_PER_TASK)
		return `a task can have ${MAX_SECRETS_PER_TASK} secrets`;
	let total = 0;
	for (const name of names) {
		const problem =
			checkSecretName(name) ?? checkSecretValue(values[name] as string);
		if (problem) return problem;
		total += Buffer.byteLength(values[name] as string);
	}
	if (total > MAX_SECRETS_TOTAL_BYTES)
		return `a task's secrets can come to ${MAX_SECRETS_TOTAL_BYTES / 1024} KB in all`;
	return undefined;
}

export type SecretRow = {
	tenantId: string;
	scope: "scheduled_task";
	scopeId: string;
	name: string;
	owner: string;
	valueSealed: string;
	createdAt: string;
	updatedAt: string;
};

/** What the app may see of a secret. Never the value. */
export type SecretName = { name: string; updatedAt: string };

export interface SecretRows {
	upsert(row: SecretRow): Promise<void>;
	list(tenantId: string, scopeId: string): Promise<SecretRow[]>;
	delete(tenantId: string, scopeId: string, name: string): Promise<boolean>;
	deleteScope(tenantId: string, scopeId: string): Promise<number>;
	rewrapAll(box: SecretBox): Promise<number>;
}

const aadOf = (
	row: Pick<SecretRow, "tenantId" | "owner" | "scopeId" | "name">,
) =>
	sealAad("task-secret", row.tenantId, row.owner, `${row.scopeId}/${row.name}`);

export class PostgresSecretRows implements SecretRows {
	constructor(private readonly pool: pg.Pool) {}

	async upsert(row: SecretRow) {
		await this.pool.query(
			"INSERT INTO tenants(id,name) VALUES($1,$1) ON CONFLICT DO NOTHING",
			[row.tenantId],
		);
		await this.pool.query(
			`INSERT INTO task_secrets
			 (tenant_id,scope,scope_id,name,owner_user_id,value_sealed,created_at,updated_at)
			 VALUES($1,'scheduled_task',$2,$3,$4,$5,$6,$6)
			 ON CONFLICT (tenant_id,scope,scope_id,name)
			 DO UPDATE SET value_sealed=EXCLUDED.value_sealed, updated_at=EXCLUDED.updated_at
			 WHERE task_secrets.owner_user_id=EXCLUDED.owner_user_id`,
			[
				row.tenantId,
				row.scopeId,
				row.name,
				row.owner,
				row.valueSealed,
				row.createdAt,
			],
		);
	}
	async list(tenantId: string, scopeId: string) {
		const result = await this.pool.query(
			`SELECT tenant_id,scope_id,name,owner_user_id,value_sealed,created_at,updated_at
			 FROM task_secrets WHERE tenant_id=$1 AND scope='scheduled_task' AND scope_id=$2
			 ORDER BY name`,
			[tenantId, scopeId],
		);
		return result.rows.map(
			(row): SecretRow => ({
				tenantId: String(row.tenant_id),
				scope: "scheduled_task",
				scopeId: String(row.scope_id),
				name: String(row.name),
				owner: String(row.owner_user_id),
				valueSealed: String(row.value_sealed),
				createdAt: new Date(row.created_at).toISOString(),
				updatedAt: new Date(row.updated_at).toISOString(),
			}),
		);
	}
	async delete(tenantId: string, scopeId: string, name: string) {
		const result = await this.pool.query(
			"DELETE FROM task_secrets WHERE tenant_id=$1 AND scope='scheduled_task' AND scope_id=$2 AND name=$3",
			[tenantId, scopeId, name],
		);
		return (result.rowCount ?? 0) > 0;
	}
	async deleteScope(tenantId: string, scopeId: string) {
		const result = await this.pool.query(
			"DELETE FROM task_secrets WHERE tenant_id=$1 AND scope='scheduled_task' AND scope_id=$2",
			[tenantId, scopeId],
		);
		return result.rowCount ?? 0;
	}
	async rewrapAll(box: SecretBox) {
		let changed = 0;
		const result = await this.pool.query(
			"SELECT tenant_id,scope_id,name,owner_user_id,value_sealed FROM task_secrets",
		);
		for (const row of result.rows) {
			const sealed = String(row.value_sealed);
			const next = box.rewrap(
				sealed,
				aadOf({
					tenantId: String(row.tenant_id),
					owner: String(row.owner_user_id),
					scopeId: String(row.scope_id),
					name: String(row.name),
				}),
			);
			if (next === sealed) continue;
			await this.pool.query(
				`UPDATE task_secrets SET value_sealed=$4
				 WHERE tenant_id=$1 AND scope_id=$2 AND name=$3 AND value_sealed=$5`,
				[row.tenant_id, row.scope_id, row.name, next, sealed],
			);
			changed += 1;
		}
		return changed;
	}
}

export class InMemorySecretRows implements SecretRows {
	private readonly rows = new Map<string, SecretRow>();
	private key(tenantId: string, scopeId: string, name: string) {
		return `${tenantId}\u0000${scopeId}\u0000${name}`;
	}
	async upsert(row: SecretRow) {
		const key = this.key(row.tenantId, row.scopeId, row.name);
		const existing = this.rows.get(key);
		if (existing && existing.owner !== row.owner) return;
		this.rows.set(key, {
			...row,
			createdAt: existing?.createdAt ?? row.createdAt,
		});
	}
	async list(tenantId: string, scopeId: string) {
		return [...this.rows.values()]
			.filter((row) => row.tenantId === tenantId && row.scopeId === scopeId)
			.sort((a, b) => a.name.localeCompare(b.name))
			.map((row) => ({ ...row }));
	}
	async delete(tenantId: string, scopeId: string, name: string) {
		return this.rows.delete(this.key(tenantId, scopeId, name));
	}
	async deleteScope(tenantId: string, scopeId: string) {
		let n = 0;
		for (const [key, row] of this.rows)
			if (row.tenantId === tenantId && row.scopeId === scopeId) {
				this.rows.delete(key);
				n += 1;
			}
		return n;
	}
	async rewrapAll(box: SecretBox) {
		let changed = 0;
		for (const [key, row] of this.rows) {
			const next = box.rewrap(row.valueSealed, aadOf(row));
			if (next !== row.valueSealed) {
				this.rows.set(key, { ...row, valueSealed: next });
				changed += 1;
			}
		}
		return changed;
	}
}

export type SecretAudit = (event: {
	action: string;
	tenantId: string;
	actor: string;
	resourceId: string;
	outcome: "success" | "denied" | "failure";
	/** Names only. */
	metadata?: Record<string, unknown>;
}) => Promise<void> | void;

export class TaskSecrets {
	private readonly now: () => Date;
	constructor(
		private readonly deps: {
			rows: SecretRows;
			box: SecretBox;
			audit?: SecretAudit;
			now?: () => Date;
		},
	) {
		this.now = deps.now ?? (() => new Date());
	}

	private audit(
		tenantId: string,
		actor: string,
		taskId: string,
		action: string,
		names: string[],
	) {
		return Promise.resolve(
			this.deps.audit?.({
				action: `task-secret.${action}`,
				tenantId,
				actor,
				resourceId: taskId,
				outcome: "success",
				metadata: { names },
			}),
		).catch(() => undefined);
	}

	/** Names, not values. `owner` must own the task: the route checks that. */
	async names(tenantId: string, taskId: string): Promise<SecretName[]> {
		return (await this.deps.rows.list(tenantId, taskId)).map((row) => ({
			name: row.name,
			updatedAt: row.updatedAt,
		}));
	}

	async set(
		tenantId: string,
		owner: string,
		taskId: string,
		values: Record<string, string>,
	): Promise<SecretName[]> {
		const problem = checkSecretSet(values);
		if (problem) throw new SecretError(problem);
		const existing = await this.deps.rows.list(tenantId, taskId);
		const merged = new Set([
			...existing.map((row) => row.name),
			...Object.keys(values),
		]);
		if (merged.size > MAX_SECRETS_PER_TASK)
			throw new SecretError(`a task can have ${MAX_SECRETS_PER_TASK} secrets`);
		const at = this.now().toISOString();
		for (const [name, value] of Object.entries(values)) {
			const row = { tenantId, owner, scopeId: taskId, name };
			await this.deps.rows.upsert({
				...row,
				scope: "scheduled_task",
				valueSealed: this.deps.box.seal(value, aadOf(row)),
				createdAt: at,
				updatedAt: at,
			});
		}
		await this.audit(
			tenantId,
			owner,
			taskId,
			existing.length ? "set" : "create",
			Object.keys(values),
		);
		return this.names(tenantId, taskId);
	}

	async remove(
		tenantId: string,
		owner: string,
		taskId: string,
		name: string,
	): Promise<boolean> {
		const removed = await this.deps.rows.delete(tenantId, taskId, name);
		if (removed) await this.audit(tenantId, owner, taskId, "delete", [name]);
		return removed;
	}

	async removeAll(tenantId: string, owner: string, taskId: string) {
		const names = (await this.deps.rows.list(tenantId, taskId)).map(
			(row) => row.name,
		);
		const n = await this.deps.rows.deleteScope(tenantId, taskId);
		if (n) await this.audit(tenantId, owner, taskId, "delete-all", names);
		return n;
	}

	/** One value of the task, if its owner set it: for the launcher only. */
	async valueOf(
		tenantId: string,
		owner: string,
		taskId: string,
		name: string,
	): Promise<string | undefined> {
		const row = (await this.deps.rows.list(tenantId, taskId)).find(
			(candidate) => candidate.name === name && candidate.owner === owner,
		);
		return row ? this.deps.box.open(row.valueSealed, aadOf(row)) : undefined;
	}

	/** The values for a run of the task: for the launcher only, never a route. */
	async valuesForRun(
		tenantId: string,
		owner: string,
		taskId: string,
		runId: string,
	): Promise<Record<string, string>> {
		const out: Record<string, string> = {};
		const rows = await this.deps.rows.list(tenantId, taskId);
		for (const row of rows) {
			// Another person's value never goes into this person's run.
			if (row.owner !== owner) continue;
			out[row.name] = this.deps.box.open(row.valueSealed, aadOf(row));
		}
		if (rows.length)
			await Promise.resolve(
				this.deps.audit?.({
					action: "task-secret.use",
					tenantId,
					actor: owner,
					resourceId: taskId,
					outcome: "success",
					metadata: { runId, names: Object.keys(out) },
				}),
			).catch(() => undefined);
		return out;
	}

	rewrapAll(): Promise<number> {
		return this.deps.rows.rewrapAll(this.deps.box);
	}
}
