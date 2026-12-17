import {
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	rename,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import {
	createOpenCodeHarnessAdapter,
	discoverOpenCodeCapabilities,
	type OpenCodeHarnessOptions,
	type OpenCodeRuntimeFactory,
} from "@hitchquill/harness-opencode";
import {
	createHarnessFetch,
	HARNESS_PROTOCOL_RANGE,
	type HarnessAdapter,
	type HarnessCommand,
	type HarnessContext,
	type HarnessInitializeRequest,
	type HarnessInitializeResult,
	type HarnessManifest,
	HarnessRegistry,
	type HarnessRuntimeEvent,
	HarnessSelection,
	HarnessTeamPolicy,
	HttpHarnessAdapter,
	harnessProcessRegistry,
	nativeHarnessManifest,
	runHarnessConformance,
	ScopedHarnessRegistration,
	StdioHarnessAdapter,
	verifyHarnessArtifact,
} from "@hitchquill/harness-sdk";

type CatalogFile = {
	version: 1;
	registrations: ScopedHarnessRegistration[];
	selections: HarnessSelection[];
};

export class HarnessCatalog {
	private registry: HarnessRegistry;
	private entries: ScopedHarnessRegistration[] = [];
	private selections: HarnessSelection[] = [];
	private loaded?: Promise<void>;

	constructor(
		private readonly path: string,
		private readonly policy = HarnessTeamPolicy.parse({}),
		private readonly trustedKeys: Record<string, string | Buffer> = {},
		private readonly credentials: Record<string, string> = {},
		private readonly defaults: {
			harnessId?: string;
			opencode?: Omit<OpenCodeHarnessOptions, "workspaceRoot">;
			// Test-only seam: lets tests substitute a fake OpenCode server
			// instead of actually spawning `opencode serve`. Never set in
			// production — defaults to the real launcher.
			opencodeRuntimeFactory?: OpenCodeRuntimeFactory;
		} = {},
	) {
		this.registry = new HarnessRegistry(policy, defaults.harnessId);
	}

	async capabilities(harnessId: string, workspaceRoot: string) {
		if (harnessId !== "opencode") {
			const registration = await this.resolve({ workspace: workspaceRoot });
			return {
				available: registration.manifest.id === harnessId,
				manifest: registration.manifest,
			};
		}
		return discoverOpenCodeCapabilities({
			workspaceRoot,
			...this.defaults.opencode,
		});
	}

	async list(
		scopes: Partial<Record<"team" | "user" | "workspace" | "chat", string>>,
	) {
		await this.load();
		return this.registry.list(scopes).map((registration) => ({
			...registration,
			selected:
				this.registry.resolve(scopes).manifest.id === registration.manifest.id,
			processes: harnessProcessRegistry.forHarness(registration.manifest.id),
		}));
	}

	async resolve(
		scopes: Partial<Record<"team" | "user" | "workspace" | "chat", string>>,
	) {
		await this.load();
		return this.registry.resolve(scopes);
	}

	async resolveNative() {
		await this.load();
		const native = this.registry
			.list({})
			.find((registration) => registration.manifest.id === "native");
		if (!native) throw new Error("HitchQuill Native harness is unavailable");
		return native;
	}

	async hasExplicitSelection(
		scopes: Partial<Record<"team" | "user" | "workspace" | "chat", string>>,
	): Promise<boolean> {
		await this.load();
		return this.selections.some(
			(selection) => scopes[selection.scope] === selection.scopeId,
		);
	}

	async register(input: unknown): Promise<ScopedHarnessRegistration> {
		await this.load();
		const entry = ScopedHarnessRegistration.parse(input);
		if (entry.registration.manifest.transport.type === "builtin") {
			throw new Error("built-in harness registrations cannot be imported");
		}
		const artifactPath =
			entry.registration.manifest.transport.type === "executable"
				? entry.registration.manifest.transport.executable
				: undefined;
		await verifyHarnessArtifact(entry.registration.manifest, {
			artifactPath,
			trustedKeys: this.trustedKeys,
		});
		this.registry.register(entry);
		this.entries = this.entries.filter(
			(item) =>
				!(
					item.scope === entry.scope &&
					item.scopeId === entry.scopeId &&
					item.registration.manifest.id === entry.registration.manifest.id
				),
		);
		this.entries.push(entry);
		await this.save();
		return entry;
	}

	async select(input: unknown): Promise<HarnessSelection> {
		await this.load();
		const selection = HarnessSelection.parse(input);
		this.registry.select(selection);
		this.selections = this.selections.filter(
			(item) =>
				!(item.scope === selection.scope && item.scopeId === selection.scopeId),
		);
		this.selections.push(selection);
		await this.save();
		return selection;
	}

	async remove(input: {
		scope: "team" | "user" | "workspace" | "chat";
		scopeId: string;
		harnessId: string;
	}): Promise<boolean> {
		await this.load();
		const removed = this.registry.remove(
			input.scope,
			input.scopeId,
			input.harnessId,
		);
		if (!removed) return false;
		this.entries = this.entries.filter(
			(item) =>
				!(
					item.scope === input.scope &&
					item.scopeId === input.scopeId &&
					item.registration.manifest.id === input.harnessId
				),
		);
		this.selections = this.selections.filter(
			(item) => item.harnessId !== input.harnessId,
		);
		await this.save();
		return true;
	}

	async test(
		harnessId: string,
		scopes: Partial<Record<"team" | "user" | "workspace" | "chat", string>>,
		workspaceRoot: string,
	): Promise<{
		ok: boolean;
		health?: Awaited<ReturnType<HarnessAdapter["health"]>>;
		conformance?: Awaited<ReturnType<typeof runHarnessConformance>>;
		message?: string;
	}> {
		await this.load();
		const registration = this.registry
			.list(scopes)
			.find((item) => item.manifest.id === harnessId);
		if (!registration) throw new Error(`unknown harness: ${harnessId}`);
		if (harnessId === "native") {
			return { ok: true, health: { ok: true, latencyMs: 0 } };
		}
		if (harnessId === "opencode") {
			const profile = await this.capabilities(harnessId, workspaceRoot);
			return {
				ok: profile.available,
				health: {
					ok: profile.available,
					latencyMs: 0,
					...(!profile.available && "message" in profile
						? { message: profile.message }
						: {}),
				},
			};
		}
		const transport = registration.manifest.transport;
		if (
			transport.type !== "executable" &&
			transport.type !== "socket" &&
			transport.type !== "https"
		) {
			return {
				ok: false,
				message:
					"container harness tests require the configured immutable container runtime",
			};
		}
		const environment = Object.fromEntries(
			registration.environmentKeys
				.filter((key) => process.env[key] !== undefined)
				.map((key) => [key, process.env[key] as string]),
		);
		const adapter =
			transport.type === "executable"
				? new StdioHarnessAdapter(registration.manifest, environment)
				: new HttpHarnessAdapter(
						registration.manifest,
						async () => {
							const credential = this.credentials[transport.credentialRef];
							if (!credential)
								throw new Error(
									`harness credential reference is unavailable: ${transport.credentialRef}`,
								);
							return credential;
						},
						createHarnessFetch(registration.limits.maxRunOutputBytes),
						registration.limits,
					);
		const context = {
			workspaceRoot,
			sessionId: `conformance-${Date.now()}`,
			runId: `conformance-${Date.now()}`,
			traceId: `conformance-${Date.now()}`,
		};
		try {
			const health = await adapter.health();
			const conformance = await runHarnessConformance(adapter, context);
			return {
				ok: health.ok && conformance.failed.length === 0,
				health,
				conformance,
			};
		} finally {
			await adapter.shutdown("conformance complete");
		}
	}

	async createAdapter(
		registration: Awaited<ReturnType<HarnessCatalog["resolve"]>>,
		options: {
			workspaceRoot: string;
			resolveCredential(reference: string): Promise<string>;
			sandbox: {
				available: boolean;
				limitation?: string;
				prepare(input: {
					command: string;
					args: string[];
					cwd: string;
					workspaceRoot: string;
					env: Record<string, string>;
					networkHosts: string[];
					profile: "read-only" | "verifier" | "workspace-write";
					writablePaths: string[];
				}): Promise<{
					command: string;
					args: string[];
					cwd: string;
					env: NodeJS.ProcessEnv;
				}>;
			};
		},
	): Promise<HarnessAdapter> {
		await verifyHarnessArtifact(registration.manifest, {
			artifactPath:
				registration.manifest.transport.type === "executable"
					? registration.manifest.transport.executable
					: undefined,
			trustedKeys: this.trustedKeys,
		});
		if (
			!registration.workspaceRoots.includes("*") &&
			!registration.workspaceRoots.includes(options.workspaceRoot)
		) {
			throw new Error(
				"harness registration does not grant this workspace root",
			);
		}
		const transport = registration.manifest.transport;
		if (transport.type === "builtin" && transport.adapter === "opencode") {
			return createOpenCodeHarnessAdapter(
				{
					workspaceRoot: options.workspaceRoot,
					...this.defaults.opencode,
				},
				this.defaults.opencodeRuntimeFactory,
			);
		}
		if (transport.type === "executable") {
			if (!options.sandbox.available) {
				throw new Error(
					`local harness sandbox unavailable; refusing unrestricted execution: ${options.sandbox.limitation ?? "no constrained platform backend"}`,
				);
			}
			const environment = Object.fromEntries(
				registration.environmentKeys
					.filter((key) => process.env[key] !== undefined)
					.map((key) => [key, process.env[key] as string]),
			);
			const isolatedRoot = await mkdtemp(
				`${tmpdir()}/hitchquill-harness-${registration.manifest.id}-`,
			);
			const launch = await options.sandbox.prepare({
				command: transport.executable,
				args: transport.args,
				cwd: isolatedRoot,
				workspaceRoot: isolatedRoot,
				env: environment,
				// A harness that names no hosts gets no network, not a crash.
				networkHosts: registration.allowedHosts ?? [],
				// It may write only inside its own isolated folder.
				profile: "workspace-write",
				writablePaths: [],
			});
			return new StdioHarnessAdapter(
				registration.manifest,
				environment,
				registration.limits,
				launch,
			);
		}
		if (transport.type === "socket" || transport.type === "https") {
			if (transport.type === "https") {
				const origin = new URL(transport.url).origin;
				if (!registration.allowedHosts.includes(new URL(origin).hostname)) {
					throw new Error("remote harness origin is not allowlisted");
				}
			}
			return new HttpHarnessAdapter(
				registration.manifest,
				() => options.resolveCredential(transport.credentialRef),
				createHarnessFetch(registration.limits.maxRunOutputBytes),
				registration.limits,
			);
		}
		if (transport.type === "container") {
			const isolatedRoot = await mkdtemp(
				`${tmpdir()}/hitchquill-harness-container-${registration.manifest.id}-`,
			);
			return new StdioHarnessAdapter(
				registration.manifest,
				{},
				registration.limits,
				{
					command: process.env.HITCHQUILL_CONTAINER_RUNTIME ?? "docker",
					args: [
						"run",
						"--rm",
						"--interactive",
						"--read-only",
						"--network",
						"none",
						"--user",
						"65532:65532",
						"--cap-drop",
						"ALL",
						"--security-opt",
						"no-new-privileges",
						"--pids-limit",
						"128",
						...(registration.limits.maxMemoryMb
							? ["--memory", `${registration.limits.maxMemoryMb}m`]
							: []),
						`${transport.image}@${transport.digest}`,
						...transport.args,
					],
					cwd: isolatedRoot,
					env: {},
				},
			);
		}
		throw new Error("the native harness does not use an external adapter");
	}

	private load(): Promise<void> {
		this.loaded ??= this.loadFile();
		return this.loaded;
	}

	private async loadFile(): Promise<void> {
		let parsed: CatalogFile;
		try {
			parsed = JSON.parse(await readFile(this.path, "utf8")) as CatalogFile;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		if (parsed.version !== 1)
			throw new Error("unsupported harness catalog version");
		const registry = new HarnessRegistry(this.policy, this.defaults.harnessId);
		const entries = parsed.registrations.map((entry) =>
			ScopedHarnessRegistration.parse(entry),
		);
		for (const entry of entries) registry.register(entry);
		const selections = parsed.selections.map((selection) =>
			HarnessSelection.parse(selection),
		);
		for (const selection of selections) registry.select(selection);
		this.registry = registry;
		this.entries = entries;
		this.selections = selections;
	}

	private async save(): Promise<void> {
		await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
		const temporary = `${this.path}.${process.pid}.tmp`;
		await writeFile(
			temporary,
			`${JSON.stringify(
				{
					version: 1,
					registrations: this.entries,
					selections: this.selections,
				} satisfies CatalogFile,
				null,
				2,
			)}\n`,
			{ mode: 0o600 },
		);
		await chmod(temporary, 0o600).catch(() => undefined);
		await rename(temporary, this.path);
	}
}

export class NativeHarnessAdapter implements HarnessAdapter {
	readonly manifest: HarnessManifest = nativeHarnessManifest;

	constructor(
		private readonly execute: (
			command: HarnessCommand,
			signal?: AbortSignal,
		) => Promise<unknown>,
		private readonly eventSource: (
			context: HarnessContext & { sessionId: string; runId: string },
			cursor: number,
			signal?: AbortSignal,
		) => AsyncIterable<HarnessRuntimeEvent>,
		private readonly close: (reason: string) => Promise<void> = async () => {},
	) {}

	async initialize(
		_request: HarnessInitializeRequest,
	): Promise<HarnessInitializeResult> {
		return {
			protocolVersion: "1.0.0",
			manifest: this.manifest,
			capabilities: this.manifest.capabilities,
			tools: this.manifest.brokeredTools,
			instanceId: `native-${process.pid}`,
		};
	}

	async health(): Promise<{ ok: boolean; latencyMs: number }> {
		return { ok: true, latencyMs: 0 };
	}

	command(command: HarnessCommand, signal?: AbortSignal): Promise<unknown> {
		return this.execute(command, signal);
	}

	events(
		context: HarnessContext & { sessionId: string; runId: string },
		cursor: number,
		signal?: AbortSignal,
	): AsyncIterable<HarnessRuntimeEvent> {
		return this.eventSource(context, cursor, signal);
	}

	shutdown(reason: string): Promise<void> {
		return this.close(reason);
	}
}

export const harnessProtocolInfo = {
	version: "1.0.0",
	range: HARNESS_PROTOCOL_RANGE,
	native: nativeHarnessManifest,
};
