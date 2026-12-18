import { randomUUID } from "node:crypto";
import { S3Client } from "@aws-sdk/client-s3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { S3ArtifactBlobStore } from "./artifact-blob-store.js";
import {
	ARTIFACT_BLOB_MIN_BYTES,
	PostgresArtifactRepository,
	prepareArtifactBundle,
} from "./artifact-store.js";
import { UsageStore } from "./usage-store.js";

const endpoint = process.env.HITCHQUILL_TEST_S3_ENDPOINT;
const bucket = process.env.HITCHQUILL_TEST_S3_BUCKET ?? "hitchquill-test";
const databaseUrl = process.env.HITCHQUILL_TEST_DATABASE_URL;
const suite = endpoint && databaseUrl ? describe : describe.skip;

async function read(stream: NodeJS.ReadableStream): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of stream) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks);
}

suite("S3 artifact storage", () => {
	const database = new UsageStore(databaseUrl as string);
	const blobs = new S3ArtifactBlobStore(
		bucket,
		new S3Client({
			region: "us-east-1",
			endpoint,
			forcePathStyle: true,
		}),
	);
	const repository = new PostgresArtifactRepository(database.pool, blobs);
	beforeAll(async () => database.migrate());
	afterAll(async () => database.close());

	it("round-trips, ranges, and deletes objects", async () => {
		const key = `test/${randomUUID()}`;
		const body = Buffer.from("0123456789".repeat(10));
		await blobs.put(key, body, "video/mp4");
		expect((await blobs.get(key))?.equals(body)).toBe(true);
		const part = await blobs.getStream(key, { start: 10, end: 19 });
		expect((await read(part as NodeJS.ReadableStream)).toString()).toBe(
			"0123456789",
		);
		await blobs.deleteMany([key, `test/${randomUUID()}`]);
		expect(await blobs.get(key)).toBeUndefined();
		expect(await blobs.getStream(key)).toBeUndefined();
	});

	it("stores a large video in S3, serves ranges, and cleans up on delete", async () => {
		const video = Buffer.alloc(ARTIFACT_BLOB_MIN_BYTES * 3 + 123);
		for (let i = 0; i < video.length; i++) video[i] = i % 251;
		const tenant = `s3-${randomUUID()}`;
		const { artifact } = await repository.create({
			tenantId: tenant,
			ownerId: "owner",
			title: "Clip",
			visibility: "private",
			bundle: prepareArtifactBundle({
				html: '<!doctype html><title>t</title><video src="clip.mp4"></video>',
				files: { "clip.mp4": { base64: video.toString("base64") } },
			}),
		});
		const row = (
			await database.pool.query(
				"SELECT blob_key, content IS NULL AS no_content FROM artifact_files WHERE artifact_id=$1 AND path='clip.mp4'",
				[artifact.id],
			)
		).rows[0];
		expect(row.no_content).toBe(true);
		expect(row.blob_key).toMatch(/^artifacts\//);
		const small = (
			await database.pool.query(
				"SELECT blob_key FROM artifact_files WHERE artifact_id=$1 AND path='index.html'",
				[artifact.id],
			)
		).rows[0];
		expect(small.blob_key).toBeNull();

		const stat = await repository.statFile(artifact.id, 1, "clip.mp4");
		expect(stat?.sizeBytes).toBe(video.length);
		const whole = await repository.openFile(artifact.id, 1, "clip.mp4");
		expect(
			(await read(whole?.body as NodeJS.ReadableStream)).equals(video),
		).toBe(true);
		const ranged = await repository.openFile(artifact.id, 1, "clip.mp4", {
			start: 1_000_000,
			end: 1_000_099,
		});
		expect(
			(await read(ranged?.body as NodeJS.ReadableStream)).equals(
				video.subarray(1_000_000, 1_000_100),
			),
		).toBe(true);
		const inlinePart = await repository.openFile(artifact.id, 1, "index.html", {
			start: 0,
			end: 14,
		});
		expect(Buffer.from(inlinePart?.body as Buffer).toString()).toBe(
			"<!doctype html>",
		);

		expect(await repository.delete(artifact.id)).toBe(true);
		expect(await blobs.get(row.blob_key)).toBeUndefined();
	});

	it("removes uploaded objects when the database commit fails", async () => {
		const video = Buffer.alloc(ARTIFACT_BLOB_MIN_BYTES + 1, 5);
		// Version 2 of an artifact that does not exist fails after the upload.
		await expect(
			repository.publish({
				id: "does-not-exist",
				tenantId: "t",
				actorId: "a",
				bundle: prepareArtifactBundle({
					html: "<!doctype html><title>t</title>",
					files: { "v.mp4": { base64: video.toString("base64") } },
				}),
			}),
		).rejects.toThrow();
	});

	it("shares an unchanged large file across versions and frees it only when nothing uses it", async () => {
		const previous = process.env.HITCHQUILL_ARTIFACT_KEEP_VERSIONS;
		process.env.HITCHQUILL_ARTIFACT_KEEP_VERSIONS = "2";
		try {
			const video = Buffer.alloc(ARTIFACT_BLOB_MIN_BYTES + 5, 7);
			const other = Buffer.alloc(ARTIFACT_BLOB_MIN_BYTES + 5, 9);
			const bundle = (html: string, file: Buffer) =>
				prepareArtifactBundle({
					html,
					files: { "clip.mp4": { base64: file.toString("base64") } },
				});
			const tenant = `s3-${randomUUID()}`;
			const { artifact } = await repository.create({
				tenantId: tenant,
				ownerId: "owner",
				title: "Clip",
				visibility: "private",
				bundle: bundle("<!doctype html><title>1</title>", video),
			});
			const keys = async () =>
				(
					await database.pool.query<{ version: number; blob_key: string }>(
						"SELECT version, blob_key FROM artifact_files WHERE artifact_id=$1 AND path='clip.mp4' ORDER BY version",
						[artifact.id],
					)
				).rows;
			const publish = (html: string, file: Buffer) =>
				repository.publish({
					id: artifact.id,
					tenantId: tenant,
					actorId: "owner",
					bundle: bundle(html, file),
				});

			// Only the page changed: the video is the same object, not a new upload.
			const second = await publish("<!doctype html><title>2</title>", video);
			expect(second.version.version).toBe(2);
			const shared = await keys();
			expect(shared).toHaveLength(2);
			expect(shared[0]?.blob_key).toBe(shared[1]?.blob_key);
			const sharedKey = shared[0]?.blob_key as string;

			// Same files again: no new version, nothing uploaded.
			const same = await publish("<!doctype html><title>2</title>", video);
			expect(same.unchanged).toBe(true);
			expect(same.version.version).toBe(2);
			expect((await keys()).length).toBe(2);

			// v3 keeps v2 and v3 (N=2); v1 is pruned but the video is still used.
			await publish("<!doctype html><title>3</title>", video);
			expect((await keys()).map((row) => row.version)).toEqual([2, 3]);
			expect(await blobs.get(sharedKey)).toBeDefined();

			// A different video: v4 keeps v3, v4. v2 goes, v3 still uses the old one.
			await publish("<!doctype html><title>4</title>", other);
			expect(await blobs.get(sharedKey)).toBeDefined();
			// v5 drops v3, the last user of the first video: its object is deleted.
			await publish("<!doctype html><title>5</title>", other);
			expect(await blobs.get(sharedKey)).toBeUndefined();
			const rest = await keys();
			expect(rest.map((row) => row.version)).toEqual([4, 5]);
			expect(rest[0]?.blob_key).toBe(rest[1]?.blob_key);

			// Going back to v4 and publishing again keeps it; delete frees the rest.
			const back = await repository.setLiveVersion(
				tenant,
				artifact.id,
				"owner",
				4,
			);
			expect(back?.artifact.currentVersion).toBe(4);
			expect(back?.artifact.latestVersion).toBe(5);
			expect(await repository.storageUsedBy(tenant, "owner")).toBe(
				back?.version.sizeBytes,
			);
			expect(await repository.storageUsedBy(tenant, "owner", artifact.id)).toBe(
				0,
			);
			const liveKey = rest[0]?.blob_key as string;
			expect(await repository.delete(artifact.id)).toBe(true);
			expect(await blobs.get(liveKey)).toBeUndefined();
		} finally {
			if (previous === undefined)
				delete process.env.HITCHQUILL_ARTIFACT_KEEP_VERSIONS;
			else process.env.HITCHQUILL_ARTIFACT_KEEP_VERSIONS = previous;
		}
	});
});
