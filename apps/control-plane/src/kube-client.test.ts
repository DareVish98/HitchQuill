import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
	createKubeApi,
	httpKubeRequest,
	KubeError,
	type KubeRequest,
	remoteClusterConnection,
	taskClusterConnection,
} from "./kube-client.js";

function scripted(responses: Array<{ status: number; body?: unknown }>) {
	const calls: Array<{
		method: string;
		path: string;
		body?: unknown;
		contentType?: string;
	}> = [];
	const request: KubeRequest = async (method, path, body, contentType) => {
		calls.push({ method, path, body, contentType });
		const next = responses.shift() ?? { status: 500 };
		return { status: next.status, body: JSON.stringify(next.body ?? {}) };
	};
	return { request, calls };
}

describe("createKubeApi", () => {
	it("creates a Secret and treats an existing one as success", async () => {
		const { request, calls } = scripted([{ status: 201 }, { status: 409 }]);
		const api = createKubeApi(request);
		await api.createSecret("ns", { kind: "Secret" });
		await api.createSecret("ns", { kind: "Secret" });
		expect(calls[0]).toMatchObject({
			method: "POST",
			path: "/api/v1/namespaces/ns/secrets",
		});
	});

	it("returns the Job uid, and reads the existing Job on a 409", async () => {
		const { request, calls } = scripted([
			{ status: 201, body: { metadata: { uid: "u1" } } },
			{ status: 409 },
			{
				status: 200,
				body: { metadata: { uid: "u2", labels: { "hitchquill.run-id": "r" } } },
			},
		]);
		const api = createKubeApi(request);
		const body = {
			metadata: { name: "job-a", labels: { "hitchquill.run-id": "r" } },
		};
		expect(await api.createJob("ns", body)).toEqual({ uid: "u1" });
		expect(await api.createJob("ns", body)).toEqual({ uid: "u2" });
		expect(calls[2]).toMatchObject({
			method: "GET",
			path: "/apis/batch/v1/namespaces/ns/jobs/job-a",
		});
	});

	it("refuses to adopt an existing Job that belongs to a different run", async () => {
		const { request } = scripted([
			{ status: 409 },
			{
				status: 200,
				body: {
					metadata: { uid: "other", labels: { "hitchquill.run-id": "run-B" } },
				},
			},
		]);
		await expect(
			createKubeApi(request).createJob("ns", {
				metadata: { name: "job-a", labels: { "hitchquill.run-id": "run-A" } },
			}),
		).rejects.toThrow("different run");
	});

	it("surfaces the cluster's message on failure", async () => {
		const { request } = scripted([
			{ status: 403, body: { message: "secrets is forbidden" } },
		]);
		await expect(createKubeApi(request).createSecret("ns", {})).rejects.toThrow(
			KubeError,
		);
	});

	it("reads Job state, and returns undefined for a missing Job", async () => {
		const { request } = scripted([
			{
				status: 200,
				body: { metadata: { uid: "u" }, status: { active: 1 } },
			},
			{ status: 404 },
		]);
		const api = createKubeApi(request);
		expect(await api.getJob("ns", "j")).toEqual({
			uid: "u",
			labels: {},
			active: 1,
			succeeded: 0,
			failed: 0,
		});
		expect(await api.getJob("ns", "j")).toBeUndefined();
	});

	it("patches with merge-patch and deletes in the background", async () => {
		const { request, calls } = scripted([
			{ status: 200 },
			{ status: 200 },
			{ status: 404 },
		]);
		const api = createKubeApi(request);
		await api.patchSecret("ns", "s", { metadata: {} });
		await api.deleteJob("ns", "j");
		await api.deleteSecret("ns", "s");
		expect(calls[0]?.contentType).toBe("application/merge-patch+json");
		expect(calls[1]?.body).toEqual({ propagationPolicy: "Background" });
	});

	it("finds a Job's running pod, skipping ones that are going away", async () => {
		const { request, calls } = scripted([
			{
				status: 200,
				body: {
					items: [
						{ metadata: { name: "old" }, status: { phase: "Succeeded" } },
						{
							metadata: { name: "leaving", deletionTimestamp: "2026-01-01" },
							status: { phase: "Running" },
						},
						{ metadata: { name: "live" }, status: { phase: "Running" } },
					],
				},
			},
			{ status: 200, body: { items: [] } },
		]);
		const api = createKubeApi(request);
		expect(await api.findRunningPod?.("ns", "hitchquill-a")).toBe("live");
		expect(calls[0]?.path).toBe(
			"/api/v1/namespaces/ns/pods?labelSelector=job-name%3Dhitchquill-a",
		);
		expect(await api.findRunningPod?.("ns", "hitchquill-a")).toBeUndefined();
	});

	it("encodes path segments", async () => {
		const { request, calls } = scripted([{ status: 404 }]);
		await createKubeApi(request).getJob("a/b", "c d");
		expect(calls[0]?.path).toBe("/apis/batch/v1/namespaces/a%2Fb/jobs/c%20d");
	});
});

describe("httpKubeRequest", () => {
	let server: http.Server | undefined;
	afterEach(() => server?.close());

	it("sends the bearer token, reading it for every request", async () => {
		const seen: Array<{ auth?: string; body: string; method?: string }> = [];
		server = http.createServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => {
				body += chunk;
			});
			req.on("end", () => {
				seen.push({
					auth: req.headers.authorization,
					body,
					method: req.method,
				});
				res.writeHead(200, { "content-type": "application/json" });
				res.end('{"ok":true}');
			});
		});
		await new Promise<void>((resolve) =>
			server?.listen(0, "127.0.0.1", resolve),
		);
		const port = (server.address() as AddressInfo).port;
		let token = "one";
		const request = httpKubeRequest({
			baseUrl: `http://127.0.0.1:${port}`,
			token: () => token,
		});
		expect(await request("POST", "/x", { a: 1 })).toEqual({
			status: 200,
			body: '{"ok":true}',
		});
		token = "two";
		await request("GET", "/y");
		expect(seen[0]).toMatchObject({ auth: "Bearer one", body: '{"a":1}' });
		expect(seen[1]).toMatchObject({ auth: "Bearer two", method: "GET" });
	});
});

describe("which cluster task pods go to", () => {
	const remote = {
		HITCHQUILL_REMOTE_TASKS_CLUSTER_SERVER: "https://k8s.example.test/",
		HITCHQUILL_REMOTE_TASKS_CLUSTER_TOKEN: "sa-token",
	};

	it("uses the configured task cluster, its token and CA", () => {
		const pem = "-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----";
		const plain = remoteClusterConnection({
			...remote,
			HITCHQUILL_REMOTE_TASKS_CLUSTER_CA: pem,
		});
		expect(plain?.baseUrl).toBe("https://k8s.example.test");
		expect(plain?.token()).toBe("sa-token");
		expect(plain?.ca).toBe(pem);
		const encoded = remoteClusterConnection({
			...remote,
			HITCHQUILL_REMOTE_TASKS_CLUSTER_CA: Buffer.from(pem).toString("base64"),
		});
		expect(encoded?.ca).toBe(pem);
		expect(remoteClusterConnection({})).toBeUndefined();
	});

	it("refuses plain http, and a server without a token", () => {
		expect(() =>
			remoteClusterConnection({
				...remote,
				HITCHQUILL_REMOTE_TASKS_CLUSTER_SERVER: "http://k8s",
			}),
		).toThrow(/must be https/);
		expect(() =>
			remoteClusterConnection({
				HITCHQUILL_REMOTE_TASKS_CLUSTER_SERVER: "https://k8s",
			}),
		).toThrow(/HITCHQUILL_REMOTE_TASKS_CLUSTER_TOKEN is not set/);
	});

	it("never falls back to its own cluster when told it runs tasks only elsewhere", () => {
		expect(taskClusterConnection(remote).remote).toBe(true);
		expect(() =>
			taskClusterConnection({
				HITCHQUILL_REMOTE_TASKS_REMOTE_CLUSTER_ONLY: "true",
				// Even inside a cluster, with its service account mounted.
				KUBERNETES_SERVICE_HOST: "10.0.0.1",
			}),
		).toThrow(/only in another cluster/);
	});
});
