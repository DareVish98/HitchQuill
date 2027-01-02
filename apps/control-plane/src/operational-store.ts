import { randomUUID } from "node:crypto";
import type pg from "pg";
import { type AuditRecord, hashAuditRecord } from "./audit-export.js";
import { StoreError } from "./usage-store.js";

export type ResourceKind =
	| "policy"
	| "harness-catalog"
	| "harness-policy"
	| "mcp-server"
	| "routing-table"
	| "automation"
	| "memory"
	| "integration"
	| "scim-user"
	| "scim-group"
	| "incident"
	| "evidence-reference"
	| "session"
	| "update-metadata"
	| "user-directory"
	| "feedback"
	| "feedback-attachment"
	| "remote-task-policy"
	| "memory-policy"
	| "slack-policy";

export type StoredResource<T = Record<string, unknown>> = T & {
	version?: number;
	updatedAt?: string;
};

export type RunRecord = Record<string, unknown> & {
	id: string;
	tenantId: string;
	status: string;
	version: number;
	cursor: number;
};

export type EventPage = {
	events: Array<{
		cursor: number;
		type: string;
		payload: Record<string, unknown>;
		timestamp: string;
	}>;
	cursor: number;
	gap: null | { requested: number; earliest: number };
};

/** The most audit rows one call returns, whatever the caller asks for. */
export const AUDIT_PAGE_HARD_LIMIT = 100_000;

export interface OperationalRepository {
	migrate(): Promise<void>;
	close(): Promise<void>;
	health(): Promise<{ ok: boolean; latencyMs?: number; error?: string }>;
	listResources<T>(
		tenantId: string,
		kind: ResourceKind,
	): Promise<Array<StoredResource<T>>>;
	getResource<T>(
		tenantId: string,
		kind: ResourceKind,
		id: string,
	): Promise<StoredResource<T> | undefined>;
	putResource<T extends Record<string, unknown>>(
		tenantId: string,
		kind: ResourceKind,
		id: string,
		document: T,
		actorId: string,
		expectedVersion?: number,
	): Promise<StoredResource<T>>;
	deleteResource(
		tenantId: string,
		kind: ResourceKind,
		id: string,
		actorId: string,
	): Promise<boolean>;
	listWorkers<T>(tenantId: string): Promise<T[]>;
	registerWorker<T extends Record<string, unknown>>(
		tenantId: string,
		worker: T,
	): Promise<T>;
	heartbeatWorker(
		tenantId: string,
		id: string,
		leaseToken?: string,
	): Promise<Record<string, unknown>>;
	createRun(
		tenantId: string,
		input: Record<string, unknown> & { idempotencyKey: string },
		state: Record<string, unknown>,
		policySnapshot: Record<string, unknown>,
		actorId: string,
	): Promise<{ run: RunRecord; duplicate: boolean }>;
	listRuns(tenantId: string): Promise<RunRecord[]>;
	/** The runs one person created, in the same order as `listRuns`. */
	listRunsCreatedBy(tenantId: string, userId: string): Promise<RunRecord[]>;
	getRun(tenantId: string, id: string): Promise<RunRecord>;
	appendRunEvent(
		tenantId: string,
		id: string,
		commandId: string,
		type: string,
		payload: Record<string, unknown>,
		actorId: string,
	): Promise<{
		duplicate: boolean;
		run: RunRecord;
		events: EventPage["events"];
	}>;
	claimRun(
		tenantId: string,
		id: string,
		commandId: string,
		workerId: string,
		leaseSeconds: number,
		actorId: string,
	): Promise<{ duplicate: boolean; run: RunRecord }>;
	recoverRun(
		tenantId: string,
		id: string,
		commandId: string,
		actorId: string,
	): Promise<{ duplicate: boolean; run: RunRecord }>;
	readRunEvents(
		tenantId: string,
		id: string,
		cursor: number,
		limit: number,
	): Promise<EventPage>;
	appendOperationalEvent(
		tenantId: string,
		aggregateType: string,
		aggregateId: string,
		idempotencyKey: string,
		eventType: string,
		payload: Record<string, unknown>,
		actorId: string,
		destination?: "notification" | "otel" | "siem",
	): Promise<{ duplicate: boolean; event: EventPage["events"][number] }>;
	/** Newest first. `before` (an ISO time) pages back; `limit` bounds the page. */
	listAudit(
		tenantId: string,
		options?: { limit?: number; before?: string },
	): Promise<Record<string, unknown>[]>;
	recordAudit(input: {
		tenantId: string;
		actorId: string;
		actorRole: string;
		action: string;
		resourceType: string;
		resourceId: string;
		outcome: string;
		correlationId?: string;
		metadata?: Record<string, string | number | boolean>;
	}): Promise<void>;
	requeueExpiredRuns(limit?: number): Promise<number>;
	enforceRetention(at: Date, limit?: number): Promise<number>;
	readOperationalEvents(
		tenantId: string,
		cursor: number,
		limit: number,
	): Promise<EventPage>;
	subscribe(
		listener: (cursor: number, tenantId: string) => void,
	): Promise<() => Promise<void>>;
	processOutbox(
		instanceId: string,
		deliver: (event: {
			destination: string;
			eventType: string;
			idempotencyKey: string;
			payload: Record<string, unknown>;
		}) => Promise<void>,
		limit?: number,
	): Promise<number>;
	dispatchDueAutomations(instanceId: string, limit?: number): Promise<number>;
}

export class PostgresOperationalRepository implements OperationalRepository {
	constructor(private readonly pool: pg.Pool) {}

	async migrate(): Promise<void> {
		// Migrations are owned by UsageStore's versioned runner.
	}

	async close(): Promise<void> {}

	async health(): Promise<{ ok: boolean; latencyMs?: number; error?: string }> {
		const started = Date.now();
		try {
			await this.pool.query("SELECT 1");
			return { ok: true, latencyMs: Date.now() - started };
		} catch (error) {
			return {
				ok: false,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}

	async listResources<T>(
		tenantId: string,
		kind: ResourceKind,
	): Promise<Array<StoredResource<T>>> {
		const result = await this.pool.query(
			`SELECT document,version,updated_at FROM control_plane_resources
			  WHERE tenant_id=$1 AND kind=$2 AND deleted_at IS NULL ORDER BY id`,
			[tenantId, kind],
		);
		return result.rows.map((row) => decorate(row.document, row));
	}

	async getResource<T>(
		tenantId: string,
		kind: ResourceKind,
		id: string,
	): Promise<StoredResource<T> | undefined> {
		const row = (
			await this.pool.query(
				`SELECT document,version,updated_at FROM control_plane_resources
				  WHERE tenant_id=$1 AND kind=$2 AND id=$3 AND deleted_at IS NULL`,
				[tenantId, kind, id],
			)
		).rows[0];
		return row ? decorate(row.document, row) : undefined;
	}

	async putResource<T extends Record<string, unknown>>(
		tenantId: string,
		kind: ResourceKind,
		id: string,
		document: T,
		actorId: string,
		expectedVersion?: number,
	): Promise<StoredResource<T>> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			await ensureTenant(client, tenantId);
			const result = await client.query(
				`INSERT INTO control_plane_resources
				 (tenant_id,kind,id,document,created_by,updated_by)
				 VALUES($1,$2,$3,$4,$5,$5)
				 ON CONFLICT (tenant_id,kind,id) DO UPDATE SET
				   document=EXCLUDED.document,updated_by=EXCLUDED.updated_by,
				   version=control_plane_resources.version+1,updated_at=now(),deleted_at=NULL
				 WHERE $6::bigint IS NULL OR control_plane_resources.version=$6
				 RETURNING document,version,updated_at`,
				[tenantId, kind, id, document, actorId, expectedVersion],
			);
			if (!result.rows[0])
				throw new StoreError(409, `${kind} version conflict`);
			await insertEvent(
				client,
				tenantId,
				kind,
				id,
				`put:${result.rows[0].version}`,
				`${kind}.updated`,
				{
					id,
					version: Number(result.rows[0].version),
				},
				actorId,
			);
			if (
				kind === "automation" &&
				(document.trigger as { type?: string } | undefined)?.type === "schedule"
			)
				await client.query(
					`INSERT INTO automation_schedule_state
					 (tenant_id,automation_id,next_run_at)
					 VALUES($1,$2,now())
					 ON CONFLICT (tenant_id,automation_id) DO UPDATE SET
					   next_run_at=COALESCE(automation_schedule_state.next_run_at,now()),
					   version=automation_schedule_state.version+1,updated_at=now()`,
					[tenantId, id],
				);
			await client.query("COMMIT");
			return decorate(result.rows[0].document, result.rows[0]);
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		} finally {
			client.release();
		}
	}

	async deleteResource(
		tenantId: string,
		kind: ResourceKind,
		id: string,
		actorId: string,
	): Promise<boolean> {
		const result = await this.pool.query(
			`UPDATE control_plane_resources
			    SET deleted_at=now(),updated_at=now(),updated_by=$4,version=version+1
			  WHERE tenant_id=$1 AND kind=$2 AND id=$3 AND deleted_at IS NULL`,
			[tenantId, kind, id, actorId],
		);
		return (result.rowCount ?? 0) > 0;
	}

	async listWorkers<T>(tenantId: string): Promise<T[]> {
		return (
			await this.pool.query(
				`SELECT id,labels,capacity,public_key AS "publicKey",
				        last_seen_at AS "lastSeenAt",status,version
				   FROM workers WHERE tenant_id=$1 AND deleted_at IS NULL ORDER BY id`,
				[tenantId],
			)
		).rows as T[];
	}

	async registerWorker<T extends Record<string, unknown>>(
		tenantId: string,
		worker: T,
	): Promise<T> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			await ensureTenant(client, tenantId);
			const row = (
				await client.query(
					`INSERT INTO workers(tenant_id,id,labels,capacity,public_key)
					 VALUES($1,$2,$3,$4,$5)
					 ON CONFLICT (tenant_id,id) DO UPDATE SET labels=EXCLUDED.labels,
					   capacity=EXCLUDED.capacity,public_key=EXCLUDED.public_key,status='online',
					   last_seen_at=now(),deleted_at=NULL,version=workers.version+1
					 RETURNING id,labels,capacity,public_key AS "publicKey",
					           last_seen_at AS "lastSeenAt",status,version`,
					[
						tenantId,
						worker.id,
						worker.labels,
						worker.capacity,
						worker.publicKey,
					],
				)
			).rows[0];
			await client.query("COMMIT");
			return row;
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		} finally {
			client.release();
		}
	}

	async heartbeatWorker(
		tenantId: string,
		id: string,
		leaseToken?: string,
	): Promise<Record<string, unknown>> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			const worker = (
				await client.query(
					`UPDATE workers SET last_seen_at=now(),status='online',version=version+1
					  WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL
					  RETURNING id,labels,capacity,public_key AS "publicKey",
					            last_seen_at AS "lastSeenAt",status,version`,
					[tenantId, id],
				)
			).rows[0];
			if (!worker) throw new StoreError(404, "worker not found");
			if (leaseToken)
				await client.query(
					`UPDATE agent_runs SET lease_expires_at=now()+interval '5 minutes',
					 version=version+1,updated_at=now()
					 WHERE tenant_id=$1 AND worker_id=$2 AND lease_token=$3 AND status='running'`,
					[tenantId, id, leaseToken],
				);
			await client.query("COMMIT");
			return worker;
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		} finally {
			client.release();
		}
	}

	async createRun(
		tenantId: string,
		input: Record<string, unknown> & { idempotencyKey: string },
		state: Record<string, unknown>,
		policySnapshot: Record<string, unknown>,
		actorId: string,
	): Promise<{ run: RunRecord; duplicate: boolean }> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			await ensureTenant(client, tenantId);
			const result = await client.query(
				`INSERT INTO agent_runs
				 (tenant_id,id,idempotency_key,repository,base_ref,owner_id,objective_hash,
				  execution,operational_state,policy_snapshot,status,retain_until)
				 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'queued',$11)
				 ON CONFLICT (tenant_id,idempotency_key) DO UPDATE
				   SET idempotency_key=EXCLUDED.idempotency_key
				 RETURNING *,(xmax=0) AS created`,
				[
					tenantId,
					state.id,
					input.idempotencyKey,
					input.repository ?? null,
					input.baseRef,
					input.owner,
					state.objectiveHash,
					input.execution,
					state,
					policySnapshot,
					state.retainUntil ?? null,
				],
			);
			const row = result.rows[0];
			if (row.created)
				await insertEvent(
					client,
					tenantId,
					"agent-run",
					String(row.id),
					input.idempotencyKey,
					"agent-run.created",
					row.operational_state,
					actorId,
				);
			await client.query("COMMIT");
			return {
				run: await loadRun(client, tenantId, String(row.id)),
				duplicate: !row.created,
			};
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		} finally {
			client.release();
		}
	}

	async listRuns(tenantId: string): Promise<RunRecord[]> {
		const result = await this.pool.query(
			`${RUN_SELECT} WHERE r.tenant_id=$1 AND r.deleted_at IS NULL
			  ORDER BY r.created_at`,
			[tenantId],
		);
		return result.rows.map((row) => runRow(tenantId, row));
	}

	async listRunsCreatedBy(
		tenantId: string,
		userId: string,
	): Promise<RunRecord[]> {
		// Spelled as in the agent_runs_created_by index, or it is not used.
		const result = await this.pool.query(
			`${RUN_SELECT} WHERE r.tenant_id=$1 AND r.deleted_at IS NULL
			    AND r.operational_state->>'createdBy'=$2
			  ORDER BY r.created_at`,
			[tenantId, userId],
		);
		return result.rows.map((row) => runRow(tenantId, row));
	}

	async getRun(tenantId: string, id: string): Promise<RunRecord> {
		return loadRun(this.pool, tenantId, id);
	}

	async appendRunEvent(
		tenantId: string,
		id: string,
		commandId: string,
		type: string,
		payload: Record<string, unknown>,
		actorId: string,
	): Promise<{
		duplicate: boolean;
		run: RunRecord;
		events: EventPage["events"];
	}> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			const row = (
				await client.query(
					"SELECT * FROM agent_runs WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
					[tenantId, id],
				)
			).rows[0];
			if (!row) throw new StoreError(404, "agent run not found");
			const duplicate = await findEvent(
				client,
				tenantId,
				"agent-run",
				id,
				commandId,
			);
			if (duplicate) {
				await client.query("COMMIT");
				return {
					duplicate: true,
					run: await loadRun(client, tenantId, id),
					events: [duplicate],
				};
			}
			const next = reduceRun(row.operational_state, type, payload);
			const status = String(next.status);
			const version = Number(row.version) + 1;
			await client.query(
				`UPDATE agent_runs SET operational_state=$3,status=$4,version=$5,updated_at=now(),
				   completed_at=CASE WHEN $4 IN ('completed','failed','cancelled') THEN now() ELSE completed_at END,
				   worker_id=CASE WHEN $4 IN ('completed','failed','cancelled','interrupted') THEN NULL ELSE worker_id END,
				   lease_token=CASE WHEN $4 IN ('completed','failed','cancelled','interrupted') THEN NULL ELSE lease_token END,
				   lease_expires_at=CASE WHEN $4 IN ('completed','failed','cancelled','interrupted') THEN NULL ELSE lease_expires_at END
				 WHERE tenant_id=$1 AND id=$2`,
				[tenantId, id, next, status, version],
			);
			const event = await insertEvent(
				client,
				tenantId,
				"agent-run",
				id,
				commandId,
				`agent-run.${type}`,
				payload,
				actorId,
				version,
			);
			await client.query("COMMIT");
			return {
				duplicate: false,
				run: await loadRun(client, tenantId, id),
				events: [event],
			};
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		} finally {
			client.release();
		}
	}

	async claimRun(
		tenantId: string,
		id: string,
		commandId: string,
		workerId: string,
		leaseSeconds: number,
		actorId: string,
	): Promise<{ duplicate: boolean; run: RunRecord }> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			const current = (
				await client.query(
					"SELECT status,operational_state FROM agent_runs WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
					[tenantId, id],
				)
			).rows[0];
			if (!current) throw new StoreError(404, "agent run not found");
			const duplicate = await findEvent(
				client,
				tenantId,
				"agent-run",
				id,
				commandId,
			);
			if (duplicate) {
				await client.query("COMMIT");
				return { duplicate: true, run: await loadRun(client, tenantId, id) };
			}
			const worker = (
				await client.query(
					`SELECT labels FROM workers WHERE tenant_id=$1 AND id=$2 AND status='online'
					  AND deleted_at IS NULL FOR UPDATE`,
					[tenantId, workerId],
				)
			).rows[0];
			if (!worker) throw new StoreError(409, "worker is not available");
			const requiredResidency = current.operational_state.dataResidency;
			if (
				typeof requiredResidency === "string" &&
				worker.labels?.region !== requiredResidency
			)
				throw new StoreError(
					409,
					`worker region does not satisfy required residency ${requiredResidency}`,
				);
			const leaseToken = randomUUID();
			const row = (
				await client.query(
					`UPDATE agent_runs SET status='running',worker_id=$3::text,lease_token=$4::uuid,
					   lease_expires_at=now()+($5::integer::text||' seconds')::interval,
					   attempt=attempt+1,version=version+1,updated_at=now(),
					   operational_state=operational_state||jsonb_build_object(
					     'status','running','workerId',$3::text,'leaseToken',$4::text,
					     'leaseExpiresAt',(now()+($5::integer::text||' seconds')::interval)::text,
					     'updatedAt',now()::text)
					  WHERE tenant_id=$1 AND id=$2 AND status IN ('queued','interrupted')
					    AND deleted_at IS NULL
					  RETURNING version`,
					[tenantId, id, workerId, leaseToken, leaseSeconds],
				)
			).rows[0];
			if (!row) throw new StoreError(409, "run is not claimable");
			await insertEvent(
				client,
				tenantId,
				"agent-run",
				id,
				commandId,
				"agent-run.claimed",
				{ workerId, leaseToken, leaseSeconds },
				actorId,
				Number(row.version),
			);
			await client.query("COMMIT");
			return { duplicate: false, run: await loadRun(client, tenantId, id) };
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		} finally {
			client.release();
		}
	}

	async recoverRun(
		tenantId: string,
		id: string,
		commandId: string,
		actorId: string,
	): Promise<{ duplicate: boolean; run: RunRecord }> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			const current = (
				await client.query(
					"SELECT status FROM agent_runs WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
					[tenantId, id],
				)
			).rows[0];
			if (!current) throw new StoreError(404, "agent run not found");
			const duplicate = await findEvent(
				client,
				tenantId,
				"agent-run",
				id,
				commandId,
			);
			if (duplicate) {
				await client.query("COMMIT");
				return { duplicate: true, run: await loadRun(client, tenantId, id) };
			}
			const row = (
				await client.query(
					`UPDATE agent_runs SET status='interrupted',worker_id=NULL,lease_token=NULL,
					   lease_expires_at=NULL,version=version+1,updated_at=now(),
					   operational_state=operational_state||jsonb_build_object(
					     'status','interrupted','workerId',NULL,'leaseToken',NULL,
					     'leaseExpiresAt',NULL,'recoveredAt',now()::text,'updatedAt',now()::text)
					  WHERE tenant_id=$1 AND id=$2 AND status='running' AND lease_expires_at<=now()
					  RETURNING version`,
					[tenantId, id],
				)
			).rows[0];
			if (!row) throw new StoreError(409, "run lease has not expired");
			await insertEvent(
				client,
				tenantId,
				"agent-run",
				id,
				commandId,
				"agent-run.interrupted",
				{ reason: "lease-expired" },
				actorId,
				Number(row.version),
			);
			await client.query("COMMIT");
			return { duplicate: false, run: await loadRun(client, tenantId, id) };
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		} finally {
			client.release();
		}
	}

	async readRunEvents(
		tenantId: string,
		id: string,
		cursor: number,
		limit: number,
	): Promise<EventPage> {
		await this.getRun(tenantId, id);
		const rows = (
			await this.pool.query(
				`SELECT cursor,event_type,payload,occurred_at FROM operational_events
				  WHERE tenant_id=$1 AND aggregate_type='agent-run' AND aggregate_id=$2 AND cursor>$3
				  ORDER BY cursor LIMIT $4`,
				[tenantId, id, cursor, limit],
			)
		).rows;
		const events = rows.map(eventRow);
		return { events, cursor: events.at(-1)?.cursor ?? cursor, gap: null };
	}

	async appendOperationalEvent(
		tenantId: string,
		aggregateType: string,
		aggregateId: string,
		idempotencyKey: string,
		eventType: string,
		payload: Record<string, unknown>,
		actorId: string,
		destination?: "notification" | "otel" | "siem",
	): Promise<{ duplicate: boolean; event: EventPage["events"][number] }> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			await ensureTenant(client, tenantId);
			await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
				`${tenantId}:${aggregateType}:${aggregateId}`,
			]);
			const duplicate = await findEvent(
				client,
				tenantId,
				aggregateType,
				aggregateId,
				idempotencyKey,
			);
			if (duplicate) {
				await client.query("COMMIT");
				return { duplicate: true, event: duplicate };
			}
			const version = Number(
				(
					await client.query(
						`SELECT COALESCE(max(aggregate_version),0)+1 version FROM operational_events
						  WHERE tenant_id=$1 AND aggregate_type=$2 AND aggregate_id=$3`,
						[tenantId, aggregateType, aggregateId],
					)
				).rows[0].version,
			);
			const event = await insertEvent(
				client,
				tenantId,
				aggregateType,
				aggregateId,
				idempotencyKey,
				eventType,
				payload,
				actorId,
				version,
			);
			if (destination)
				await client.query(
					`INSERT INTO outbox_events
					 (id,tenant_id,event_cursor,destination,event_type,payload,idempotency_key)
					 VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
					[
						randomUUID(),
						tenantId,
						event.cursor,
						destination,
						eventType,
						payload,
						idempotencyKey,
					],
				);
			await client.query("COMMIT");
			return { duplicate: false, event };
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		} finally {
			client.release();
		}
	}

	async listAudit(
		tenantId: string,
		options: { limit?: number; before?: string } = {},
	): Promise<Record<string, unknown>[]> {
		return (
			await this.pool.query(
				`SELECT id,occurred_at AS timestamp,tenant_id AS "tenantId",actor_id AS actor,
				        actor_role AS "actorRole",action,resource_type AS "resourceType",
				        resource_id AS resource,outcome,correlation_id AS "correlationId",metadata,
				        previous_hash AS "previousHash",event_hash AS "eventHash"
				   FROM audit_events
				  WHERE tenant_id=$1 AND ($2::timestamptz IS NULL OR occurred_at < $2::timestamptz)
				  ORDER BY chain_sequence DESC
				  LIMIT $3`,
				[
					tenantId,
					options.before ?? null,
					options.limit ?? AUDIT_PAGE_HARD_LIMIT,
				],
			)
		).rows;
	}

	async recordAudit(
		input: Parameters<OperationalRepository["recordAudit"]>[0],
	): Promise<void> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			await ensureTenant(client, input.tenantId);
			await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
				`audit:${input.tenantId}`,
			]);
			const id = randomUUID();
			const timestamp = new Date();
			const previousHash =
				(
					await client.query<{ event_hash: string }>(
						`SELECT event_hash FROM audit_events
						  WHERE tenant_id=$1 ORDER BY chain_sequence DESC LIMIT 1`,
						[input.tenantId],
					)
				).rows[0]?.event_hash ?? null;
			const record: Omit<AuditRecord, "eventHash"> = {
				id,
				timestamp,
				tenantId: input.tenantId,
				actor: input.actorId,
				actorRole: input.actorRole,
				action: input.action,
				resourceType: input.resourceType,
				resource: input.resourceId,
				outcome: input.outcome,
				...(input.correlationId ? { correlationId: input.correlationId } : {}),
				metadata: input.metadata ?? {},
				previousHash,
			};
			const eventHash = hashAuditRecord(record);
			await client.query(
				`INSERT INTO audit_events
				 (tenant_id,id,actor_id,actor_role,action,resource_type,resource_id,
				  outcome,correlation_id,metadata,occurred_at,previous_hash,event_hash)
				 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
				[
					input.tenantId,
					id,
					input.actorId,
					input.actorRole,
					input.action,
					input.resourceType,
					input.resourceId,
					input.outcome,
					input.correlationId,
					input.metadata ?? {},
					timestamp,
					previousHash,
					eventHash,
				],
			);
			await client.query("COMMIT");
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		} finally {
			client.release();
		}
	}

	async requeueExpiredRuns(limit = 100): Promise<number> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			const result = await client.query(
				`WITH expired AS (
				   SELECT tenant_id,id FROM agent_runs
				    WHERE status='running' AND lease_expires_at<=now()
				    ORDER BY lease_expires_at FOR UPDATE SKIP LOCKED LIMIT $1
				 )
				 UPDATE agent_runs r SET status='interrupted',worker_id=NULL,lease_token=NULL,
				   lease_expires_at=NULL,version=r.version+1,updated_at=now(),
				   operational_state=r.operational_state||'{"status":"interrupted","workerId":null,"leaseToken":null,"leaseExpiresAt":null}'::jsonb
				  FROM expired e WHERE r.tenant_id=e.tenant_id AND r.id=e.id
				  RETURNING r.tenant_id,r.id,r.version`,
				[limit],
			);
			for (const row of result.rows)
				await insertEvent(
					client,
					row.tenant_id,
					"agent-run",
					String(row.id),
					`lease-expired:${row.version}`,
					"agent-run.interrupted",
					{ reason: "lease-expired" },
					"system",
					Number(row.version),
				);
			await client.query("COMMIT");
			return result.rowCount ?? 0;
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		} finally {
			client.release();
		}
	}

	async enforceRetention(at: Date, limit = 100): Promise<number> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			const expired = (
				await client.query<{ tenant_id: string; id: string }>(
					`SELECT tenant_id,id::text FROM agent_runs
					  WHERE retain_until IS NOT NULL AND retain_until<=$1 AND deleted_at IS NULL
					  ORDER BY retain_until FOR UPDATE SKIP LOCKED LIMIT $2`,
					[at, limit],
				)
			).rows;
			for (const row of expired) {
				await client.query(
					`DELETE FROM operational_events
					  WHERE tenant_id=$1 AND aggregate_type='agent-run' AND aggregate_id=$2`,
					[row.tenant_id, row.id],
				);
				await client.query(
					`UPDATE agent_runs SET status='tombstoned',deleted_at=$3,updated_at=$3,
					   worker_id=NULL,lease_token=NULL,lease_expires_at=NULL,
					   operational_state=jsonb_build_object('id',$2::text,'status','tombstoned','deletedAt',$3::text)
					 WHERE tenant_id=$1 AND id=$2::uuid`,
					[row.tenant_id, row.id, at],
				);
			}
			await client.query("COMMIT");
			return expired.length;
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		} finally {
			client.release();
		}
	}

	async readOperationalEvents(
		tenantId: string,
		cursor: number,
		limit: number,
	): Promise<EventPage> {
		const rows = (
			await this.pool.query(
				`SELECT cursor,event_type,payload,occurred_at FROM operational_events
				  WHERE tenant_id=$1 AND cursor>$2 ORDER BY cursor LIMIT $3`,
				[tenantId, cursor, limit],
			)
		).rows;
		const events = rows.map(eventRow);
		return { events, cursor: events.at(-1)?.cursor ?? cursor, gap: null };
	}

	async subscribe(
		listener: (cursor: number, tenantId: string) => void,
	): Promise<() => Promise<void>> {
		const client = await this.pool.connect();
		const onNotification = (message: pg.Notification) => {
			if (
				message.channel !== "hitchquill_operational_events" ||
				!message.payload
			)
				return;
			try {
				const payload = JSON.parse(message.payload) as {
					cursor: number;
					tenantId: string;
				};
				listener(Number(payload.cursor), payload.tenantId);
			} catch {
				// Durable cursor polling repairs malformed/lost notifications.
			}
		};
		client.on("notification", onNotification);
		await client.query("LISTEN hitchquill_operational_events");
		return async () => {
			await client
				.query("UNLISTEN hitchquill_operational_events")
				.catch(() => undefined);
			client.removeListener("notification", onNotification);
			client.release();
		};
	}

	async processOutbox(
		instanceId: string,
		deliver: (event: {
			destination: string;
			eventType: string;
			idempotencyKey: string;
			payload: Record<string, unknown>;
		}) => Promise<void>,
		limit = 25,
	): Promise<number> {
		let processed = 0;
		for (; processed < limit; processed++) {
			const client = await this.pool.connect();
			let row: Record<string, unknown> | undefined;
			try {
				await client.query("BEGIN");
				row = (
					await client.query(
						`SELECT * FROM outbox_events
						  WHERE status IN ('pending','delivering') AND available_at<=now()
						    AND (locked_until IS NULL OR locked_until<=now())
						  ORDER BY available_at,created_at FOR UPDATE SKIP LOCKED LIMIT 1`,
					)
				).rows[0];
				if (!row) {
					await client.query("COMMIT");
					break;
				}
				await client.query(
					`UPDATE outbox_events SET status='delivering',locked_by=$2,
					   locked_until=now()+interval '30 seconds',attempt_count=attempt_count+1
					  WHERE id=$1`,
					[row.id, instanceId],
				);
				await client.query("COMMIT");
			} catch (error) {
				await client.query("ROLLBACK");
				throw error;
			} finally {
				client.release();
			}
			try {
				await deliver({
					destination: String(row.destination),
					eventType: String(row.event_type),
					idempotencyKey: String(row.idempotency_key),
					payload: row.payload as Record<string, unknown>,
				});
				await this.pool.query(
					`UPDATE outbox_events SET status='delivered',delivered_at=now(),
					   locked_by=NULL,locked_until=NULL,last_error=NULL WHERE id=$1`,
					[row.id],
				);
			} catch (error) {
				const attempt = Number(row.attempt_count) + 1;
				await this.pool.query(
					`UPDATE outbox_events SET status=CASE WHEN attempt_count>=12 THEN 'dead' ELSE 'pending' END,
					   available_at=now()+(LEAST(300,power(2,LEAST(attempt_count,8)))::text||' seconds')::interval,
					   locked_by=NULL,locked_until=NULL,last_error=$2 WHERE id=$1`,
					[
						row.id,
						(error instanceof Error ? error.message : String(error)).slice(
							0,
							2_000,
						),
					],
				);
				if (attempt >= 12) continue;
			}
		}
		return processed;
	}

	async dispatchDueAutomations(
		instanceId: string,
		limit = 25,
	): Promise<number> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			const due = await client.query(
				`SELECT s.tenant_id,s.automation_id,s.version,r.document
				   FROM automation_schedule_state s
				   JOIN control_plane_resources r
				     ON r.tenant_id=s.tenant_id AND r.kind='automation' AND r.id=s.automation_id
				  WHERE s.next_run_at<=now() AND r.deleted_at IS NULL
				    AND COALESCE((r.document->>'enabled')::boolean,false)
				    AND (s.lease_expires_at IS NULL OR s.lease_expires_at<=now())
				  ORDER BY s.next_run_at
				  FOR UPDATE OF s SKIP LOCKED LIMIT $1`,
				[limit],
			);
			for (const row of due.rows) {
				const idempotencyKey = `schedule:${row.version}`;
				const cron = String(row.document?.trigger?.cron ?? "");
				const nextRunAt = nextCronOccurrence(cron, new Date());
				const event = await insertEvent(
					client,
					row.tenant_id,
					"automation",
					row.automation_id,
					idempotencyKey,
					"automation.scheduled",
					{ automationId: row.automation_id, owner: "service-account" },
					instanceId,
				);
				await client.query(
					`INSERT INTO outbox_events
					 (id,tenant_id,event_cursor,destination,event_type,payload,idempotency_key)
					 VALUES($1,$2,$3,'notification','automation.scheduled',$4,$5)
					 ON CONFLICT DO NOTHING`,
					[
						randomUUID(),
						row.tenant_id,
						event.cursor,
						{ automationId: row.automation_id },
						idempotencyKey,
					],
				);
				await client.query(
					`UPDATE automation_schedule_state
					    SET last_run_at=now(),next_run_at=$3,
					        lease_owner=NULL,lease_expires_at=NULL,version=version+1,updated_at=now()
					  WHERE tenant_id=$1 AND automation_id=$2`,
					[row.tenant_id, row.automation_id, nextRunAt],
				);
			}
			await client.query("COMMIT");
			return due.rowCount ?? 0;
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		} finally {
			client.release();
		}
	}
}

/**
 * Explicit test fake. Production startup refuses to use this repository.
 */
export class InMemoryOperationalRepository implements OperationalRepository {
	private readonly resources = new Map<
		string,
		{ document: Record<string, unknown>; version: number }
	>();
	private readonly workers = new Map<string, Record<string, unknown>>();
	private readonly runs = new Map<string, RunRecord>();
	private readonly events = new Map<string, EventPage["events"]>();
	private readonly audits: Record<string, unknown>[] = [];
	private cursor = 0;
	constructor(private readonly now: () => Date = () => new Date()) {}
	async migrate() {}
	async close() {}
	async health() {
		return { ok: true };
	}
	private key(tenantId: string, ...parts: string[]) {
		return [tenantId, ...parts].join("\0");
	}
	async listResources<T>(tenantId: string, kind: ResourceKind) {
		const prefix = this.key(tenantId, kind, "");
		return [...this.resources.entries()]
			.filter(([key]) => key.startsWith(prefix))
			.map(
				([, value]) =>
					({ ...value.document, version: value.version }) as StoredResource<T>,
			);
	}
	async getResource<T>(tenantId: string, kind: ResourceKind, id: string) {
		const value = this.resources.get(this.key(tenantId, kind, id));
		return value
			? ({ ...value.document, version: value.version } as StoredResource<T>)
			: undefined;
	}
	async putResource<T extends Record<string, unknown>>(
		tenantId: string,
		kind: ResourceKind,
		id: string,
		document: T,
		_actor: string,
		expectedVersion?: number,
	) {
		const key = this.key(tenantId, kind, id);
		const current = this.resources.get(key);
		if (expectedVersion !== undefined && current?.version !== expectedVersion)
			throw new StoreError(409, `${kind} version conflict`);
		const version = (current?.version ?? 0) + 1;
		this.resources.set(key, { document, version });
		return { ...document, version } as StoredResource<T>;
	}
	async deleteResource(tenantId: string, kind: ResourceKind, id: string) {
		return this.resources.delete(this.key(tenantId, kind, id));
	}
	async listWorkers<T>(tenantId: string) {
		const prefix = this.key(tenantId, "");
		return [...this.workers.entries()]
			.filter(([key]) => key.startsWith(prefix))
			.map(([, worker]) => worker as T);
	}
	async registerWorker<T extends Record<string, unknown>>(
		tenantId: string,
		worker: T,
	) {
		const value = {
			...worker,
			lastSeenAt: this.now().toISOString(),
			status: "online",
			version: 1,
		};
		this.workers.set(this.key(tenantId, String(worker.id)), value);
		return value as T;
	}
	async heartbeatWorker(tenantId: string, id: string) {
		const key = this.key(tenantId, id);
		const worker = this.workers.get(key);
		if (!worker) throw new StoreError(404, "worker not found");
		worker.lastSeenAt = this.now().toISOString();
		return worker;
	}
	async createRun(
		tenantId: string,
		input: Record<string, unknown> & { idempotencyKey: string },
		state: Record<string, unknown>,
	) {
		const duplicate = [...this.runs.values()].find(
			(run) =>
				run.tenantId === tenantId &&
				run.idempotencyKey === input.idempotencyKey,
		);
		if (duplicate) return { run: duplicate, duplicate: true };
		const run = {
			...state,
			tenantId,
			status: "queued",
			version: 1,
			cursor: 0,
		} as RunRecord;
		this.runs.set(this.key(tenantId, run.id), run);
		await this.push(tenantId, run.id, "agent-run.created", state);
		return {
			run: this.runs.get(this.key(tenantId, run.id)) as RunRecord,
			duplicate: false,
		};
	}
	async listRuns(tenantId: string) {
		return [...this.runs.values()].filter((run) => run.tenantId === tenantId);
	}
	async listRunsCreatedBy(tenantId: string, userId: string) {
		return (await this.listRuns(tenantId)).filter(
			(run) => run.createdBy === userId,
		);
	}
	async getRun(tenantId: string, id: string) {
		const run = this.runs.get(this.key(tenantId, id));
		if (!run) throw new StoreError(404, "agent run not found");
		return run;
	}
	private async push(
		tenantId: string,
		id: string,
		type: string,
		payload: Record<string, unknown>,
	) {
		const event = {
			cursor: ++this.cursor,
			type,
			payload,
			timestamp: this.now().toISOString(),
		};
		const key = this.key(tenantId, id);
		this.events.set(key, [...(this.events.get(key) ?? []), event]);
		const run = this.runs.get(key);
		if (run) run.cursor = event.cursor;
		return event;
	}
	async appendRunEvent(
		tenantId: string,
		id: string,
		commandId: string,
		type: string,
		payload: Record<string, unknown>,
	) {
		const key = this.key(tenantId, id);
		const existing = (this.events.get(key) ?? []).find(
			(event) => event.payload.commandId === commandId,
		);
		if (existing)
			return {
				duplicate: true,
				run: await this.getRun(tenantId, id),
				events: [existing],
			};
		const run = await this.getRun(tenantId, id);
		Object.assign(run, reduceRun(run, type, payload), {
			version: run.version + 1,
		});
		const event = await this.push(tenantId, id, `agent-run.${type}`, {
			...payload,
			commandId,
		});
		return { duplicate: false, run, events: [event] };
	}
	async claimRun(
		tenantId: string,
		id: string,
		commandId: string,
		workerId: string,
		leaseSeconds: number,
	) {
		const run = await this.getRun(tenantId, id);
		const existing = (this.events.get(this.key(tenantId, id)) ?? []).some(
			(event) => event.payload.commandId === commandId,
		);
		if (existing) return { duplicate: true, run };
		if (!["queued", "interrupted"].includes(run.status))
			throw new StoreError(409, "run is not claimable");
		if (typeof run.dataResidency === "string") {
			const worker = this.workers.get(this.key(tenantId, workerId));
			if (
				!worker ||
				(worker.labels as Record<string, string> | undefined)?.region !==
					run.dataResidency
			)
				throw new StoreError(
					409,
					`worker region does not satisfy required residency ${run.dataResidency}`,
				);
		}
		const leaseExpiresAt = new Date(
			this.now().getTime() + leaseSeconds * 1000,
		).toISOString();
		Object.assign(run, {
			status: "running",
			workerId,
			leaseToken: randomUUID(),
			leaseExpiresAt,
			version: run.version + 1,
		});
		await this.push(tenantId, id, "agent-run.claimed", {
			commandId,
			workerId,
			leaseExpiresAt,
		});
		return { duplicate: false, run };
	}
	async recoverRun(tenantId: string, id: string, commandId: string) {
		const run = await this.getRun(tenantId, id);
		if (
			run.status !== "running" ||
			new Date(String(run.leaseExpiresAt)).getTime() > this.now().getTime()
		)
			throw new StoreError(409, "run lease has not expired");
		Object.assign(run, {
			status: "interrupted",
			workerId: null,
			leaseToken: null,
			leaseExpiresAt: null,
			recoveredAt: this.now().toISOString(),
			version: run.version + 1,
		});
		await this.push(tenantId, id, "agent-run.interrupted", { commandId });
		return { duplicate: false, run };
	}
	async readRunEvents(
		tenantId: string,
		id: string,
		cursor: number,
		limit: number,
	) {
		await this.getRun(tenantId, id);
		const events = (this.events.get(this.key(tenantId, id)) ?? [])
			.filter((event) => event.cursor > cursor)
			.slice(0, limit);
		return { events, cursor: events.at(-1)?.cursor ?? cursor, gap: null };
	}
	async appendOperationalEvent(
		tenantId: string,
		aggregateType: string,
		aggregateId: string,
		idempotencyKey: string,
		eventType: string,
		payload: Record<string, unknown>,
	) {
		const event = await this.push(
			tenantId,
			`${aggregateType}:${aggregateId}`,
			eventType,
			{ ...payload, idempotencyKey },
		);
		return { duplicate: false, event };
	}
	async listAudit(
		tenantId: string,
		options: { limit?: number; before?: string } = {},
	) {
		const before = options.before ? Date.parse(options.before) : undefined;
		return this.audits
			.filter(
				(event) =>
					event.tenantId === tenantId &&
					(before === undefined ||
						Date.parse(String(event.timestamp)) < before),
			)
			.slice()
			.reverse()
			.slice(0, options.limit ?? AUDIT_PAGE_HARD_LIMIT);
	}
	async recordAudit(
		input: Parameters<OperationalRepository["recordAudit"]>[0],
	) {
		const previous = this.audits
			.filter((event) => event.tenantId === input.tenantId)
			.at(-1) as AuditRecord | undefined;
		const record: Omit<AuditRecord, "eventHash"> = {
			id: randomUUID(),
			timestamp: this.now().toISOString(),
			tenantId: input.tenantId,
			actor: input.actorId,
			actorRole: input.actorRole,
			action: input.action,
			resourceType: input.resourceType,
			resource: input.resourceId,
			outcome: input.outcome,
			...(input.correlationId ? { correlationId: input.correlationId } : {}),
			metadata: input.metadata ?? {},
			previousHash: previous?.eventHash ?? null,
		};
		this.audits.push({ ...record, eventHash: hashAuditRecord(record) });
	}
	async requeueExpiredRuns() {
		return 0;
	}
	async enforceRetention(at: Date, limit = 100) {
		const expired = [...this.runs.entries()]
			.filter(([, run]) => {
				const retainUntil = run.retainUntil;
				return (
					typeof retainUntil === "string" &&
					new Date(retainUntil).getTime() <= at.getTime()
				);
			})
			.slice(0, limit);
		for (const [key, run] of expired) {
			this.events.delete(key);
			this.runs.delete(key);
			Object.assign(run, { status: "tombstoned", deletedAt: at.toISOString() });
		}
		return expired.length;
	}
	async readOperationalEvents(tenantId: string, cursor: number, limit: number) {
		const prefix = this.key(tenantId, "");
		const events = [...this.events.entries()]
			.filter(([key]) => key.startsWith(prefix))
			.flatMap(([, values]) => values)
			.filter((event) => event.cursor > cursor)
			.sort((left, right) => left.cursor - right.cursor)
			.slice(0, limit);
		return { events, cursor: events.at(-1)?.cursor ?? cursor, gap: null };
	}
	async subscribe() {
		return async () => undefined;
	}
	async processOutbox() {
		return 0;
	}
	async dispatchDueAutomations() {
		return 0;
	}
}

/** A run with the cursor of its latest event (an index lookup per run). */
const RUN_SELECT = `SELECT r.id,r.operational_state,r.status,r.version,
        COALESCE((SELECT max(e.cursor) FROM operational_events e
          WHERE e.tenant_id=r.tenant_id AND e.aggregate_type='agent-run'
            AND e.aggregate_id=r.id::text),0) cursor
   FROM agent_runs r`;

function runRow(tenantId: string, row: Record<string, unknown>): RunRecord {
	return {
		...(row.operational_state as Record<string, unknown>),
		id: String(row.id),
		tenantId,
		status: row.status,
		version: Number(row.version),
		cursor: Number(row.cursor),
	} as RunRecord;
}

async function loadRun(
	queryable: Pick<pg.Pool, "query"> | Pick<pg.PoolClient, "query">,
	tenantId: string,
	id: string,
): Promise<RunRecord> {
	const row = (
		await queryable.query(
			`${RUN_SELECT} WHERE r.tenant_id=$1 AND r.id=$2::uuid AND r.deleted_at IS NULL`,
			[tenantId, id],
		)
	).rows[0];
	if (!row) throw new StoreError(404, "agent run not found");
	return runRow(tenantId, row);
}

function decorate<T>(
	document: T,
	row: Record<string, unknown>,
): StoredResource<T> {
	return {
		...(document as Record<string, unknown>),
		version: Number(row.version),
		updatedAt:
			row.updated_at instanceof Date
				? row.updated_at.toISOString()
				: String(row.updated_at),
	} as StoredResource<T>;
}

function reduceRun(
	state: Record<string, unknown>,
	type: string,
	payload: Record<string, unknown>,
): Record<string, unknown> {
	if (["completed", "failed", "cancelled"].includes(String(state.status)))
		throw new StoreError(409, "terminal run cannot transition");
	const status =
		type === "claimed" ||
		type === "started" ||
		type === "progress" ||
		type === "checkpoint"
			? "running"
			: type === "approval-requested"
				? "waiting-approval"
				: type === "handoff"
					? String(state.status)
					: type;
	const next: Record<string, unknown> = { ...state, ...payload, status };
	if (type === "checkpoint")
		next.checkpointLineage = [
			...((state.checkpointLineage as string[]) ?? []),
			String(payload.checkpointId),
		];
	if (type === "handoff") next.lastHandoff = payload;
	return next;
}

async function ensureTenant(
	client: pg.PoolClient,
	tenantId: string,
): Promise<void> {
	await client.query(
		"INSERT INTO tenants(id,name) VALUES($1,$1) ON CONFLICT DO NOTHING",
		[tenantId],
	);
}

async function findEvent(
	client: pg.PoolClient,
	tenantId: string,
	aggregateType: string,
	aggregateId: string,
	idempotencyKey: string,
): Promise<EventPage["events"][number] | undefined> {
	const row = (
		await client.query(
			`SELECT cursor,event_type,payload,occurred_at FROM operational_events
			  WHERE tenant_id=$1 AND aggregate_type=$2 AND aggregate_id=$3 AND idempotency_key=$4`,
			[tenantId, aggregateType, aggregateId, idempotencyKey],
		)
	).rows[0];
	return row ? eventRow(row) : undefined;
}

async function insertEvent(
	client: pg.PoolClient,
	tenantId: string,
	aggregateType: string,
	aggregateId: string,
	idempotencyKey: string,
	eventType: string,
	payload: Record<string, unknown>,
	actorId: string,
	version?: number,
): Promise<EventPage["events"][number]> {
	const aggregateVersion =
		version ??
		Number(
			(
				await client.query(
					`SELECT COALESCE(max(aggregate_version),0)+1 version FROM operational_events
					  WHERE tenant_id=$1 AND aggregate_type=$2 AND aggregate_id=$3`,
					[tenantId, aggregateType, aggregateId],
				)
			).rows[0].version,
		);
	const row = (
		await client.query(
			`INSERT INTO operational_events
			 (tenant_id,aggregate_type,aggregate_id,aggregate_version,idempotency_key,event_type,payload,actor_id)
			 VALUES($1,$2,$3,$4,$5,$6,$7,$8)
			 RETURNING cursor,event_type,payload,occurred_at`,
			[
				tenantId,
				aggregateType,
				aggregateId,
				aggregateVersion,
				idempotencyKey,
				eventType,
				payload,
				actorId,
			],
		)
	).rows[0];
	return eventRow(row);
}

function eventRow(row: Record<string, unknown>): EventPage["events"][number] {
	return {
		cursor: Number(row.cursor),
		type: String(row.event_type),
		payload: row.payload as Record<string, unknown>,
		timestamp:
			row.occurred_at instanceof Date
				? row.occurred_at.toISOString()
				: String(row.occurred_at),
	};
}

function nextCronOccurrence(expression: string, after: Date): Date {
	const fields = expression.trim().split(/\s+/);
	if (fields.length !== 5)
		throw new StoreError(400, "schedule cron must have five fields");
	const [minute, hour, day, month, weekday] = fields;
	const candidate = new Date(after);
	candidate.setUTCSeconds(0, 0);
	candidate.setUTCMinutes(candidate.getUTCMinutes() + 1);
	for (let attempts = 0; attempts < 366 * 24 * 60; attempts++) {
		if (
			cronFieldMatches(minute as string, candidate.getUTCMinutes(), 0, 59) &&
			cronFieldMatches(hour as string, candidate.getUTCHours(), 0, 23) &&
			cronFieldMatches(day as string, candidate.getUTCDate(), 1, 31) &&
			cronFieldMatches(month as string, candidate.getUTCMonth() + 1, 1, 12) &&
			cronFieldMatches(weekday as string, candidate.getUTCDay(), 0, 6)
		)
			return candidate;
		candidate.setUTCMinutes(candidate.getUTCMinutes() + 1);
	}
	throw new StoreError(400, "schedule cron has no occurrence within one year");
}

function cronFieldMatches(
	field: string,
	value: number,
	minimum: number,
	maximum: number,
): boolean {
	return field.split(",").some((part) => {
		const [range, stepText] = part.split("/");
		const step = stepText ? Number(stepText) : 1;
		if (!Number.isInteger(step) || step <= 0) return false;
		const [start, end] =
			range === "*"
				? [minimum, maximum]
				: range?.includes("-")
					? range.split("-").map(Number)
					: [Number(range), Number(range)];
		return (
			Number.isInteger(start) &&
			Number.isInteger(end) &&
			(start as number) >= minimum &&
			(end as number) <= maximum &&
			value >= (start as number) &&
			value <= (end as number) &&
			(value - (start as number)) % step === 0
		);
	});
}
