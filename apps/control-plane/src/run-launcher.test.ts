import { describe, expect, it } from "vitest";
import type { KubeApi } from "./kube-client.js";
import { jobNames, type RemoteJobConfig } from "./remote-job.js";
import { RemoteRunLauncher, StaticGitCredentials } from "./run-launcher.js";

const config: RemoteJobConfig = {
	namespace: "ns",
	image: "img",
	apiUrl: "http://cp",
	serviceAccountName: "hitchquill-worker",
	activeDeadlineSeconds: 1000,
	ttlSecondsAfterFinished: 60,
	cpuRequest: "1",
	cpuLimit: "1",
	memoryRequest: "1Gi",
	memoryLimit: "1Gi",
	ephemeralStorageLimit: "1Gi",
};

function fakeKube(options: { failJob?: boolean } = {}) {
	const calls: string[] = [];
	const bodies: Record<string, unknown> = {};
	const kube: KubeApi = {
		async createSecret(_ns, body) {
			calls.push("createSecret");
			bodies.secret = body;
		},
		async createJob(_ns, body) {
			calls.push("createJob");
			bodies.job = body;
			if (options.failJob) throw new Error("quota exceeded");
			return { uid: "uid-1" };
		},
		async getJob() {
			return { uid: "uid-1", active: 1, succeeded: 0, failed: 0 };
		},
		async patchSecret(_ns, name, patch) {
			calls.push(`patchSecret:${name}`);
			bodies.patch = patch;
		},
		async deleteJob(_ns, name) {
			calls.push(`deleteJob:${name}`);
		},
		async deleteSecret(_ns, name) {
			calls.push(`deleteSecret:${name}`);
		},
	};
	return { kube, calls, bodies };
}

const launch = {
	runId: "run-1",
	tenantId: "t",
	userId: "u",
	chatId: "c",
	repository: "https://gitlab.example/g/p.git",
	objective: "do the thing",
};

const names = jobNames(launch);

function launcher(kube: KubeApi) {
	const tokens: Array<Record<string, unknown>> = [];
	return {
		tokens,
		launcher: new RemoteRunLauncher({
			kube,
			config,
			git: new StaticGitCredentials("glpat-1"),
			issueWorkerToken: (input) => {
				tokens.push(input);
				return "hitchquill-job.signed";
			},
		}),
	};
}

describe("RemoteRunLauncher", () => {
	it("creates the Secret, then the Job, then ties the Secret to the Job", async () => {
		const { kube, calls, bodies } = fakeKube();
		const { launcher: l, tokens } = launcher(kube);
		await l.launch(launch);
		expect(calls).toEqual([
			"createSecret",
			"createJob",
			`patchSecret:${names.secret}`,
		]);
		expect(
			(bodies.secret as { stringData: Record<string, string> }).stringData,
		).toEqual({
			objective: "do the thing",
			"worker-token": "hitchquill-job.signed",
			"git-token": "glpat-1",
		});
		expect(JSON.stringify(bodies.patch)).toContain("uid-1");
		// The token outlives the pod's deadline by an hour.
		expect(tokens[0]).toMatchObject({
			runId: "run-1",
			ttlSeconds: 1000 + 86_400 + 3_600,
		});
	});

	it("removes the Secret when the Job cannot be created", async () => {
		const { kube, calls } = fakeKube({ failJob: true });
		await expect(launcher(kube).launcher.launch(launch)).rejects.toThrow(
			"quota exceeded",
		);
		expect(calls).toEqual([
			"createSecret",
			"createJob",
			`deleteSecret:${names.secret}`,
		]);
	});

	it("cancels by deleting the Job and the Secret", async () => {
		const { kube, calls } = fakeKube();
		await launcher(kube).launcher.cancel(launch);
		expect(calls).toEqual([
			`deleteJob:${names.job}`,
			`deleteSecret:${names.secret}`,
		]);
	});

	it("describes the Job", async () => {
		const { kube } = fakeKube();
		expect(await launcher(kube).launcher.describe(launch)).toMatchObject({
			active: 1,
		});
	});
});
