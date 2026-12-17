import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../control-plane/src/app.js";
// The real control plane, in memory, and the editor's real cloud task service
// with only the editor's own UI calls replaced. This is the closest to opening
// the editor that can run in a test.
import { CLIENT_TOKEN_SCOPES, OidcAuth } from "../../control-plane/src/auth.js";
import { InMemoryOperationalRepository } from "../../control-plane/src/operational-store.js";
import { RemoteRunLauncher } from "../../control-plane/src/run-launcher.js";

const ui = vi.hoisted(() => {
	type Answer = { prefix: string; value: unknown };
	const state = {
		messages: [] as Array<{ level: string; text: string; buttons: string[] }>,
		/** What was put in the status bar for a moment (the default way to
		 * announce something while the window is in front). */
		statusMessages: [] as string[],
		answers: [] as Answer[],
		picks: [] as Array<(items: Array<{ label: string }>) => unknown>,
		inputs: [] as Array<string | undefined>,
		commands: [] as Array<{ id: string; args: unknown[] }>,
		opened: [] as string[],
		clipboard: "",
		items: [] as Array<{
			text: string;
			shown: boolean;
			command?: string;
			tooltip?: unknown;
		}>,
		config: {} as Record<string, unknown>,
		signIns: [] as string[],
		folders: [] as Array<{ uri: { fsPath: string } }>,
		terminals: [] as Array<{
			name: string;
			pty: {
				open(size?: { columns: number; rows: number }): void;
				onDidWrite(listener: (text: string) => void): unknown;
			};
			shown: boolean;
			cwd?: string;
			sent: string[];
			executed: string[];
		}>,
		/** How a plain terminal's shell behaves: integration ready at once,
		 * after a moment, or never; and the exit code commands end with. */
		shell: { integration: "ready" as "ready" | "late" | "none", exitCode: 0 },
		listeners: {
			integration: [] as Array<(event: unknown) => void>,
			ended: [] as Array<(event: unknown) => void>,
			closed: [] as Array<(terminal: unknown) => void>,
		},
	};
	const answerFor = (text: string, buttons: unknown[]) => {
		const at = state.answers.findIndex((a) => text.startsWith(a.prefix));
		if (at >= 0) return state.answers.splice(at, 1)[0]?.value;
		void buttons;
		return undefined;
	};
	const message =
		(level: string) =>
		(text: string, ...args: unknown[]) => {
			const buttons = args.filter((a) => typeof a === "string") as string[];
			state.messages.push({ level, text, buttons });
			return Promise.resolve(answerFor(text, buttons));
		};
	class EventEmitter {
		private listeners: Array<(value: unknown) => void> = [];
		event = (listener: (value: unknown) => void) => {
			this.listeners.push(listener);
			return { dispose() {} };
		};
		fire(value: unknown) {
			for (const listener of this.listeners) listener(value);
		}
		dispose() {}
	}
	class ThemeIcon {
		constructor(readonly id: string) {}
	}
	const module = {
		EventEmitter,
		ThemeIcon,
		StatusBarAlignment: { Left: 1, Right: 2 },
		ProgressLocation: { Notification: 15 },
		Uri: { parse: (value: string) => ({ toString: () => value, value }) },
		window: {
			createStatusBarItem: () => {
				const item = {
					text: "",
					shown: false,
					command: undefined as string | undefined,
					tooltip: undefined as unknown,
					name: "",
					show() {
						item.shown = true;
					},
					hide() {
						item.shown = false;
					},
					dispose() {},
				};
				state.items.push(item);
				return item;
			},
			setStatusBarMessage: (text: string) => {
				state.statusMessages.push(text);
				return { dispose() {} };
			},
			createOutputChannel: () => ({
				lines: [] as string[],
				appendLine(line: string) {
					this.lines.push(line);
				},
				show() {},
				dispose() {},
			}),
			createTerminal: (options: {
				name: string;
				pty: (typeof state.terminals)[number]["pty"];
				cwd?: string;
			}) => {
				const terminal = {
					name: options.name,
					pty: options.pty,
					shown: false,
					...(options.cwd ? { cwd: options.cwd } : {}),
					sent: [] as string[],
					executed: [] as string[],
				};
				state.terminals.push(terminal);
				const integration = {
					executeCommand(command: string) {
						terminal.executed.push(command);
						const execution = { command };
						setTimeout(() => {
							for (const listener of state.listeners.ended)
								listener({ execution, exitCode: state.shell.exitCode });
						}, 10);
						return execution;
					},
				};
				const handle = {
					shellIntegration:
						!options.pty && state.shell.integration === "ready"
							? integration
							: undefined,
					sendText(text: string) {
						terminal.sent.push(text);
					},
					show() {
						terminal.shown = true;
					},
				};
				if (!options.pty && state.shell.integration === "late")
					setTimeout(() => {
						for (const listener of state.listeners.integration)
							listener({ terminal: handle, shellIntegration: integration });
					}, 20);
				return handle;
			},
			onDidChangeTerminalShellIntegration: (listener: (e: unknown) => void) => {
				state.listeners.integration.push(listener);
				return { dispose() {} };
			},
			onDidEndTerminalShellExecution: (listener: (e: unknown) => void) => {
				state.listeners.ended.push(listener);
				return { dispose() {} };
			},
			onDidCloseTerminal: (listener: (t: unknown) => void) => {
				state.listeners.closed.push(listener);
				return { dispose() {} };
			},
			showInformationMessage: message("info"),
			showWarningMessage: message("warning"),
			showErrorMessage: message("error"),
			withProgress: (_options: unknown, task: () => unknown) => task(),
			showInputBox: () => Promise.resolve(state.inputs.shift()),
			showQuickPick: (items: Array<{ label: string }>) => {
				const pick = state.picks.shift();
				return Promise.resolve(pick ? pick(items) : undefined);
			},
			activeTextEditor: undefined,
		},
		workspace: {
			get workspaceFolders() {
				return state.folders;
			},
			getWorkspaceFolder: () => undefined,
			getConfiguration: (section: string) => ({
				get: (key: string, fallback: unknown) =>
					state.config[`${section}.${key}`] ?? fallback,
			}),
		},
		commands: {
			executeCommand: (id: string, ...args: unknown[]) => {
				state.commands.push({ id, args });
				return Promise.resolve(undefined);
			},
			registerCommand: () => ({ dispose() {} }),
		},
		env: {
			clipboard: {
				writeText: (text: string) => {
					state.clipboard = text;
					return Promise.resolve();
				},
			},
			openExternal: (uri: { toString(): string }) => {
				const url = new URL(uri.toString());
				// The Databricks sign-in: play the browser, which comes back to
				// the loopback redirect as Databricks would.
				if (url.pathname === "/oidc/v1/authorize") {
					state.signIns.push(url.toString());
					const back = new URL(String(url.searchParams.get("redirect_uri")));
					back.searchParams.set("state", String(url.searchParams.get("state")));
					back.searchParams.set("code", `code-${state.signIns.length}`);
					setTimeout(() => void fetch(back).catch(() => undefined), 10);
					return Promise.resolve(true);
				}
				state.opened.push(uri.toString());
				return Promise.resolve(true);
			},
		},
	};
	return { state, module };
});
vi.mock("vscode", () => ui.module);

import {
	CloudTasks,
	chooseProfile,
	parseCloudAction,
	runInTerminal,
} from "../../hitchquill-code/extension/src/cloudTasks.js";

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A real checkout whose origin is a bare repository, shown to the service as
 * a GitLab https URL (the remote-tracking branches stay as they were). */
function checkout(): {
	path: string;
	/** The bare repository standing in for GitLab. */
	origin: string;
	unpushedCommit(): void;
	dirty(): void;
	/** Pushes HEAD to the bare origin and records it as pushed. */
	push(): void;
} {
	const base = mkdtempSync(join(tmpdir(), "editor-"));
	const bare = join(base, "origin.git");
	git(base, "init", "--bare", "-b", "main", bare);
	const path = join(base, "work");
	git(base, "clone", bare, path);
	git(path, "config", "user.email", "ada@example.com");
	git(path, "config", "user.name", "Ada Lovelace");
	writeFileSync(join(path, "a.txt"), "one\n");
	git(path, "add", "-A");
	git(path, "commit", "-m", "init");
	git(path, "push", "origin", "HEAD:main");
	git(path, "fetch", "origin");
	git(path, "remote", "set-url", "origin", "https://gitlab.example/g/p.git");
	// Pushes to that address land in the bare repository.
	git(
		path,
		"config",
		`url.${bare}.pushInsteadOf`,
		"https://gitlab.example/g/p.git",
	);
	return {
		path,
		origin: bare,
		push() {
			git(path, "push", bare, "HEAD:main");
			git(path, "fetch", bare, "main:refs/remotes/origin/main");
		},
		unpushedCommit() {
			writeFileSync(join(path, "b.txt"), "two\n");
			git(path, "add", "-A");
			git(path, "commit", "-m", "not pushed");
		},
		dirty() {
			mkdirSync(join(path, "src"), { recursive: true });
			writeFileSync(join(path, "src", "wip.txt"), "wip\n");
		},
	};
}

const COOKIE = Buffer.alloc(32, 9).toString("base64");
const authOptions = {
	issuer: "https://identity.example.test",
	audience: "hitchquill-control-plane",
	tenantId: "tenant-1",
	clientId: "client-1",
	redirectUri: "https://hitchquill.example.test/auth/callback",
	cookieKey: COOKIE,
};
const cliToken = (sub = "ada") =>
	`hitchquill-cli.${new OidcAuth(authOptions).sealValue(
		{
			claims: {
				iss: authOptions.issuer,
				aud: authOptions.audience,
				sub,
				tid: "tenant-1",
			},
			scopes: [...CLIENT_TOKEN_SCOPES],
			issuedAt: Date.now(),
			expiresAt: Date.now() + 3_600_000,
		},
		"cli-token",
	)}`;

type Secret = { stringData?: Record<string, string> };
let app: FastifyInstance | undefined;
let service: CloudTasks | undefined;
const saved: Record<string, string | undefined> = {};

async function setup(
	options: {
		launcher?: boolean;
		token?: string | null;
		mcp?: (folder: string) => Promise<{
			servers: Array<Record<string, unknown>>;
			skipped: Array<{ id: string; reason: string }>;
		}>;
	} = {},
) {
	const secrets: Secret[] = [];
	const jobs: Array<Record<string, unknown>> = [];
	app = createApp({
		authOptions,
		eventStorePath: join(mkdtempSync(join(tmpdir(), "cp-")), "e.json"),
		operationalRepository: new InMemoryOperationalRepository(),
		...(options.launcher === false
			? {}
			: {
					remoteRunLauncher: new RemoteRunLauncher({
						kube: {
							createSecret: async (_ns, body) => {
								secrets.push(body as Secret);
							},
							createJob: async (_ns, body) => {
								jobs.push(body);
								return { uid: "u" };
							},
							getJob: async () => undefined,
							patchSecret: async () => {},
							deleteJob: async () => {},
							deleteSecret: async () => {},
						},
						config: {
							namespace: "ns",
							image: "img",
							apiUrl: "http://cp",
							serviceAccountName: "w",
							activeDeadlineSeconds: 600,
							ttlSecondsAfterFinished: 60,
							cpuRequest: "1",
							cpuLimit: "1",
							memoryRequest: "1Gi",
							memoryLimit: "1Gi",
							ephemeralStorageLimit: "1Gi",
							gitHosts: ["gitlab.example"],
							profiles: {
								toolchain: { image: "tools", description: ".NET 8" },
							},
						},
						issueWorkerToken: (input) =>
							new OidcAuth(authOptions).issueWorkerToken(input),
					}),
				}),
	});
	await app.listen({ port: 0, host: "127.0.0.1" });
	const port = (app.server.address() as AddressInfo).port;
	ui.state.config["hitchquill.artifacts.serverUrl"] =
		`http://localhost:${port}`;
	ui.state.config["hitchquill.provider.databricksHost"] =
		"https://dbc.example.test";
	const token =
		options.token === null ? undefined : (options.token ?? cliToken());
	const memory = new Map<string, unknown>();
	const logs: string[] = [];
	service = new CloudTasks(
		{
			globalState: {
				get: (key: string, fallback?: unknown) => memory.get(key) ?? fallback,
				update: async (key: string, value: unknown) => {
					memory.set(key, value);
				},
			},
		} as never,
		{ token: async () => token, onChanged: () => ({ dispose() {} }) },
		{
			info: (text: string) => logs.push(text),
			warn: (text: string) => logs.push(text),
		} as never,
		options.mcp as never,
	);
	return { secrets, jobs, memory, logs, token };
}

const answer = (prefix: string, value: unknown) =>
	ui.state.answers.push({ prefix, value });

/** Databricks' token endpoint, for the task's own sign-in. Everything else
 * (the real control plane) goes through. */
const realFetch = globalThis.fetch;
let databricksExchanges = 0;
beforeEach(() => {
	databricksExchanges = 0;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = String(input instanceof Request ? input.url : input);
		if (url === "https://dbc.example.test/oidc/v1/token") {
			databricksExchanges++;
			return new Response(
				JSON.stringify({
					access_token: "dbx-access",
					refresh_token: `dbx-task-refresh-${databricksExchanges}`,
				}),
			);
		}
		return realFetch(input, init);
	});
});

// Every test runs in its own empty home, so none reads the real person's
// ~/.hitchquill (their memory) on the machine running the tests.
let testHome = "";
const realHome = process.env.HOME;
beforeEach(() => {
	testHome = mkdtempSync(join(tmpdir(), "editor-home-"));
	process.env.HOME = testHome;
});
afterEach(() => {
	if (realHome === undefined) delete process.env.HOME;
	else process.env.HOME = realHome;
});

beforeEach(() => {
	Object.assign(ui.state, {
		messages: [],
		statusMessages: [],
		answers: [],
		picks: [],
		inputs: [],
		commands: [],
		opened: [],
		clipboard: "",
		items: [],
		config: {},
		signIns: [],
		folders: [],
		terminals: [],
		shell: { integration: "ready", exitCode: 0 },
		listeners: { integration: [], ended: [], closed: [] },
	});
	for (const name of [
		"GITLAB_TOKEN",
		"PACKAGE_FEED_USERNAME",
		"PACKAGE_FEED_TOKEN",
	]) {
		saved[name] = process.env[name];
		delete process.env[name];
	}
	process.env.GITLAB_TOKEN = "glpat-editor-user";
});
afterEach(async () => {
	vi.restoreAllMocks();
	service?.dispose();
	service = undefined;
	await app?.close();
	app = undefined;
	for (const [name, value] of Object.entries(saved))
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
});

/** Nothing about starting a task may open a dialog, picker or toast. */
function expectNoDialogs() {
	expect(ui.state.messages).toEqual([]);
	expect(ui.state.picks).toEqual([]);
	expect(ui.state.inputs).toEqual([]);
}

// A real control plane and git checkout per test: slow when the whole
// suite runs at once.
describe("/cloud in a chat", { timeout: 30_000 }, () => {
	it("starts a task straight away, as the user, naming the chat", async () => {
		const { secrets, jobs, memory } = await setup();
		const work = checkout();

		const started = await service?.startFromChat({
			objective: "refactor the parser",
			chatId: "chat-9",
			folder: work.path,
		});
		if (!started?.ok) throw new Error(JSON.stringify(started));
		expect(started.taskId).toMatch(/^[0-9a-f-]{36}$/);
		// Named for what it does (the checkout is on the trunk), not by its id.
		expect(started.branch).toBe("cloud/refactor-parser");
		expect(started.note).toContain("It works on cloud/refactor-parser.");
		expectNoDialogs();

		const data = secrets[0]?.stringData ?? {};
		expect(data.objective).toBe("refactor the parser");
		expect(data["git-token"]).toBe("glpat-editor-user");
		expect(data.env).toBeUndefined();
		// Commits will be the person's own, from their git configuration.
		const env = (
			(
				jobs[0] as {
					spec: {
						template: {
							spec: {
								containers: Array<{
									env: Array<{ name: string; value: string }>;
								}>;
							};
						};
					};
				}
			).spec.template.spec.containers[0]?.env ?? []
		).filter((entry) => entry.name.startsWith("HITCHQUILL_GIT_AUTHOR"));
		expect(Object.fromEntries(env.map((e) => [e.name, e.value]))).toEqual({
			HITCHQUILL_GIT_AUTHOR_NAME: "Ada Lovelace",
			HITCHQUILL_GIT_AUTHOR_EMAIL: "ada@example.com",
		});
		// This computer remembers what was asked, to title the list.
		const remembered = memory.get("hitchquill.cloudTasks.remembered") as Record<
			string,
			{ objective?: string; chatId?: string }
		>;
		expect(remembered[started.taskId]).toMatchObject({
			objective: "refactor the parser",
			chatId: "chat-9",
		});
		// The token is in the Secret and nowhere the chat or a log can see it.
		expect(JSON.stringify(started)).not.toContain("glpat-editor-user");
	});

	it("sends the person's HitchQuill memory, and says so; none when there is none", async () => {
		const { secrets } = await setup();
		const work = checkout();
		const none = await service?.startFromChat({
			objective: "x",
			folder: work.path,
		});
		expect(none?.ok && (none.note ?? "")).not.toContain("memory");
		expect(secrets[0]?.stringData?.memory).toBeUndefined();
		const memory =
			"My alias is jdoe. When a Jira ticket is mentioned, name branches {alias}-{ticket}-{brief}.";
		mkdirSync(join(testHome, ".hitchquill"));
		writeFileSync(join(testHome, ".hitchquill", "MEMORY.md"), `${memory}\n`);
		const started = await service?.startFromChat({
			objective: "PROJ-1234 fix it",
			folder: work.path,
		});
		if (!started?.ok) throw new Error(JSON.stringify(started));
		expect(secrets[1]?.stringData?.memory).toBe(memory);
		expect(started.note).toContain("Your HitchQuill memory goes with it.");
		// It talks about branches, so the banner does not promise hitchquill/<id>.
		expect(started.namedByMemory).toBe(true);
		expect(JSON.stringify(started)).not.toContain("My alias");
		// A memory that says nothing about branches promises nothing either.
		writeFileSync(
			join(testHome, ".hitchquill", "MEMORY.md"),
			"Keep MR descriptions short.\n",
		);
		const other = await service?.startFromChat({
			objective: "y",
			folder: work.path,
		});
		expect(other?.ok && other.namedByMemory).toBeUndefined();
	});

	it("shows the branch the task really has, once it has told the control plane", async () => {
		const context = await setup();
		const work = checkout();
		const started = await service?.startFromChat({
			objective: "x",
			folder: work.path,
		});
		if (!started?.ok) throw new Error("did not start");
		await service?.refresh();
		expect(service?.view().tasks[0]?.branch).toBe(started.branch);
		// The worker names the branch from the person's memory.
		const token = context.secrets.at(-1)?.stringData?.["worker-token"];
		const call = (path: string, payload: unknown) =>
			(app as FastifyInstance).inject({
				method: "POST",
				url: path,
				headers: { authorization: `Bearer ${token}` },
				payload: payload as never,
			});
		const id = started.taskId;
		await call("/v1/workers/register", {
			id: `worker-${id}`,
			labels: { os: "linux", arch: "x64", runtime: "kubernetes-job" },
			capacity: 1,
			publicKey: "pem",
		});
		await call(`/v1/agent-runs/${id}/claim`, {
			commandId: "c",
			workerId: `worker-${id}`,
			leaseSeconds: 60,
		});
		await call(`/v1/agent-runs/${id}/events`, {
			commandId: "named",
			type: "progress",
			payload: { branch: "jdoe-PROJ-1234-Fix-it" },
		});
		await service?.refresh();
		expect(service?.view().tasks[0]?.branch).toBe("jdoe-PROJ-1234-Fix-it");
		expect(service?.view().tasks[0]?.branchUrl).toContain(
			"jdoe-PROJ-1234-Fix-it",
		);
	});

	it("sends the MCP servers that can work from a pod, with their tokens, and says which stayed behind", async () => {
		const asked: string[] = [];
		const { secrets, logs } = await setup({
			mcp: async (folder) => {
				asked.push(folder);
				return {
					servers: [
						{
							id: "jira",
							url: "https://jira.example.test/mcp",
							transport: "streamable-http",
							token: "jira-token-for-the-pod",
							tokenHeader: "X-Api-Token",
						},
					],
					skipped: [
						{ id: "files", reason: "it runs a program on your computer" },
					],
				};
			},
		});
		const work = checkout();
		const started = await service?.startFromChat({
			objective: "x",
			folder: work.path,
		});
		if (!started?.ok) throw new Error(JSON.stringify(started));
		expect(asked).toEqual([work.path]);
		expect(JSON.parse(secrets[0]?.stringData?.mcp ?? "[]")).toEqual([
			{
				id: "jira",
				url: "https://jira.example.test/mcp",
				transport: "streamable-http",
				token: "jira-token-for-the-pod",
				tokenHeader: "X-Api-Token",
			},
		]);
		expect(started.note).toContain("MCP: jira goes with it.");
		expect(started.note).toContain(
			"Staying behind: files (it runs a program on your computer).",
		);
		// The token is in the Secret and nowhere the person or a log can see it.
		expect(JSON.stringify(started)).not.toContain("jira-token-for-the-pod");
		expect(logs.join("\n")).not.toContain("jira-token-for-the-pod");
		expect(logs.join("\n")).toContain("sending MCP servers jira");
	});

	it("starts without MCP servers when they cannot be read, or there are none", async () => {
		const failing = await setup({
			mcp: async () => {
				throw new Error("config unreadable");
			},
		});
		const work = checkout();
		const started = await service?.startFromChat({
			objective: "x",
			folder: work.path,
		});
		expect(started?.ok).toBe(true);
		expect(failing.secrets[0]?.stringData?.mcp).toBeUndefined();
		expect(failing.logs.join("\n")).toContain(
			"could not read your MCP servers",
		);
		service?.dispose();
		await app?.close();
		const none = await setup({
			mcp: async () => ({ servers: [], skipped: [] }),
		});
		await service?.startFromChat({ objective: "y", folder: work.path });
		expect(none.secrets[0]?.stringData?.mcp).toBeUndefined();
	});

	it("gives each task a Databricks sign-in of its own, never the editor's", async () => {
		const { secrets } = await setup();
		const work = checkout();
		for (const objective of ["one", "two"])
			expect(
				(await service?.startFromChat({ objective, folder: work.path }))?.ok,
			).toBe(true);
		// A browser sign-in per task, each with its own refresh token.
		expect(ui.state.signIns).toHaveLength(2);
		expect(
			secrets.map((secret) =>
				JSON.parse(secret.stringData?.["model-credential"] ?? "{}"),
			),
		).toEqual([
			{
				workspaceUrl: "https://dbc.example.test",
				refreshToken: "dbx-task-refresh-1",
				clientId: "databricks-cli",
			},
			{
				workspaceUrl: "https://dbc.example.test",
				refreshToken: "dbx-task-refresh-2",
				clientId: "databricks-cli",
			},
		]);
		// The editor's own sign-in is never read or replaced.
		expect(ui.state.commands.map((c) => c.id)).not.toContain(
			"hitchquill.signInDatabricks",
		);
		expectNoDialogs();
	});

	it("asks for the Databricks workspace when none is set", async () => {
		await setup();
		const work = checkout();
		delete ui.state.config["hitchquill.provider.databricksHost"];
		expect(
			await service?.startFromChat({ objective: "x", folder: work.path }),
		).toMatchObject({ ok: false, fix: "databricks-host" });
		expect(ui.state.signIns).toEqual([]);
	});

	it("picks the toolchain for a .NET repository without asking", async () => {
		const { jobs } = await setup();
		const work = checkout();
		writeFileSync(join(work.path, "App.csproj"), "<Project/>\n");
		git(work.path, "add", "-A");
		git(work.path, "commit", "-m", "csproj");
		work.push();
		const started = await service?.startFromChat({
			objective: "build the solution",
			folder: work.path,
		});
		expect(started?.ok).toBe(true);
		expectNoDialogs();
		const image = (
			jobs[0] as {
				spec: { template: { spec: { containers: Array<{ image: string }> } } };
			}
		).spec.template.spec.containers[0]?.image;
		expect(image).toBe("tools");
	});

	/** The base ref the control plane recorded for a task. */
	async function baseRefOf(taskId: string): Promise<string> {
		const response = await (app as FastifyInstance).inject({
			method: "GET",
			url: `/v1/remote-tasks/${taskId}`,
			headers: { authorization: `Bearer ${cliToken()}` },
		});
		return response.json().run.baseRef as string;
	}

	it("pushes uncommitted work to a branch of its own and starts from it, leaving the checkout alone", async () => {
		const { secrets } = await setup();
		const work = checkout();
		work.dirty();
		writeFileSync(join(work.path, "a.txt"), "one, edited\n");
		const before = git(work.path, "status", "--porcelain");
		const started = await service?.startFromChat({
			objective: "x",
			folder: work.path,
		});
		if (!started?.ok) throw new Error(JSON.stringify(started));
		expect(started.note).toMatch(
			/It starts from a snapshot of your work, pushed to cloud\/x-start \(2 uncommitted files included\)\./,
		);
		const branch = "cloud/x-start";
		// The task starts from exactly that commit, which holds the work.
		const commit = git(work.origin, "rev-parse", branch);
		expect(await baseRefOf(started.taskId)).toBe(commit);
		expect(git(work.origin, "show", `${branch}:src/wip.txt`)).toBe("wip");
		expect(git(work.origin, "show", `${branch}:a.txt`)).toBe("one, edited");
		expect(git(work.path, "status", "--porcelain")).toBe(before);
		expect(secrets).toHaveLength(1);
		expectNoDialogs();
	});

	it("pushes an unpushed commit and starts from it", async () => {
		const { secrets } = await setup();
		const work = checkout();
		work.unpushedCommit();
		const head = git(work.path, "rev-parse", "HEAD");
		const started = await service?.startFromChat({
			objective: "x",
			folder: work.path,
		});
		if (!started?.ok) throw new Error(JSON.stringify(started));
		expect(started.note).toMatch(/pushed to cloud\/x-start/);
		expect(started.note).not.toMatch(/uncommitted/);
		expect(await baseRefOf(started.taskId)).toBe(head);
		expect(secrets).toHaveLength(1);
		expectNoDialogs();
	});

	it("starts from a detached HEAD too", async () => {
		await setup();
		const work = checkout();
		work.unpushedCommit();
		git(work.path, "checkout", "--detach");
		const started = await service?.startFromChat({
			objective: "x",
			folder: work.path,
		});
		expect(started?.ok).toBe(true);
	});

	it("pushes nothing for a clean checkout that is already pushed", async () => {
		await setup();
		const work = checkout();
		const started = await service?.startFromChat({
			objective: "x",
			folder: work.path,
		});
		if (!started?.ok) throw new Error(JSON.stringify(started));
		expect(started.note).not.toMatch(/snapshot/);
		// No snapshot branch for work the remote already has.
		expect(git(work.origin, "for-each-ref", "refs/heads/hitchquill")).toBe("");
		expect(git(work.origin, "for-each-ref", "refs/heads/cloud")).toBe("");
		expect(await baseRefOf(started.taskId)).toBe(
			git(work.path, "rev-parse", "HEAD"),
		);
	});

	it("says which files it left out because they look like secrets", async () => {
		await setup();
		const work = checkout();
		writeFileSync(join(work.path, ".env"), "TOKEN=abc\n");
		writeFileSync(join(work.path, "fine.txt"), "fine\n");
		const started = await service?.startFromChat({
			objective: "x",
			folder: work.path,
		});
		if (!started?.ok) throw new Error(JSON.stringify(started));
		expect(started.note).toMatch(/Left out: \.env \(they look like secrets/);
		const branch = "cloud/x-start";
		const files = git(work.origin, "ls-tree", "-r", "--name-only", branch);
		expect(files).toContain("fine.txt");
		expect(files).not.toContain(".env");
	});

	it("says why when the push fails, and starts nothing", async () => {
		const { secrets } = await setup();
		const work = checkout();
		work.dirty();
		git(
			work.path,
			"config",
			`url.${work.origin}/nowhere.pushInsteadOf`,
			"https://gitlab.example/g/p.git",
		);
		git(work.path, "config", "--unset-all", `url.${work.origin}.pushInsteadOf`);
		const result = await service?.startFromChat({
			objective: "x",
			folder: work.path,
		});
		expect(result).toMatchObject({ ok: false, fix: "retry" });
		expect(result?.ok === false && result.message).toMatch(
			/Your work could not be pushed for the cloud task to start from: git could not push to origin/,
		);
		expect(secrets).toHaveLength(0);
		// No Databricks sign-in or task was wasted on it either way.
		expectNoDialogs();
	});

	it("offers to run the GitLab sign-in when there is none", async () => {
		const { secrets } = await setup();
		delete process.env.GITLAB_TOKEN;
		const work = checkout();
		// glab on this machine may have a token for some hosts, but not this one.
		const result = await service?.startFromChat({
			objective: "x",
			folder: work.path,
		});
		expect(result).toMatchObject({
			ok: false,
			fix: "run-command",
			command: "glab auth login --hostname gitlab.example",
			label: "Sign In to GitLab",
		});
		expect(secrets).toHaveLength(0);
		expectNoDialogs();
	});

	it("needs something to do, and a folder", async () => {
		await setup();
		expect(await service?.startFromChat({ objective: "  " })).toMatchObject({
			ok: false,
			message: expect.stringMatching(/after \/cloud/),
		});
		ui.state.folders = [];
		expect(await service?.startFromChat({ objective: "x" })).toMatchObject({
			ok: false,
			message: expect.stringMatching(/Open a folder first/),
		});
		expectNoDialogs();
	});
});

// A real control plane and git checkout per test: slow when the whole
// suite runs at once.
describe("signed out, and servers that have not switched it on", {
	timeout: 30_000,
}, () => {
	it("offers a sign-in fix when signed out", async () => {
		await setup({ token: null });
		expect(await service?.startFromChat({ objective: "x" })).toMatchObject({
			ok: false,
			fix: "sign-in",
		});
		await service?.refresh();
		expect(service?.view().state).toBe("signed-out");
	});

	it("says so plainly when the server has not enabled cloud tasks", async () => {
		await setup({ launcher: false });
		const work = checkout();
		const result = await service?.startFromChat({
			objective: "x",
			folder: work.path,
		});
		expect(result?.ok === false && result.message).toMatch(
			/not switched on for this HitchQuill server/,
		);
		await service?.refresh();
		expect(service?.view()).toMatchObject({ state: "unavailable" });
	});

	it("offers a sign-in fix when the sign-in is from before cloud tasks", async () => {
		const old = `hitchquill-cli.${new OidcAuth(authOptions).sealValue(
			{
				claims: {
					iss: authOptions.issuer,
					aud: authOptions.audience,
					sub: "ada",
					tid: "tenant-1",
				},
				scopes: ["artifacts", "catalog", "usage"],
				issuedAt: Date.now(),
				expiresAt: Date.now() + 3_600_000,
			},
			"cli-token",
		)}`;
		await setup({ token: old });
		const work = checkout();
		expect(
			await service?.startFromChat({ objective: "x", folder: work.path }),
		).toMatchObject({ ok: false, fix: "sign-in" });
	});
});

// A real control plane and git checkout per test: slow when the whole
// suite runs at once.
describe("the Review panel's Cloud tab", { timeout: 30_000 }, () => {
	async function startOne() {
		const context = await setup();
		const work = checkout();
		const started = await service?.startFromChat({
			objective: "watch me",
			chatId: "chat-1",
			folder: work.path,
		});
		if (!started?.ok) throw new Error("did not start");
		return { ...context, started };
	}
	/** What the pod's worker does to finish a run. */
	async function finish(
		context: { secrets: Secret[] },
		id: string,
		type: "completed" | "failed" | "cancelled",
		payload: Record<string, unknown> = {},
	) {
		const token = context.secrets.at(-1)?.stringData?.["worker-token"];
		const call = (url: string, body: unknown) =>
			(app as FastifyInstance).inject({
				method: "POST",
				url,
				headers: { authorization: `Bearer ${token}` },
				payload: body as never,
			});
		await call("/v1/workers/register", {
			id: `worker-${id}`,
			labels: { os: "linux", arch: "x64", runtime: "kubernetes-job" },
			capacity: 1,
			publicKey: "pem",
		});
		await call(`/v1/agent-runs/${id}/claim`, {
			commandId: "c",
			workerId: `worker-${id}`,
			leaseSeconds: 60,
		});
		await call(`/v1/agent-runs/${id}/events`, {
			commandId: "done",
			type,
			payload,
		});
	}

	it("lists the task with its title, chat, branch and link", async () => {
		const { started } = await startOne();
		await service?.refresh();
		const view = service?.view();
		expect(view?.state).toBe("ready");
		expect(view?.tasks[0]).toMatchObject({
			id: started.taskId,
			title: "watch me",
			live: true,
			state: "running",
			label: "Starting",
			fromChat: "chat-1",
			branch: started.branch,
			branchUrl: "https://gitlab.example/g/p/-/tree/cloud/watch-me",
			cancelling: false,
		});
	});

	it("shows a status bar count while a task runs, and hides it after", async () => {
		const context = await startOne();
		await service?.refresh();
		const item = ui.state.items.at(-1);
		expect(item?.shown).toBe(true);
		expect(item?.text).toBe("$(cloud) 1");
		expect(item?.command).toBe("hitchquill.cloudTask.show");
		await finish(context, context.started.taskId, "completed", { branch: "x" });
		await service?.refresh();
		expect(item?.shown).toBe(false);
		expect(service?.view().tasks[0]).toMatchObject({
			live: false,
			state: "done",
			label: "Done",
		});
	});

	it("cancels from the panel, which asked inline first", async () => {
		const { started } = await startOne();
		await service?.refresh();
		await service?.act({ type: "cloudCancel", id: started.taskId });
		expectNoDialogs();
		expect(service?.view().tasks[0]?.status).toBe("cancelled");
	});

	it("copies and opens the branch", async () => {
		const { started } = await startOne();
		await service?.refresh();
		await service?.act({ type: "cloudCopyBranch", id: started.taskId });
		expect(ui.state.clipboard).toBe(started.branch);
		await service?.act({ type: "cloudOpenBranch", id: started.taskId });
		expect(ui.state.opened).toEqual([
			"https://gitlab.example/g/p/-/tree/cloud/watch-me",
		]);
	});

	it("reads a finished task's activity when it is opened", async () => {
		const context = await startOne();
		await finish(context, context.started.taskId, "failed", {
			error: "the task used up its token budget",
		});
		await service?.refresh();
		await service?.act({ type: "cloudActivity", id: context.started.taskId });
		await vi.waitFor(() =>
			expect(
				service?.view().tasks[0]?.activity.map((line) => line.text),
			).toContain("Failed: the task used up its token budget"),
		);
	});

	it("offers a terminal on a running task, and opens it in an editor terminal", async () => {
		const { started } = await startOne();
		await service?.refresh();
		expect(service?.view().tasks[0]?.terminal).toBe(true);
		await service?.act({ type: "cloudTerminal", id: started.taskId });
		const terminal = ui.state.terminals[0];
		expect(terminal?.name).toBe("Cloud: watch me");
		expect(terminal?.shown).toBe(true);
		const written: string[] = [];
		terminal?.pty.onDidWrite((text) => written.push(text));
		terminal?.pty.open({ columns: 80, rows: 24 });
		expect(written[0]).toContain("A shell on the cloud task's pod");
		// This control plane has no cluster to open it on, and says so.
		await vi.waitFor(() =>
			expect(written.join("")).toMatch(/Press any key to close/),
		);
		expectNoDialogs();
	});

	it("offers no terminal on a task the person cancelled", async () => {
		const context = await startOne();
		await finish(context, context.started.taskId, "cancelled");
		await service?.refresh();
		expect(service?.view().tasks[0]?.terminal).toBe(false);
	});

	it("announces a finished task once, in the status bar, in the default style", async () => {
		const context = await startOne();
		await finish(context, context.started.taskId, "completed", {
			branch: context.started.branch,
		});
		await service?.refresh();
		await service?.refresh();
		// The window is in front: a short status bar message, once, and no toast.
		const said = ui.state.statusMessages.filter((m) => m.includes("is done"));
		expect(said).toHaveLength(1);
		expect(said[0]).toContain(context.started.branch);
		expect(ui.state.messages.filter((m) => m.text.includes("is done"))).toEqual(
			[],
		);
	});

	it("announces a finished task that opened a merge request as a pop-up with the button, even in the default style", async () => {
		const context = await startOne();
		const link = "https://gitlab.example/g/p/-/merge_requests/9";
		answer('Cloud task "watch me" is done', "Open merge request");
		await finish(context, context.started.taskId, "completed", {
			branch: context.started.branch,
			mergeRequestUrl: link,
		});
		await service?.refresh();
		await service?.refresh();
		// The window is in front, but a status bar message has no button, so it
		// is a pop-up, once, with the merge request one click away.
		const done = ui.state.messages.filter((m) => m.text.includes("is done"));
		expect(done).toHaveLength(1);
		expect(done[0]?.buttons).toEqual(["Show in Review", "Open merge request"]);
		await vi.waitFor(() => expect(ui.state.opened).toContain(link));
	});

	it("keeps the merge request pop-up quiet when finished-task notifications are off", async () => {
		ui.state.config["hitchquill.notifications.onFinished"] = false;
		const context = await startOne();
		await finish(context, context.started.taskId, "completed", {
			branch: context.started.branch,
			mergeRequestUrl: "https://gitlab.example/g/p/-/merge_requests/9",
		});
		await service?.refresh();
		expect(ui.state.messages).toEqual([]);
		expect(ui.state.statusMessages).toEqual([]);
	});

	it("announces a finished task once as a pop-up, pointing at Review, when pop-ups are chosen", async () => {
		ui.state.config["hitchquill.notifications.style"] = "popups";
		const context = await startOne();
		answer('Cloud task "watch me" is done', "Show in Review");
		let shown = 0;
		if (service) service.showPanel = () => shown++;
		await finish(context, context.started.taskId, "completed", {
			branch: context.started.branch,
		});
		await service?.refresh();
		const done = ui.state.messages.filter((m) => m.text.includes("is done"));
		expect(done).toHaveLength(1);
		expect(done[0]?.text).toContain(context.started.branch);
		expect(done[0]?.buttons).toEqual(["Show in Review"]);
		await vi.waitFor(() => expect(shown).toBe(1));
		await service?.refresh();
		expect(
			ui.state.messages.filter((m) => m.text.includes("is done")),
		).toHaveLength(1);
	});

	it("says nothing about a task the person cancelled themselves", async () => {
		const context = await startOne();
		await finish(context, context.started.taskId, "cancelled");
		ui.state.messages.length = 0;
		ui.state.statusMessages.length = 0;
		await service?.refresh();
		expect(ui.state.messages).toEqual([]);
		expect(ui.state.statusMessages).toEqual([]);
	});

	it("says nothing when the person switched finished-task notifications off", async () => {
		ui.state.config["hitchquill.notifications.onFinished"] = false;
		const context = await startOne();
		await finish(context, context.started.taskId, "completed", {
			branch: context.started.branch,
		});
		await service?.refresh();
		expect(ui.state.statusMessages).toEqual([]);
		expect(ui.state.messages).toEqual([]);
	});
});

describe("running a fix in a terminal", () => {
	it("runs it where it can be seen and reports its exit code", async () => {
		ui.state.shell = { integration: "ready", exitCode: 0 };
		const code = await runInTerminal("glab auth login --hostname h", {
			name: "HitchQuill: cloud task",
			cwd: "/work",
		});
		expect(code).toBe(0);
		const terminal = ui.state.terminals[0];
		expect(terminal).toMatchObject({
			name: "HitchQuill: cloud task",
			cwd: "/work",
			shown: true,
			executed: ["glab auth login --hostname h"],
		});
		ui.state.shell.exitCode = 1;
		expect(await runInTerminal("git push", { name: "t" })).toBe(1);
	});

	it("waits for the shell to start reporting, then runs it", async () => {
		ui.state.shell = { integration: "late", exitCode: 0 };
		expect(await runInTerminal("git push", { name: "t" })).toBe(0);
		expect(ui.state.terminals[0]?.executed).toEqual(["git push"]);
	});

	it("types it into the terminal when the shell cannot report back", async () => {
		ui.state.shell = { integration: "none", exitCode: 0 };
		vi.useFakeTimers();
		try {
			const running = runInTerminal("git push", { name: "t" });
			await vi.advanceTimersByTimeAsync(5_000);
			expect(await running).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
		expect(ui.state.terminals[0]?.sent).toEqual(["git push"]);
	});
});

describe("a business window", () => {
	it("neither asks the server about tasks, nor shows any, nor starts one", async () => {
		const { secrets } = await setup();
		const { setEdition } = await import(
			"../../hitchquill-code/extension/src/edition.js"
		);
		const requests: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			requests.push(String(input instanceof Request ? input.url : input));
			return realFetch(input, init);
		});
		setEdition("business");
		try {
			await service?.refresh();
			expect(
				requests.filter((url) => url.includes("/v1/remote-tasks")),
			).toEqual([]);
			expect(service?.view().tasks).toEqual([]);
			expect(ui.state.items.at(-1)?.shown ?? false).toBe(false);
			const work = checkout();
			expect(
				await service?.startFromChat({ objective: "x", folder: work.path }),
			).toMatchObject({
				ok: false,
				message: "Cloud tasks are available to developers.",
			});
			expect(secrets).toHaveLength(0);
			expect(ui.state.signIns).toEqual([]);
		} finally {
			setEdition("developer");
		}
		// Back in a developer window it asks again.
		await service?.refresh();
		expect(requests.some((url) => url.includes("/v1/remote-tasks"))).toBe(true);
	});
});

describe("helpers", () => {
	it("chooses a profile from the repository's toolchain", () => {
		const profiles = [
			{ name: "default", description: "git and Node" },
			{ name: "toolchain", description: ".NET 8, Node 22, Python 3, git" },
		];
		expect(chooseProfile(undefined, profiles)).toBeUndefined();
		expect(chooseProfile(".NET", profiles)).toBe("toolchain");
		expect(chooseProfile(".NET and Python", profiles)).toBe("toolchain");
		expect(chooseProfile(".NET", [{ name: "default" }])).toBeUndefined();
	});

	it("accepts only the panel's own actions", () => {
		expect(parseCloudAction({ type: "cloudCancel", id: "abc-1" })).toEqual({
			type: "cloudCancel",
			id: "abc-1",
		});
		expect(parseCloudAction({ type: "cloudCancel" })).toBeUndefined();
		expect(
			parseCloudAction({ type: "cloudCancel", id: "../../x" }),
		).toBeUndefined();
		expect(parseCloudAction({ type: "openDiff", path: "a" })).toBeUndefined();
		expect(parseCloudAction({ type: "cloudTerminal", id: "abc-1" })).toEqual({
			type: "cloudTerminal",
			id: "abc-1",
		});
		expect(parseCloudAction({ type: "cloudSignIn" })).toEqual({
			type: "cloudSignIn",
		});
	});
});
