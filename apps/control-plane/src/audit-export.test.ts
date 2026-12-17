import { describe, expect, it } from "vitest";
import {
	type AuditRecord,
	exportAudit,
	hashAuditRecord,
	verifyAuditChain,
} from "./audit-export.js";

function chain(): AuditRecord[] {
	const first = {
		id: "event-1",
		timestamp: "2026-09-23T10:00:00.000Z",
		tenantId: "tenant-a",
		actor: "alice",
		actorRole: "admin",
		action: "policy.update",
		resourceType: "policy",
		resource: "team-a",
		outcome: "allowed",
		metadata: { version: 2 },
		previousHash: null,
	};
	const firstRecord = { ...first, eventHash: hashAuditRecord(first) };
	const second = {
		...first,
		id: "event-2",
		timestamp: "2026-09-23T10:01:00.000Z",
		action: "secret.access",
		resource: "provider-key",
		previousHash: firstRecord.eventHash,
	};
	return [{ ...second, eventHash: hashAuditRecord(second) }, firstRecord];
}

describe("audit integrity and export adapters", () => {
	it("verifies attributable hash chains and emits SIEM, webhook and object-store formats", () => {
		const records = chain();
		expect(verifyAuditChain(records)).toEqual({ valid: true });
		expect(exportAudit(records, "cef").body).toContain("CEF:0|HitchQuill");
		expect(JSON.parse(exportAudit(records, "webhook").body)).toMatchObject({
			schemaVersion: 1,
			integrity: { valid: true },
		});
		expect(exportAudit(records, "ndjson").body.split("\n")).toHaveLength(2);
	});

	it("fails closed when an audit record is changed or reordered", () => {
		const records = chain();
		records[0] = { ...records[0], actor: "mallory" };
		expect(verifyAuditChain(records)).toMatchObject({
			valid: false,
			invalidId: "event-2",
		});
		expect(() => exportAudit(records, "ndjson")).toThrow(
			/audit chain integrity failure/,
		);
	});

	it("requires the repository's newest-first ordering for multi-record chains", () => {
		const newestFirst = chain();
		expect(verifyAuditChain(newestFirst)).toEqual({ valid: true });
		expect(verifyAuditChain([...newestFirst].reverse())).toMatchObject({
			valid: false,
			invalidId: "event-1",
		});
	});

	it("verifies a bounded page against its prior-chain anchor", () => {
		const newestOnly = [chain()[0]];
		expect(verifyAuditChain(newestOnly)).toEqual({ valid: true });
	});

	it("marks pre-chain legacy rows as unverified without breaking new exports", () => {
		const records = chain();
		const legacy = {
			...records[1],
			id: "legacy-event",
			timestamp: "2026-09-22T10:00:00.000Z",
			previousHash: null,
			eventHash: undefined,
		};
		expect(verifyAuditChain([...records, legacy])).toEqual({
			valid: true,
			unverifiedLegacyRecords: 1,
		});
		expect(
			JSON.parse(exportAudit([...records, legacy], "webhook").body),
		).toMatchObject({
			integrity: { valid: true, unverifiedLegacyRecords: 1 },
		});
	});
});
