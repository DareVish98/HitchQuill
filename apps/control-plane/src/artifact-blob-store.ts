import type { Readable } from "node:stream";
import {
	DeleteObjectsCommand,
	GetObjectCommand,
	PutObjectCommand,
	S3Client,
} from "@aws-sdk/client-s3";

/**
 * Where artifact file bodies live when they are not in Postgres. Keys are
 * opaque to the caller; a body is written before the row that points at it.
 */
export interface ArtifactBlobStore {
	put(key: string, content: Buffer, contentType: string): Promise<void>;
	get(key: string): Promise<Buffer | undefined>;
	/** Bytes `start..end` (inclusive) of an object, or all of it. */
	getStream(
		key: string,
		range?: { start: number; end: number },
	): Promise<Readable | undefined>;
	/** Best effort: a key that is already gone is not an error. */
	deleteMany(keys: string[]): Promise<void>;
}

export class InMemoryArtifactBlobStore implements ArtifactBlobStore {
	readonly objects = new Map<string, Buffer>();
	async put(key: string, content: Buffer) {
		this.objects.set(key, Buffer.from(content));
	}
	async get(key: string) {
		return this.objects.get(key);
	}
	async getStream(key: string, range?: { start: number; end: number }) {
		const object = this.objects.get(key);
		if (!object) return undefined;
		const { Readable } = await import("node:stream");
		return Readable.from([
			range ? object.subarray(range.start, range.end + 1) : object,
		]);
	}
	async deleteMany(keys: string[]) {
		for (const key of keys) this.objects.delete(key);
	}
}

export class S3ArtifactBlobStore implements ArtifactBlobStore {
	constructor(
		private readonly bucket: string,
		private readonly client: S3Client,
	) {}

	async put(key: string, content: Buffer, contentType: string) {
		await this.client.send(
			new PutObjectCommand({
				Bucket: this.bucket,
				Key: key,
				Body: content,
				ContentType: contentType,
			}),
		);
	}

	async get(key: string) {
		try {
			const response = await this.client.send(
				new GetObjectCommand({ Bucket: this.bucket, Key: key }),
			);
			const bytes = await response.Body?.transformToByteArray();
			return bytes ? Buffer.from(bytes) : undefined;
		} catch (error) {
			if ((error as { name?: string }).name === "NoSuchKey") return undefined;
			throw error;
		}
	}

	async getStream(key: string, range?: { start: number; end: number }) {
		try {
			const response = await this.client.send(
				new GetObjectCommand({
					Bucket: this.bucket,
					Key: key,
					...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}),
				}),
			);
			return response.Body as Readable | undefined;
		} catch (error) {
			if ((error as { name?: string }).name === "NoSuchKey") return undefined;
			throw error;
		}
	}

	async deleteMany(keys: string[]) {
		// DeleteObjects takes at most 1000 keys per call.
		for (let start = 0; start < keys.length; start += 1000) {
			await this.client.send(
				new DeleteObjectsCommand({
					Bucket: this.bucket,
					Delete: {
						Objects: keys.slice(start, start + 1000).map((Key) => ({ Key })),
						Quiet: true,
					},
				}),
			);
		}
	}
}

/**
 * Configured by `HITCHQUILL_ARTIFACT_BUCKET` (credentials and region come from
 * the pod's IAM role). Unset, artifact bodies stay in Postgres as before.
 */
export function artifactBlobStoreFromEnv(
	env: NodeJS.ProcessEnv = process.env,
): ArtifactBlobStore | undefined {
	const bucket = env.HITCHQUILL_ARTIFACT_BUCKET?.trim();
	if (!bucket) return undefined;
	return new S3ArtifactBlobStore(
		bucket,
		new S3Client({
			region:
				env.HITCHQUILL_ARTIFACT_BUCKET_REGION || env.AWS_REGION || "us-east-1",
			...(env.HITCHQUILL_ARTIFACT_S3_ENDPOINT
				? {
						endpoint: env.HITCHQUILL_ARTIFACT_S3_ENDPOINT,
						forcePathStyle: true,
					}
				: {}),
		}),
	);
}
