import { createHash } from "node:crypto";

export type AuditRecord = {
	id: string;
	timestamp: string | Date;
	tenantId: string;
	actor: string;
	actorRole?: string;
	action: string;
	resource: string;
	resourceType?: string;
	outcome?: string;
	correlationId?: string;
	metadata?: Record<string, unknown>;
	previousHash?: string | null;
	eventHash?: string;
};

export function canonicalAuditPayload(
	record: Omit<AuditRecord, "eventHash">,
): string {
	return JSON.stringify(
		sortObject({
			...record,
			timestamp:
				record.timestamp instanceof Date
					? record.timestamp.toISOString()
					: record.timestamp,
		}),
	);
}

export function hashAuditRecord(
	record: Omit<AuditRecord, "eventHash">,
): string {
	return createHash("sha256")
		.update(canonicalAuditPayload(record))
		.digest("hex");
}

export function verifyAuditChain(records: AuditRecord[]): {
	valid: boolean;
	invalidId?: string;
	unverifiedLegacyRecords?: number;
} {
	// The repository may return a bounded newest-first page. The oldest item is
	// therefore allowed to point at an earlier, non-exported anchor.
	const ordered = [...records].reverse();
	let previousHash: string | null =
		ordered.find((record) => record.eventHash)?.previousHash ?? null;
	let unverifiedLegacyRecords = 0;
	let sawHashedRecord = false;
	for (const record of ordered) {
		const { eventHash, ...payload } = record;
		if (!eventHash) {
			if (sawHashedRecord || record.previousHash)
				return { valid: false, invalidId: record.id };
			unverifiedLegacyRecords += 1;
			continue;
		}
		sawHashedRecord = true;
		if (
			record.previousHash !== previousHash ||
			eventHash !== hashAuditRecord(payload)
		)
			return { valid: false, invalidId: record.id };
		previousHash = eventHash;
	}
	return {
		valid: true,
		...(unverifiedLegacyRecords > 0 ? { unverifiedLegacyRecords } : {}),
	};
}

export function exportAudit(
	records: AuditRecord[],
	format: "ndjson" | "webhook" | "cef",
): { contentType: string; body: string } {
	const integrity = verifyAuditChain(records);
	if (!integrity.valid)
		throw new Error(`audit chain integrity failure at ${integrity.invalidId}`);
	if (format === "webhook")
		return {
			contentType: "application/json",
			body: JSON.stringify({ schemaVersion: 1, integrity, records }),
		};
	if (format === "cef")
		return {
			contentType: "text/plain; charset=utf-8",
			body: records
				.map(
					(record) =>
						`CEF:0|HitchQuill|Control Plane|1|${escapeCef(record.action)}|${escapeCef(record.action)}|5|rt=${new Date(record.timestamp).toISOString()} suser=${escapeCef(record.actor)} cs1=${escapeCef(record.tenantId)} cs1Label=tenant cs2=${escapeCef(record.resource)} cs2Label=resource outcome=${escapeCef(record.outcome ?? "unknown")} eventHash=${record.eventHash ?? "legacy-unverified"}`,
				)
				.join("\n"),
		};
	return {
		contentType: "application/x-ndjson",
		body: records.map((record) => JSON.stringify(record)).join("\n"),
	};
}

function sortObject(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortObject);
	if (!value || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value as Record<string, unknown>)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, child]) => [key, sortObject(child)]),
	);
}

function escapeCef(value: string): string {
	return value
		.replaceAll("\\", "\\\\")
		.replaceAll("|", "\\|")
		.replaceAll("=", "\\=")
		.replaceAll("\n", "\\n");
}
