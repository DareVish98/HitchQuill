import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InMemoryArtifactBlobStore } from "./artifact-blob-store.js";
import {
	ARTIFACT_BLOB_MIN_BYTES,
	PostgresArtifactRepository,
	prepareArtifactBundle,
} from "./artifact-store.js";
import { UsageStore } from "./usage-store.js";

const databaseUrl = process.env.HITCHQUILL_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite("PostgreSQL artifact store", () => {
	const database = new UsageStore(databaseUrl as string);
	const repository = new PostgresArtifactRepository(database.pool);
	const tenant = `artifacts-${randomUUID()}`;
	const owner = `owner-${randomUUID()}`;

	beforeAll(async () => database.migrate());
	afterAll(async () => database.close());

	const bundle = (body: string) =>
		prepareArtifactBundle({
			html: `<!doctype html><title>t</title><link rel="stylesheet" href="app.css">${body}`,
			files: {
				"app.css": {
					contentType: "text/css",
					base64: Buffer.from("body{margin:0}").toString("base64"),
				},
			},
		});

	it("stores versions and serves each version's own files", async () => {
		const created = await repository.create({
			tenantId: tenant,
			ownerId: owner,
			ownerName: "Owner",
			title: "Status",
			visibility: "private",
			bundle: bundle("<p>one</p>"),
		});
		expect(created.version.version).toBe(1);
		const updated = await repository.publish({
			tenantId: tenant,
			id: created.artifact.id,
			actorId: owner,
			visibility: "org",
			expectedVersion: 1,
			bundle: bundle("<p>two</p>"),
		});
		expect(updated.artifact.currentVersion).toBe(2);
		expect(updated.artifact.visibility).toBe("org");

		const first = await repository.getFile(
			created.artifact.id,
			1,
			"index.html",
		);
		const second = await repository.getFile(
			created.artifact.id,
			2,
			"index.html",
		);
		expect(first?.content.toString("utf8")).toContain("<p>one</p>");
		expect(second?.content.toString("utf8")).toContain("<p>two</p>");
		expect(
			(await repository.getFile(created.artifact.id, 2, "app.css"))
				?.contentType,
		).toMatch(/^text\/css/);
		expect(
			(await repository.getVersion(created.artifact.id, 2))?.fileCount,
		).toBe(2);
	});

	it("rejects a publish against a stale version", async () => {
		const created = await repository.create({
			tenantId: tenant,
			ownerId: owner,
			title: "Race",
			visibility: "private",
			bundle: bundle("<p>a</p>"),
		});
		const publish = () =>
			repository.publish({
				tenantId: tenant,
				id: created.artifact.id,
				actorId: owner,
				expectedVersion: 1,
				bundle: bundle("<p>b</p>"),
			});
		const results = await Promise.allSettled([publish(), publish()]);
		expect(
			results.filter((result) => result.status === "fulfilled"),
		).toHaveLength(1);
		const rejected = results.find((result) => result.status === "rejected");
		expect((rejected as PromiseRejectedResult).reason).toMatchObject({
			statusCode: 409,
		});
		expect((await repository.get(created.artifact.id))?.currentVersion).toBe(2);
	});

	it("pages an owner's artifacts without duplicates or gaps", async () => {
		const pagedOwner = `pager-${randomUUID()}`;
		const ids = new Set<string>();
		for (let index = 0; index < 7; index += 1) {
			const { artifact } = await repository.create({
				tenantId: tenant,
				ownerId: pagedOwner,
				title: `Page ${index}`,
				visibility: "private",
				bundle: bundle(`<p>${index}</p>`),
			});
			ids.add(artifact.id);
		}
		const seen: string[] = [];
		let cursor: string | undefined;
		do {
			const page = await repository.listByOwner(tenant, pagedOwner, {
				cursor,
				limit: 3,
			});
			seen.push(...page.items.map((item) => item.id));
			cursor = page.nextCursor;
		} while (cursor);
		expect(seen).toHaveLength(ids.size);
		expect(new Set(seen)).toEqual(ids);
	});

	it("soft-deletes metadata and removes stored content", async () => {
		const { artifact } = await repository.create({
			tenantId: tenant,
			ownerId: owner,
			title: "Gone",
			visibility: "private",
			bundle: bundle("<p>bye</p>"),
		});
		expect(await repository.delete(artifact.id)).toBe(true);
		expect(await repository.get(artifact.id)).toBeUndefined();
		expect(
			await repository.getFile(artifact.id, 1, "index.html"),
		).toBeUndefined();
		expect(await repository.delete(artifact.id)).toBe(false);
		const listed = await repository.listByOwner(tenant, owner, { limit: 50 });
		expect(listed.items.map((item) => item.id)).not.toContain(artifact.id);
	});

	it("lists only organization-visible artifacts in the public directory", async () => {
		const publicTenant = `public-${randomUUID()}`;
		const shared = await repository.create({
			tenantId: publicTenant,
			ownerId: "alice",
			title: "Shared",
			visibility: "org",
			bundle: bundle("<p>shared</p>"),
		});
		await repository.create({
			tenantId: publicTenant,
			ownerId: "alice",
			title: "Private",
			visibility: "private",
			bundle: bundle("<p>private</p>"),
		});
		const directory = await repository.listPublic(publicTenant, { limit: 10 });
		expect(directory.items.map((item) => item.id)).toEqual([
			shared.artifact.id,
		]);
	});

	it("keeps personal folders, files artifacts in them and refuses to delete a busy folder", async () => {
		const folderTenant = `folders-${randomUUID()}`;
		await repository.createFolder(folderTenant, "alice", "A/B");
		expect(await repository.listFolders(folderTenant, "alice")).toEqual([
			"A",
			"A/B",
		]);
		expect(await repository.listFolders(folderTenant, "bob")).toEqual([]);
		const { artifact } = await repository.create({
			tenantId: folderTenant,
			ownerId: "alice",
			title: "Filed",
			visibility: "private",
			bundle: bundle("<p>filed</p>"),
		});
		const filed = await repository.setFolder(
			folderTenant,
			artifact.id,
			"alice",
			"A/B",
		);
		expect(filed?.folder).toBe("A/B");
		expect(
			await repository.setFolder(folderTenant, artifact.id, "bob", null),
		).toBeUndefined();
		await expect(
			repository.setFolder(folderTenant, artifact.id, "alice", "Nope"),
		).rejects.toThrow(/does not exist/);
		expect(await repository.deleteFolder(folderTenant, "alice", "A")).toBe(
			"not-empty",
		);
		await repository.setFolder(folderTenant, artifact.id, "alice", null);
		expect(await repository.deleteFolder(folderTenant, "alice", "A")).toBe(
			"not-empty",
		);
		expect(await repository.deleteFolder(folderTenant, "alice", "A/B")).toBe(
			"deleted",
		);
		expect(await repository.deleteFolder(folderTenant, "alice", "A")).toBe(
			"deleted",
		);
		expect(await repository.deleteFolder(folderTenant, "alice", "A")).toBe(
			"missing",
		);
	});

	it("keeps large files in object storage and removes them on delete", async () => {
		const blobs = new InMemoryArtifactBlobStore();
		const blobRepository = new PostgresArtifactRepository(database.pool, blobs);
		const big = Buffer.alloc(ARTIFACT_BLOB_MIN_BYTES, 7);
		const { artifact } = await blobRepository.create({
			tenantId: tenant,
			ownerId: owner,
			title: "Blobs",
			visibility: "private",
			bundle: prepareArtifactBundle({
				html: "<!doctype html><title>t</title><p>x</p>",
				files: {
					"big.png": { base64: big.toString("base64") },
				},
			}),
		});
		expect(blobs.objects.size).toBe(1);
		const file = await blobRepository.getFile(artifact.id, 1, "big.png");
		expect(file?.content.equals(big)).toBe(true);
		const inline = await blobRepository.getFile(artifact.id, 1, "index.html");
		expect(inline?.content.byteLength).toBeGreaterThan(0);
		expect(await blobRepository.delete(artifact.id)).toBe(true);
		expect(blobs.objects.size).toBe(0);
	});
});
