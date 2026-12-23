import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";

/** The few Kubernetes calls remote tasks need. A small interface so the
 * launcher can be tested without a cluster, and so the control plane takes no
 * dependency on a full Kubernetes client library. */
export interface KubeApi {
	createSecret(namespace: string, body: Record<string, unknown>): Promise<void>;
	createJob(
		namespace: string,
		body: Record<string, unknown>,
	): Promise<{ uid: string }>;
	getJob(namespace: string, name: string): Promise<KubeJobState | undefined>;
	patchSecret(
		namespace: string,
		name: string,
		patch: Record<string, unknown>,
	): Promise<void>;
	deleteJob(namespace: string, name: string): Promise<void>;
	deleteSecret(namespace: string, name: string): Promise<void>;
	/** The running pod of a Job, for opening a terminal on it. */
	findRunningPod?(
		namespace: string,
		jobName: string,
	): Promise<string | undefined>;
	/** Why a Job's pod stopped, from Kubernetes' own record of it (no log
	 * access needed: the container's last lines are kept as its termination
	 * message when it fails). */
	podFailure?(
		namespace: string,
		jobName: string,
	): Promise<PodFailure | undefined>;
	/** A cloud workspace's volume (docs/design/cloud-workspace.md). Creating
	 * one that exists is not an error. */
	createPersistentVolumeClaim?(
		namespace: string,
		body: Record<string, unknown>,
	): Promise<void>;
	getPersistentVolumeClaim?(
		namespace: string,
		name: string,
	): Promise<{ phase?: string } | undefined>;
	deletePersistentVolumeClaim?(namespace: string, name: string): Promise<void>;
}

export type PodFailure = {
	reason?: string;
	exitCode?: number;
	message?: string;
};

export type KubeJobState = {
	uid: string;
	labels: Record<string, string>;
	active: number;
	succeeded: number;
	failed: number;
};

export class KubeError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
		this.name = "KubeError";
	}
}

export type KubeResponse = { status: number; body: string };
export type KubeRequest = (
	method: string,
	path: string,
	body?: unknown,
	contentType?: string,
) => Promise<KubeResponse>;

export type KubeConnection = {
	/** e.g. https://kubernetes.default.svc */
	baseUrl: string;
	/** Read for every request: projected service account tokens rotate. */
	token: () => string;
	ca?: string;
};

export function httpKubeRequest(connection: KubeConnection): KubeRequest {
	const url = new URL(connection.baseUrl);
	const transport = url.protocol === "https:" ? https : http;
	return (method, path, body, contentType) =>
		new Promise((resolve, reject) => {
			const payload = body === undefined ? undefined : JSON.stringify(body);
			const request = transport.request(
				{
					hostname: url.hostname,
					port: url.port || (url.protocol === "https:" ? 443 : 80),
					path,
					method,
					...(connection.ca ? { ca: connection.ca } : {}),
					timeout: 30_000,
					headers: {
						authorization: `Bearer ${connection.token()}`,
						accept: "application/json",
						...(payload === undefined
							? {}
							: {
									"content-type": contentType ?? "application/json",
									"content-length": Buffer.byteLength(payload),
								}),
					},
				},
				(response) => {
					const chunks: Buffer[] = [];
					response.on("data", (chunk: Buffer) => chunks.push(chunk));
					response.on("end", () =>
						resolve({
							status: response.statusCode ?? 0,
							body: Buffer.concat(chunks).toString("utf8"),
						}),
					);
				},
			);
			request.on("timeout", () => request.destroy(new Error("timeout")));
			request.on("error", reject);
			if (payload !== undefined) request.write(payload);
			request.end();
		});
}

/** The cluster task pods run in, when it is not this one: production's
 * control plane runs on one cluster and launches its tasks on
 * another. Undefined when no other cluster is set.
 *
 * HITCHQUILL_REMOTE_TASKS_CLUSTER_SERVER  the API server, https only
 * HITCHQUILL_REMOTE_TASKS_CLUSTER_TOKEN   a service account token there (a
 *                                     Secret's value, read on every call)
 * HITCHQUILL_REMOTE_TASKS_CLUSTER_CA      its CA, PEM or base64 PEM (optional
 *                                     for a publicly trusted endpoint) */
export function remoteClusterConnection(
	env: NodeJS.ProcessEnv = process.env,
): KubeConnection | undefined {
	const server = env.HITCHQUILL_REMOTE_TASKS_CLUSTER_SERVER?.trim();
	if (!server) return undefined;
	if (new URL(server).protocol !== "https:")
		throw new Error("HITCHQUILL_REMOTE_TASKS_CLUSTER_SERVER must be https");
	const token = () => {
		const value = env.HITCHQUILL_REMOTE_TASKS_CLUSTER_TOKEN?.trim();
		if (!value)
			throw new Error(
				"HITCHQUILL_REMOTE_TASKS_CLUSTER_TOKEN is not set, so the task cluster cannot be reached",
			);
		return value;
	};
	token();
	const raw = env.HITCHQUILL_REMOTE_TASKS_CLUSTER_CA?.trim();
	const ca = raw
		? raw.includes("-----BEGIN")
			? raw
			: Buffer.from(raw, "base64").toString("utf8")
		: undefined;
	return { baseUrl: server.replace(/\/+$/, ""), token, ...(ca ? { ca } : {}) };
}

/** Where task pods are created: the configured task cluster, else this
 * cluster. A deployment that must never run tasks in its own cluster sets
 * HITCHQUILL_REMOTE_TASKS_REMOTE_CLUSTER_ONLY=true, and then has no fallback. */
export function taskClusterConnection(env: NodeJS.ProcessEnv = process.env): {
	connection: KubeConnection;
	remote: boolean;
} {
	const remote = remoteClusterConnection(env);
	if (remote) return { connection: remote, remote: true };
	if (env.HITCHQUILL_REMOTE_TASKS_REMOTE_CLUSTER_ONLY === "true")
		throw new Error(
			"this deployment runs remote tasks only in another cluster, and HITCHQUILL_REMOTE_TASKS_CLUSTER_SERVER is not set",
		);
	return { connection: inClusterConnection(env), remote: false };
}

export function inClusterConnection(
	env: NodeJS.ProcessEnv = process.env,
	directory = "/var/run/secrets/kubernetes.io/serviceaccount",
): KubeConnection {
	const host = env.KUBERNETES_SERVICE_HOST;
	const port = env.KUBERNETES_SERVICE_PORT ?? "443";
	if (!host) throw new Error("not running inside a Kubernetes cluster");
	return {
		baseUrl: `https://${host.includes(":") ? `[${host}]` : host}:${port}`,
		token: () => readFileSync(`${directory}/token`, "utf8").trim(),
		ca: readFileSync(`${directory}/ca.crt`, "utf8"),
	};
}

const MERGE_PATCH = "application/merge-patch+json";

export function createKubeApi(request: KubeRequest): KubeApi {
	const fail = (what: string, response: KubeResponse): never => {
		let detail = response.body.slice(0, 300);
		try {
			const parsed = JSON.parse(response.body) as { message?: string };
			if (parsed.message) detail = parsed.message;
		} catch {}
		throw new KubeError(
			response.status,
			`Kubernetes ${what} failed (${response.status}): ${detail}`,
		);
	};
	const jobPath = (namespace: string, name?: string) =>
		`/apis/batch/v1/namespaces/${encodeURIComponent(namespace)}/jobs${name ? `/${encodeURIComponent(name)}` : ""}`;
	const secretPath = (namespace: string, name?: string) =>
		`/api/v1/namespaces/${encodeURIComponent(namespace)}/secrets${name ? `/${encodeURIComponent(name)}` : ""}`;
	const parseJob = (body: string): KubeJobState => {
		const job = JSON.parse(body) as {
			metadata?: { uid?: string; labels?: Record<string, string> };
			status?: { active?: number; succeeded?: number; failed?: number };
		};
		if (!job.metadata?.uid)
			throw new Error("Kubernetes returned a Job without a uid");
		return {
			uid: job.metadata.uid,
			labels: job.metadata.labels ?? {},
			active: job.status?.active ?? 0,
			succeeded: job.status?.succeeded ?? 0,
			failed: job.status?.failed ?? 0,
		};
	};
	const pvcPath = (namespace: string, name?: string) =>
		`/api/v1/namespaces/${encodeURIComponent(namespace)}/persistentvolumeclaims${name ? `/${encodeURIComponent(name)}` : ""}`;
	return {
		async createPersistentVolumeClaim(namespace, body) {
			const response = await request("POST", pvcPath(namespace), body);
			if (response.status === 409) return;
			if (response.status >= 300)
				fail("create PersistentVolumeClaim", response);
		},
		async getPersistentVolumeClaim(namespace, name) {
			const response = await request("GET", pvcPath(namespace, name));
			if (response.status === 404) return undefined;
			if (response.status >= 300) fail("read PersistentVolumeClaim", response);
			const claim = JSON.parse(response.body) as {
				status?: { phase?: string };
			};
			return claim.status?.phase ? { phase: claim.status.phase } : {};
		},
		async deletePersistentVolumeClaim(namespace, name) {
			const response = await request("DELETE", pvcPath(namespace, name));
			if (response.status !== 404 && response.status >= 300)
				fail("delete PersistentVolumeClaim", response);
		},
		async createSecret(namespace, body) {
			const response = await request("POST", secretPath(namespace), body);
			// A relaunch finds the Secret from the first attempt; reuse it.
			if (response.status === 409) return;
			if (response.status >= 300) fail("create Secret", response);
		},
		async createJob(namespace, body) {
			const response = await request("POST", jobPath(namespace), body);
			if (response.status === 409) {
				const metadata = body.metadata as {
					name: string;
					labels?: Record<string, string>;
				};
				const existing = await request(
					"GET",
					jobPath(namespace, metadata.name),
				);
				if (existing.status >= 300) fail("read existing Job", existing);
				const found = parseJob(existing.body);
				// A name collision with another run's Job must not be mistaken for
				// this run's own earlier attempt.
				if (
					found.labels["hitchquill.run-id"] !==
					metadata.labels?.["hitchquill.run-id"]
				)
					throw new KubeError(
						409,
						`Job ${metadata.name} already exists for a different run`,
					);
				return { uid: found.uid };
			}
			if (response.status >= 300) fail("create Job", response);
			return { uid: parseJob(response.body).uid };
		},
		async getJob(namespace, name) {
			const response = await request("GET", jobPath(namespace, name));
			if (response.status === 404) return undefined;
			if (response.status >= 300) fail("read Job", response);
			return parseJob(response.body);
		},
		async patchSecret(namespace, name, patch) {
			const response = await request(
				"PATCH",
				secretPath(namespace, name),
				patch,
				MERGE_PATCH,
			);
			if (response.status >= 300) fail("patch Secret", response);
		},
		async deleteJob(namespace, name) {
			// Background deletion also removes the Job's pods.
			const response = await request("DELETE", jobPath(namespace, name), {
				propagationPolicy: "Background",
			});
			if (response.status !== 404 && response.status >= 300)
				fail("delete Job", response);
		},
		async findRunningPod(namespace, jobName) {
			const response = await request(
				"GET",
				`/api/v1/namespaces/${encodeURIComponent(namespace)}/pods?labelSelector=${encodeURIComponent(`job-name=${jobName}`)}`,
			);
			if (response.status >= 300) fail("list pods", response);
			const list = JSON.parse(response.body) as {
				items?: Array<{
					metadata?: { name?: string; deletionTimestamp?: string };
					status?: { phase?: string };
				}>;
			};
			return list.items?.find(
				(pod) =>
					pod.status?.phase === "Running" && !pod.metadata?.deletionTimestamp,
			)?.metadata?.name;
		},
		async podFailure(namespace, jobName) {
			const response = await request(
				"GET",
				`/api/v1/namespaces/${encodeURIComponent(namespace)}/pods?labelSelector=${encodeURIComponent(`job-name=${jobName}`)}`,
			);
			if (response.status >= 300) fail("list pods", response);
			const list = JSON.parse(response.body) as {
				items?: Array<{
					status?: {
						reason?: string;
						message?: string;
						containerStatuses?: Array<{
							state?: {
								terminated?: {
									reason?: string;
									exitCode?: number;
									message?: string;
								};
								waiting?: { reason?: string; message?: string };
							};
						}>;
					};
				}>;
			};
			for (const pod of list.items ?? []) {
				const state = pod.status?.containerStatuses?.[0]?.state;
				if (state?.terminated) return state.terminated;
				if (state?.waiting?.reason && /Err|BackOff/.test(state.waiting.reason))
					return {
						reason: state.waiting.reason,
						message: state.waiting.message,
					};
				if (pod.status?.reason)
					return { reason: pod.status.reason, message: pod.status.message };
			}
			return undefined;
		},
		async deleteSecret(namespace, name) {
			const response = await request("DELETE", secretPath(namespace, name));
			if (response.status !== 404 && response.status >= 300)
				fail("delete Secret", response);
		},
	};
}
