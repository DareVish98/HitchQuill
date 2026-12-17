import { describe, expect, it } from "vitest";
import {
	buildInputsSecret,
	buildJob,
	commandEnv,
	gitHostsFromEnvironment,
	identityTags,
	jobNames,
	ownerPatch,
	profileFor,
	profilesFromEnvironment,
	type RemoteJobConfig,
	remoteJobConfigFromEnvironment,
	runAnnotations,
	runLabels,
} from "./remote-job.js";

const config: RemoteJobConfig = {
	namespace: "hitchquill-prod",
	image: "registry.example/hitchquill-worker:1",
	apiUrl: "http://hitchquill-control-plane:4310",
	serviceAccountName: "hitchquill-worker",
	activeDeadlineSeconds: 86_400,
	ttlSecondsAfterFinished: 3_600,
	cpuRequest: "500m",
	cpuLimit: "2",
	memoryRequest: "1Gi",
	memoryLimit: "4Gi",
	ephemeralStorageLimit: "10Gi",
};
const input = {
	runId: "7f3a1c52-0d7e-4a58-9d8e-2b6b1a9e4c10",
	tenantId: "tenant-1",
	userId: "user-1",
	objective: "refactor the parser",
	workerToken: "hitchquill-job.abc",
	gitToken: "glpat-xyz",
};

// biome-ignore lint/suspicious/noExplicitAny: walking an untyped manifest
type Any = any;

describe("naming", () => {
	const id = (overrides: Record<string, string> = {}) => ({
		runId: input.runId,
		tenantId: input.tenantId,
		userId: input.userId,
		chatId: "chat-1",
		...overrides,
	});

	it("names the Job hitchquill-<user tag>-<chat tag>-<run>, within 63 characters", () => {
		const names = jobNames(id());
		expect(names.job).toMatch(
			/^hitchquill-[0-9a-f]{8}-[0-9a-f]{8}-7f3a1c520d7e$/,
		);
		expect(names.secret).toBe(`${names.job}-inputs`);
		expect(names.secret.length).toBeLessThanOrEqual(63);
		expect(names.secret).toMatch(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/);
	});

	it("keeps the user's tag across chats and the chat's tag across tasks", () => {
		const parts = (name: string) => name.split("-");
		const a = parts(jobNames(id()).job);
		const otherChat = parts(jobNames(id({ chatId: "chat-2" })).job);
		const otherRun = parts(
			jobNames(id({ runId: "11111111-2222-3333-4444-555555555555" })).job,
		);
		expect(otherChat[1]).toBe(a[1]); // same user
		expect(otherChat[2]).not.toBe(a[2]); // different chat
		expect(otherRun[1]).toBe(a[1]);
		expect(otherRun[2]).toBe(a[2]); // same chat
		expect(otherRun[3]).not.toBe(a[3]); // different task
	});

	it("tells two users apart, and says so when there is no chat", () => {
		expect(jobNames(id({ userId: "user-2" })).job).not.toBe(jobNames(id()).job);
		expect(jobNames(id({ chatId: "" })).job).toContain("-nochat-");
		const { chatId: _omit, ...withoutChat } = id();
		expect(jobNames(withoutChat).job).toContain("-nochat-");
	});

	it("does not put the raw ids in the name", () => {
		const name = jobNames(id()).job;
		expect(name).not.toContain("user-1");
		expect(name).not.toContain("chat-1");
	});

	it("rejects an id with nothing usable", () => {
		expect(() => jobNames(id({ runId: "!!!" }))).toThrow();
	});

	it("labels pods for selection and annotates them with the full ids", () => {
		const labels = runLabels(id());
		expect(labels["hitchquill.user"]).toBe(identityTags(id()).user);
		expect(labels["hitchquill.chat"]).toBe(identityTags(id()).chat);
		expect(labels["hitchquill.run-id"]).toBe(input.runId);
		expect(runAnnotations(id())).toEqual({
			"hitchquill.io/user-id": "user-1",
			"hitchquill.io/chat-id": "chat-1",
		});
		const job = buildJob({ ...input, chatId: "chat-1" }, config) as Any;
		expect(job.metadata.annotations["hitchquill.io/user-id"]).toBe("user-1");
		expect(
			job.spec.template.metadata.annotations["hitchquill.io/chat-id"],
		).toBe("chat-1");
		expect(JSON.stringify(job.metadata)).not.toContain(input.objective);
	});
});

describe("buildJob", () => {
	const job = buildJob(input, config) as Any;
	const pod = job.spec.template.spec;
	const container = pod.containers[0];

	it("gives tools a writable /tmp that comes out of the workspace's size limit", () => {
		const mounts = container.volumeMounts as Array<{
			name: string;
			mountPath: string;
			subPath?: string;
		}>;
		expect(mounts).toContainEqual({
			name: "workspace",
			mountPath: "/tmp",
			subPath: "tmp",
		});
		// TMPDIR is the same directory, so nothing writes outside the volume.
		const tmpdir = container.env.find((e: Any) => e.name === "TMPDIR");
		expect(tmpdir.value).toBe("/workspace/tmp");
		expect(pod.containers[0].securityContext.readOnlyRootFilesystem).toBe(true);
	});

	it("lets the agent run commands only when the deployment says so", () => {
		const names = (value: Any) =>
			value.spec.template.spec.containers[0].env.map((e: Any) => e.name);
		expect(names(job)).not.toContain("HITCHQUILL_WORKER_ALLOW_COMMANDS");
		const allowed = buildJob(input, { ...config, allowCommands: true }) as Any;
		expect(
			allowed.spec.template.spec.containers[0].env.find(
				(e: Any) => e.name === "HITCHQUILL_WORKER_ALLOW_COMMANDS",
			).value,
		).toBe("true");
		const fromEnv = (value?: string) =>
			remoteJobConfigFromEnvironment({
				HITCHQUILL_REMOTE_TASKS_ENABLED: "true",
				HITCHQUILL_REMOTE_TASKS_NAMESPACE: "ns",
				HITCHQUILL_REMOTE_TASKS_IMAGE: "img",
				HITCHQUILL_REMOTE_TASKS_API_URL: "http://cp",
				...(value ? { HITCHQUILL_REMOTE_TASKS_ALLOW_COMMANDS: value } : {}),
			})?.allowCommands;
		expect(fromEnv("true")).toBe(true);
		expect(fromEnv("yes")).toBeUndefined();
		expect(fromEnv()).toBeUndefined();
	});

	it('lets the admin\'s decision about commands override the deployment, and a list beat "allow"', () => {
		const env = (
			policy: Parameters<typeof commandEnv>[0],
			deploymentAllows: boolean,
		) => commandEnv(policy, deploymentAllows).map((e) => e.name);
		// Nothing decided: the deployment's own setting.
		expect(env(undefined, false)).toEqual([]);
		expect(env(undefined, true)).toEqual(["HITCHQUILL_WORKER_ALLOW_COMMANDS"]);
		expect(env({ commands: "default", programs: [] }, true)).toEqual([
			"HITCHQUILL_WORKER_ALLOW_COMMANDS",
		]);
		// "allow" overrides a deployment that says no; "deny" overrides one that says yes.
		expect(env({ commands: "allow", programs: [] }, false)).toEqual([
			"HITCHQUILL_WORKER_ALLOW_COMMANDS",
		]);
		expect(env({ commands: "deny", programs: [] }, true)).toEqual([
			"HITCHQUILL_WORKER_COMMANDS_DENIED",
		]);
		// A list runs those programs and nothing else, whatever else is set, and
		// "deny" still wins over a list.
		for (const commands of ["default", "allow"] as const)
			expect(commandEnv({ commands, programs: ["git", "pnpm"] }, true)).toEqual(
				[{ name: "HITCHQUILL_WORKER_COMMAND_LIST", value: '["git","pnpm"]' }],
			);
		expect(env({ commands: "deny", programs: ["git"] }, true)).toEqual([
			"HITCHQUILL_WORKER_COMMANDS_DENIED",
		]);
	});

	it("keeps the pod up after the task only when the deployment says so, an hour at most", () => {
		const linger = (value: Any) =>
			value.spec.template.spec.containers[0].env.find(
				(e: Any) => e.name === "HITCHQUILL_WORKER_LINGER_SECONDS",
			)?.value;
		expect(linger(job)).toBeUndefined();
		expect(linger(buildJob(input, { ...config, lingerSeconds: 900 }))).toBe(
			"900",
		);
		const fromEnv = (value?: string) =>
			remoteJobConfigFromEnvironment({
				HITCHQUILL_REMOTE_TASKS_ENABLED: "true",
				HITCHQUILL_REMOTE_TASKS_NAMESPACE: "ns",
				HITCHQUILL_REMOTE_TASKS_IMAGE: "img",
				HITCHQUILL_REMOTE_TASKS_API_URL: "http://cp",
				...(value ? { HITCHQUILL_REMOTE_TASKS_LINGER_SECONDS: value } : {}),
			})?.lingerSeconds;
		expect(fromEnv("900")).toBe(900);
		expect(fromEnv("99999")).toBe(3_600);
		expect(fromEnv("0")).toBeUndefined();
		expect(fromEnv("soon")).toBeUndefined();
		expect(fromEnv()).toBeUndefined();
	});

	it("has the pod trust an internal CA when the control plane's URL uses one, and only then", () => {
		const trust = (value: { spec: Any }) =>
			value.spec.template.spec.containers[0].env.find(
				(e: Any) => e.name === "NODE_EXTRA_CA_CERTS",
			)?.value;
		expect(trust(job)).toBeUndefined();
		expect(
			trust(
				buildJob(input, { ...config, extraCaFile: "/usr/local/share/ca.crt" }),
			),
		).toBe("/usr/local/share/ca.crt");
		const fromEnv = (value?: string) =>
			remoteJobConfigFromEnvironment({
				HITCHQUILL_REMOTE_TASKS_ENABLED: "true",
				HITCHQUILL_REMOTE_TASKS_NAMESPACE: "ns",
				HITCHQUILL_REMOTE_TASKS_IMAGE: "img",
				HITCHQUILL_REMOTE_TASKS_API_URL: "http://cp",
				...(value ? { HITCHQUILL_REMOTE_TASKS_EXTRA_CA_FILE: value } : {}),
			})?.extraCaFile;
		expect(fromEnv("/x/ca.crt")).toBe("/x/ca.crt");
		expect(fromEnv()).toBeUndefined();
	});

	it("asks that the pod not be moved off its node, since a task may run for hours", () => {
		expect(
			job.spec.template.metadata.annotations["karpenter.sh/do-not-disrupt"],
		).toBe("true");
	});

	it("carries the author's name and email as plain environment values", () => {
		const withAuthor = buildJob(
			{
				...input,
				gitAuthor: { name: "Ada Lovelace", email: "ada@example.com" },
			},
			config,
		) as Any;
		const env = Object.fromEntries(
			withAuthor.spec.template.spec.containers[0].env.map((e: Any) => [
				e.name,
				e.value,
			]),
		);
		expect(env.HITCHQUILL_GIT_AUTHOR_NAME).toBe("Ada Lovelace");
		expect(env.HITCHQUILL_GIT_AUTHOR_EMAIL).toBe("ada@example.com");
		expect(
			container.env.some((e: Any) => e.name === "HITCHQUILL_GIT_AUTHOR_NAME"),
		).toBe(false);
	});

	it("runs the worker that ships inside the control plane's image", () => {
		expect(container.command).toEqual(["node", "/app/worker/index.js"]);
		expect(container.workingDir).toBe("/workspace");
	});

	it("uses the registry's pull secret when one is configured", () => {
		expect(pod.imagePullSecrets).toBeUndefined();
		const withSecret = buildJob(input, {
			...config,
			imagePullSecret: "use-docker",
		}) as Any;
		expect(withSecret.spec.template.spec.imagePullSecrets).toEqual([
			{ name: "use-docker" },
		]);
	});

	it("never lets Kubernetes retry; the control plane decides", () => {
		expect(job.spec.backoffLimit).toBe(0);
		expect(pod.restartPolicy).toBe("Never");
	});

	it("bounds how long the pod lives and how long it is kept", () => {
		expect(job.spec.activeDeadlineSeconds).toBe(86_400 + 86_400);
		expect(job.spec.ttlSecondsAfterFinished).toBe(3_600);
	});

	it("lets the worker enforce the task's time limit, and keeps the pod a day longer for unsaved work", () => {
		const env = (name: string) =>
			pod.containers[0].env.find((e: Any) => e.name === name)?.value;
		expect(env("HITCHQUILL_WORKER_MAX_RUN_SECONDS")).toBe("86400");
		expect(env("HITCHQUILL_WORKER_UNSAVED_LINGER_SECONDS")).toBe("86400");
		// The hard stop is the limit plus that day.
		expect(job.spec.activeDeadlineSeconds).toBe(2 * 86_400);
	});

	it("has Kubernetes keep the worker's last log lines when it dies, so the reason survives the pod", () => {
		expect(pod.containers[0].terminationMessagePolicy).toBe(
			"FallbackToLogsOnError",
		);
	});

	it("gives the pod no way to talk to the Kubernetes API", () => {
		expect(pod.automountServiceAccountToken).toBe(false);
		expect(pod.serviceAccountName).toBe("hitchquill-worker");
		expect(pod.enableServiceLinks).toBe(false);
	});

	it("drops privileges and the writable root filesystem", () => {
		expect(pod.securityContext).toMatchObject({
			runAsNonRoot: true,
			seccompProfile: { type: "RuntimeDefault" },
		});
		expect(pod.hostNetwork).toBe(false);
		expect(pod.hostPID).toBe(false);
		expect(pod.hostIPC).toBe(false);
		expect(container.securityContext).toEqual({
			allowPrivilegeEscalation: false,
			readOnlyRootFilesystem: true,
			privileged: false,
			capabilities: { drop: ["ALL"] },
		});
	});

	it("sets resource limits including ephemeral storage", () => {
		expect(container.resources.limits).toEqual({
			cpu: "2",
			memory: "4Gi",
			"ephemeral-storage": "10Gi",
		});
	});

	it("passes credentials as mounted files, never as values", () => {
		const text = JSON.stringify(job);
		expect(text).not.toContain(input.workerToken);
		expect(text).not.toContain(input.gitToken);
		expect(text).not.toContain(input.objective);
		const names = container.env.map((entry: Any) => entry.name);
		expect(names).toContain("HITCHQUILL_WORKER_TOKEN_FILE");
		expect(names).toContain("HITCHQUILL_GIT_TOKEN_FILE");
		expect(names).toContain("HITCHQUILL_RUN_OBJECTIVE_FILE");
		expect(names).not.toContain("HITCHQUILL_WORKER_TOKEN");
		const inputs = pod.volumes.find((volume: Any) => volume.name === "inputs");
		expect(inputs.secret.defaultMode).toBe(0o400);
		const mount = container.volumeMounts.find(
			(entry: Any) => entry.name === "inputs",
		);
		expect(mount.readOnly).toBe(true);
	});

	it("sends model calls through the control plane's proxy unless turned off", () => {
		const env = (value: Record<string, unknown>) =>
			(value as Any).spec.template.spec.containers[0].env as Array<{
				name: string;
				value: string;
			}>;
		expect(
			env(job).find((entry) => entry.name === "HITCHQUILL_MODEL_PROXY_URL")
				?.value,
		).toBe("http://hitchquill-control-plane:4310/v1/model-proxy");
		expect(
			env(buildJob(input, { ...config, modelProxy: false })).some(
				(entry) => entry.name === "HITCHQUILL_MODEL_PROXY_URL",
			),
		).toBe(false);
	});

	it("labels the pod so the network policy can select it", () => {
		expect(pod).toBeDefined();
		expect(job.spec.template.metadata.labels).toMatchObject({
			"app.kubernetes.io/name": "hitchquill-worker",
			"hitchquill.run-id": input.runId,
		});
	});

	it("adds the runtime class, node selector and tolerations when configured", () => {
		const hardened = buildJob(input, {
			...config,
			runtimeClassName: "gvisor",
			nodeSelector: { pool: "agents" },
			tolerations: [{ key: "agents", operator: "Exists" }],
		}) as Any;
		const spec = hardened.spec.template.spec;
		expect(spec.runtimeClassName).toBe("gvisor");
		expect(spec.nodeSelector).toEqual({ pool: "agents" });
		expect(spec.tolerations).toHaveLength(1);
		expect(pod.runtimeClassName).toBeUndefined();
	});
});

describe("task profiles", () => {
	const profiles = {
		toolchain: {
			image: "registry.example/tools:1",
			cpuLimit: "4",
			memoryLimit: "8Gi",
			ephemeralStorageLimit: "20Gi",
		},
	};
	it("falls back to the control plane's own image", () => {
		expect(profileFor(undefined, { ...config, profiles }).image).toBe(
			config.image,
		);
		expect(profileFor("default", { ...config, profiles }).image).toBe(
			config.image,
		);
	});
	it("uses a profile's image and its own limits, storage included", () => {
		const job = buildJob(
			{ ...input, profile: "toolchain" },
			{ ...config, profiles },
		) as Any;
		const spec = job.spec.template.spec;
		expect(spec.containers[0].image).toBe("registry.example/tools:1");
		expect(spec.containers[0].resources.limits).toEqual({
			cpu: "4",
			memory: "8Gi",
			"ephemeral-storage": "20Gi",
		});
		expect(
			spec.volumes.find((v: Any) => v.name === "workspace").emptyDir,
		).toEqual({
			sizeLimit: "20Gi",
		});
	});
	it("refuses a profile that is not configured", () => {
		expect(() =>
			buildJob({ ...input, profile: "gpu" }, { ...config, profiles }),
		).toThrow("unknown task profile");
	});
	it("points package-manager caches at the writable workspace", () => {
		const env = Object.fromEntries(
			(buildJob(input, config) as Any).spec.template.spec.containers[0].env.map(
				(e: Any) => [e.name, e.value],
			),
		);
		expect(env).toMatchObject({
			NUGET_PACKAGES: "/workspace/.nuget/packages",
			DOTNET_CLI_HOME: "/workspace/home",
			npm_config_cache: "/workspace/.npm",
			XDG_CACHE_HOME: "/workspace/.cache",
		});
	});
	it("reads profiles from the environment and rejects bad ones", () => {
		expect(
			profilesFromEnvironment({
				HITCHQUILL_REMOTE_TASKS_PROFILES: JSON.stringify(profiles),
			}),
		).toEqual(profiles);
		expect(profilesFromEnvironment({})).toEqual({});
		for (const bad of [
			{ default: { image: "x" } },
			{ "Bad Name": { image: "x" } },
			{ ok: {} },
		])
			expect(() =>
				profilesFromEnvironment({
					HITCHQUILL_REMOTE_TASKS_PROFILES: JSON.stringify(bad),
				}),
			).toThrow();
	});
	it("offers the toolchain profile when the deployment publishes its image", () => {
		const published = profilesFromEnvironment({
			HITCHQUILL_REMOTE_TASKS_TOOLCHAIN_IMAGE:
				"registry.example/worker-tools@sha256:abc",
		});
		expect(published.toolchain).toMatchObject({
			image: "registry.example/worker-tools@sha256:abc",
			memoryLimit: "8Gi",
		});
		expect(profilesFromEnvironment({})).toEqual({});
	});
	it("lets an explicit profile of the same name replace the published one", () => {
		const merged = profilesFromEnvironment({
			HITCHQUILL_REMOTE_TASKS_TOOLCHAIN_IMAGE: "registry.example/published",
			HITCHQUILL_REMOTE_TASKS_PROFILES: JSON.stringify({
				toolchain: { image: "registry.example/explicit" },
				extra: { image: "registry.example/extra" },
			}),
		});
		expect(merged.toolchain?.image).toBe("registry.example/explicit");
		expect(Object.keys(merged).sort()).toEqual(["extra", "toolchain"]);
	});
	it("puts forwarded variables in the Secret, never in the Job", () => {
		const withEnv = {
			...input,
			forwardedEnv: { PACKAGE_FEED_TOKEN: "tok" },
		};
		expect((buildInputsSecret(withEnv, config) as Any).stringData.env).toBe(
			JSON.stringify({ PACKAGE_FEED_TOKEN: "tok" }),
		);
		expect(JSON.stringify(buildJob(withEnv, config))).not.toContain('tok"');
		expect(
			(buildInputsSecret(input, config) as Any).stringData.env,
		).toBeUndefined();
	});
});

describe("a renewable git credential", () => {
	const oauth = { refreshToken: "r", clientId: "c" };
	it("adds the OAuth file to the Secret and the pod's environment", () => {
		const withOauth = { ...input, gitOauth: oauth };
		expect(
			(buildInputsSecret(withOauth, config) as Any).stringData["git-oauth"],
		).toBe(JSON.stringify(oauth));
		const env = (
			buildJob(withOauth, config) as Any
		).spec.template.spec.containers[0].env.map((e: Any) => e.name);
		expect(env).toContain("HITCHQUILL_GIT_OAUTH_FILE");
		expect(JSON.stringify(buildJob(withOauth, config))).not.toContain(
			"refreshToken",
		);
	});
	it("adds nothing for a plain token", () => {
		expect(
			(buildInputsSecret(input, config) as Any).stringData["git-oauth"],
		).toBeUndefined();
		expect(JSON.stringify(buildJob(input, config))).not.toContain("GIT_OAUTH");
	});
	it("reads the allowed git hosts, falling back to the update GitLab", () => {
		expect(
			gitHostsFromEnvironment({
				HITCHQUILL_REMOTE_TASKS_GIT_HOSTS: "A.example, b.example",
			}),
		).toEqual(["a.example", "b.example"]);
		expect(
			gitHostsFromEnvironment({
				HITCHQUILL_UPDATE_GITLAB_API_URL: "https://gitlab.example.com/api/v4",
			}),
		).toEqual(["gitlab.example.com"]);
		expect(gitHostsFromEnvironment({})).toEqual([]);
	});
});

describe("buildInputsSecret", () => {
	it("holds exactly the three inputs", () => {
		const secret = buildInputsSecret(input, config) as Any;
		expect(secret.stringData).toEqual({
			objective: input.objective,
			"worker-token": input.workerToken,
			"git-token": input.gitToken,
		});
		expect(secret.metadata.name).toBe(jobNames(input).secret);
	});
});

describe("labels and owner", () => {
	it("keeps label values valid", () => {
		const labels = runLabels({
			runId: "a b/c",
			tenantId: "t".repeat(100),
			userId: "u",
		});
		expect(labels["hitchquill.run-id"]).toBe("a_b_c");
		expect(labels["hitchquill.tenant-id"]).toHaveLength(63);
	});
	it("owns the Secret by the Job", () => {
		expect(ownerPatch("job", "uid-1")).toEqual({
			metadata: {
				ownerReferences: [
					{
						apiVersion: "batch/v1",
						kind: "Job",
						name: "job",
						uid: "uid-1",
						blockOwnerDeletion: false,
					},
				],
			},
		});
	});
});

describe("remoteJobConfigFromEnvironment", () => {
	it("targets the task cluster's namespace and calls back to the public URL when tasks run elsewhere", () => {
		const config = remoteJobConfigFromEnvironment({
			HITCHQUILL_REMOTE_TASKS_ENABLED: "true",
			// This deployment's own namespace: not where its tasks go.
			HITCHQUILL_REMOTE_TASKS_NAMESPACE: "hitchquill-prod",
			HITCHQUILL_REMOTE_TASKS_API_URL: "http://hitchquill-control-plane:4310",
			HITCHQUILL_REMOTE_TASKS_IMAGE: "img",
			HITCHQUILL_REMOTE_TASKS_CLUSTER_SERVER: "https://k8s.example.test",
			HITCHQUILL_REMOTE_TASKS_CLUSTER_NAMESPACE: "hitchquill-staging",
			HITCHQUILL_REMOTE_TASKS_CLUSTER_API_URL: "https://hitchquill.example.com",
			HITCHQUILL_REMOTE_TASKS_LAUNCHED_BY: "prod",
		});
		expect(config).toMatchObject({
			namespace: "hitchquill-staging",
			apiUrl: "https://hitchquill.example.com",
			launchedBy: "prod",
		});
		expect(() =>
			remoteJobConfigFromEnvironment({
				HITCHQUILL_REMOTE_TASKS_ENABLED: "true",
				HITCHQUILL_REMOTE_TASKS_NAMESPACE: "hitchquill-prod",
				HITCHQUILL_REMOTE_TASKS_API_URL: "http://cp",
				HITCHQUILL_REMOTE_TASKS_IMAGE: "img",
				HITCHQUILL_REMOTE_TASKS_CLUSTER_SERVER: "https://k8s.example.test",
			}),
		).toThrow(/HITCHQUILL_REMOTE_TASKS_CLUSTER_NAMESPACE is required/);
	});

	it("labels Jobs with the deployment that launched them", () => {
		const labels = (launchedBy?: string) =>
			(
				buildJob(input, {
					...config,
					...(launchedBy ? { launchedBy } : {}),
				}) as Any
			).metadata.labels;
		expect(labels("prod")["hitchquill.launched-by"]).toBe("prod");
		expect(labels()["hitchquill.launched-by"]).toBeUndefined();
	});

	it("is off unless enabled", () => {
		expect(remoteJobConfigFromEnvironment({})).toBeUndefined();
	});
	it("requires the namespace, image and API url", () => {
		expect(() =>
			remoteJobConfigFromEnvironment({
				HITCHQUILL_REMOTE_TASKS_ENABLED: "true",
			}),
		).toThrow("HITCHQUILL_REMOTE_TASKS_NAMESPACE");
	});
	it("reads settings and falls back to safe defaults", () => {
		const parsed = remoteJobConfigFromEnvironment({
			HITCHQUILL_REMOTE_TASKS_ENABLED: "true",
			HITCHQUILL_REMOTE_TASKS_NAMESPACE: "ns",
			HITCHQUILL_REMOTE_TASKS_IMAGE: "img",
			HITCHQUILL_REMOTE_TASKS_API_URL: "http://cp",
			HITCHQUILL_REMOTE_TASKS_RUNTIME_CLASS: "gvisor",
			HITCHQUILL_REMOTE_TASKS_NODE_SELECTOR: '{"pool":"agents"}',
		});
		expect(parsed).toMatchObject({
			namespace: "ns",
			serviceAccountName: "hitchquill-worker",
			activeDeadlineSeconds: 86_400,
			runtimeClassName: "gvisor",
			nodeSelector: { pool: "agents" },
		});
	});
});
