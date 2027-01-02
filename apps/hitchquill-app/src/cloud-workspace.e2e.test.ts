import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync } from "node:fs";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { moveChatSession } from "@shell/chatFolders";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Cloud workspaces, end to end (docs/design/cloud-workspace.md): the real
// control plane with workspaces on and a Kubernetes API that only remembers;
// the headless host in workspace mode, signed in with the token the server
// put in the pod's Secret, with a real daemon; a computer's headless host
// beside it; and the page's own transport and router (page/src/hosts.js) as
// a browser tab runs them. A chat starts on the computer and continues in
// the cloud.

const here = import.meta.dirname;
const controlPlane = resolve(here, "../../control-plane/src/app.ts");
const transportPath = resolve(here, "../page/src/web/transport.js");
const hostsPath = resolve(here, "../page/src/hosts.js");
// The daemon the hosts start, as `pnpm build` makes it (CI builds first).
const daemonEntry = resolve(here, "../dist/hitchquill-agent.js");

const ISSUER = "https://identity.example.test";
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = keys.publicKey.export({ format: "jwk" });
const authOptions = {
	issuer: ISSUER,
	audience: "hitchquill-control-plane",
	tenantId: "tenant-1",
	clientId: "client-1",
	redirectUri: "https://hitchquill.example.test/auth/callback",
	cookieKey: Buffer.alloc(32, 9).toString("base64"),
	fetch: (async (input: string | URL | Request) =>
		String(input).endsWith("openid-configuration")
			? new Response(
					JSON.stringify({
						issuer: ISSUER,
						authorization_endpoint: `${ISSUER}/authorize`,
						token_endpoint: `${ISSUER}/token`,
						jwks_uri: `${ISSUER}/keys`,
					}),
				)
			: new Response(
					JSON.stringify({ keys: [{ ...jwk, kid: "test-key", alg: "RS256" }] }),
				)) as typeof fetch,
};

function jwt(sub: string): string {
	const encoded = (value: unknown) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	const header = encoded({ alg: "RS256", kid: "test-key" });
	const payload = encoded({
		iss: ISSUER,
		aud: "hitchquill-control-plane",
		exp: Math.floor(Date.now() / 1_000) + 600,
		sub,
		tid: "tenant-1",
		preferred_username: `${sub}@example.test`,
	});
	const signature = sign(
		"RSA-SHA256",
		Buffer.from(`${header}.${payload}`),
		keys.privateKey,
	).toString("base64url");
	return `${header}.${payload}.${signature}`;
}

async function freePort(): Promise<number> {
	return new Promise((done) => {
		const server = createServer();
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as { port: number };
			server.close(() => done(port));
		});
	});
}

const wait = async (ready: () => boolean | Promise<boolean>, ms = 10_000) => {
	const until = Date.now() + ms;
	while (!(await ready())) {
		if (Date.now() > until) throw new Error("timed out");
		await new Promise((done) => setTimeout(done, 20));
	}
};

const realFetch = globalThis.fetch;
let app: { close(): Promise<void>; listen(o: object): Promise<string> };
let base = "";
/** The Secrets the server made: the pod's token is in the last one. */
const secrets: Array<{ stringData?: Record<string, string> }> = [];
const jobs = new Map<string, unknown>();

/** What the gateway does for a signed-in browser: /api/x goes to the
 * control plane as /x, with the person's token. */
function gatewayFetch(sub: string): typeof fetch {
	return (async (input: string | URL | Request, init: RequestInit = {}) => {
		const path = String(input);
		if (!path.startsWith("/api/")) return realFetch(input, init);
		return realFetch(`http://${base}${path.slice("/api".length)}`, {
			...init,
			headers: {
				...(init.headers as Record<string, string>),
				authorization: `Bearer ${jwt(sub)}`,
			},
		});
	}) as typeof fetch;
}

function gatewaySocket(url: string, protocols: string[]): WebSocket {
	return new WebSocket(url.replace("/api/v1/", "/v1/"), {
		protocols,
		headers: { origin: `http://${base}` },
	} as unknown as string[]);
}

beforeAll(async () => {
	if (!existsSync(daemonEntry))
		throw new Error(
			"Build the app first (pnpm build): this test runs the real daemon",
		);
	process.env.NODE_ENV = "test";
	// Chat copies and Library items are sealed with this.
	process.env.HITCHQUILL_SECRET_KEYS = `e2e:${Buffer.alloc(32, 7).toString("base64")}`;
	const { createApp } = await import(/* @vite-ignore */ controlPlane);
	const { InMemoryOperationalRepository } = await import(
		/* @vite-ignore */ resolve(
			here,
			"../../control-plane/src/operational-store.ts",
		)
	);
	const { InMemoryWorkspaceStore } = await import(
		/* @vite-ignore */ resolve(here, "../../control-plane/src/workspaces.ts")
	);
	const port = await freePort();
	base = `127.0.0.1:${port}`;
	app = createApp({
		authOptions,
		operationalRepository: new InMemoryOperationalRepository(),
		logStream: { write: () => undefined },
		publicBaseUrl: "https://hitchquill.example.test",
		workspaces: {
			config: {
				enabled: true,
				users: [],
				namespace: "hq",
				image: "image",
				apiUrl: `http://${base}`,
				serviceAccountName: "hitchquill-worker",
				gitHosts: ["git.example.test"],
				modelProxy: false,
				maxRunning: 20,
				storage: "10Gi",
				idleMinutes: 30,
				maxHours: 12,
				cpuRequest: "500m",
				cpuLimit: "2",
				memoryRequest: "2Gi",
				memoryLimit: "6Gi",
			},
			store: new InMemoryWorkspaceStore(),
			kube: {
				async createSecret(_namespace: string, body: any) {
					secrets.push(body);
				},
				async createJob(_namespace: string, body: any) {
					jobs.set(body.metadata.name, body);
					return { uid: `uid-${body.metadata.name}` };
				},
				async getJob(_namespace: string, name: string) {
					return jobs.has(name)
						? {
								uid: `uid-${name}`,
								labels: {},
								active: 1,
								succeeded: 0,
								failed: 0,
							}
						: undefined;
				},
				async patchSecret() {},
				async deleteJob(_namespace: string, name: string) {
					jobs.delete(name);
				},
				async deleteSecret() {},
				async createPersistentVolumeClaim() {},
				async findRunningPod() {
					return undefined;
				},
				async podFailure() {
					return undefined;
				},
			},
		},
	});
	await app.listen({ port, host: "127.0.0.1" });
}, 30_000);

afterAll(async () => {
	globalThis.fetch = realFetch;
	await app?.close();
});

/** The page's transport and router, as a tab of `sub` has them. */
async function tab(sub = "alice") {
	const g = globalThis as Record<string, unknown>;
	g.window = globalThis;
	g.location = { origin: `http://${base}`, reload: () => undefined };
	g.fetch = gatewayFetch(sub);
	const transport = await import(/* @vite-ignore */ transportPath);
	const hosts = await import(/* @vite-ignore */ hostsPath);
	return { ...transport, ...hosts } as any;
}

/** Stops every daemon registered under a state home and waits for it to go:
 * they are detached, so they would outlive the tests. */
async function stopDaemons(stateHome: string) {
	const { readDaemonRegistry, stopDaemonProcess } = await import(
		"@hitchquill/client"
	);
	const dir = resolve(stateHome, ".hitchquill", "daemon");
	const names = await readdir(dir).catch(() => [] as string[]);
	await Promise.all(
		names
			.filter((name) => name.endsWith(".json"))
			.map(async (name) => {
				const entry = await readDaemonRegistry(resolve(dir, name)).catch(
					() => undefined,
				);
				if (entry?.pid) await stopDaemonProcess(entry.pid);
			}),
	);
}

/** A Line as a router host. */
const lineHost = (
	id: string,
	name: string,
	environment: string,
	line: any,
) => ({
	id,
	name,
	environment,
	bridge: {
		request: (message: Record<string, unknown>) => line.request(message),
		onEvent: (listener: (message: unknown) => void) => {
			line.events.add(listener);
			return () => line.events.delete(listener);
		},
	},
});

describe("cloud workspaces, end to end", () => {
	it("starts the person's workspace, runs its chats there, and takes a computer's chat over", async () => {
		const { startHeadless } = await import("./headless.js");
		const { api, listComputers, Line, Hosts, moveChat } = await tab();
		const stops: Array<() => Promise<unknown> | unknown> = [];
		const stateHomes: string[] = [];
		const disks: string[] = [];
		try {
			// The browser asks for the workspace; the server makes its pod.
			expect(await api("/v1/web/workspace")).toMatchObject({ enabled: true });
			const started = await api("/v1/web/workspace/start", { method: "POST" });
			expect(started.workspace.state).toBe("starting");
			const token = secrets.at(-1)?.stringData?.["workspace-token"];
			expect(token).toMatch(/^hitchquill-ws\./);
			const job = [...jobs.values()].at(-1) as any;
			const podEnv = Object.fromEntries(
				job.spec.template.spec.containers[0].env
					.filter((entry: any) => "value" in entry)
					.map((entry: any) => [entry.name, entry.value]),
			);

			// The pod: the headless host in workspace mode, as the Job runs it.
			const disk = await mkdtemp(resolve(tmpdir(), "hq-workspace-"));
			disks.push(disk);
			stateHomes.push(resolve(disk, "home"));
			await mkdir(resolve(disk, "run"), { recursive: true });
			const tokenFile = resolve(disk, "run", "workspace-token");
			await writeFile(tokenFile, String(token), { mode: 0o600 });
			const cloud = await startHeadless({
				env: {
					...podEnv,
					HITCHQUILL_API_TOKEN_FILE: tokenFile,
					HITCHQUILL_HEADLESS_DIR: resolve(disk, "home/.hitchquill/headless"),
					HITCHQUILL_APP_FOLDER: resolve(disk, "Personal"),
					HOME: resolve(disk, "home"),
					// Its daemons register there, not in the home of whoever runs this.
					HITCHQUILL_STATE_HOME: resolve(disk, "home"),
					HITCHQUILL_PROVIDER: "fake",
					HITCHQUILL_SKIP_DEFAULT_CONFIG: "1",
					PATH: process.env.PATH,
				},
				argv: ["--workspace"],
				daemonEntry,
				log: () => {},
			});
			stops.push(() => cloud.remote.set(false));
			stops.push(() => cloud.stop());

			// A computer of the same person, with the relay on, and its memory.
			const mac = resolve(await mkdtemp(resolve(tmpdir(), "hq-mac-")));
			disks.push(mac);
			stateHomes.push(resolve(mac, ".hitchquill"));
			await mkdir(resolve(mac, ".hitchquill"), { recursive: true });
			await writeFile(
				resolve(mac, ".hitchquill", "MEMORY.md"),
				"- Release notes go in CHANGELOG.md\n",
			);
			// A repository on the Mac too, cloned from a Git host.
			const repo = resolve(mac, "code", "atlas");
			await mkdir(repo, { recursive: true });
			execFileSync("git", ["init", "-q", repo]);
			execFileSync("git", [
				"-C",
				repo,
				"remote",
				"add",
				"origin",
				"https://git.example.test/team/misc/Atlas.git",
			]);
			const logged: string[] = [];
			const computer = await startHeadless({
				env: {
					HITCHQUILL_ARTIFACT_SERVER_URL: `http://${base}`,
					HITCHQUILL_API_TOKEN: jwt("alice"),
					HITCHQUILL_HEADLESS_DIR: resolve(mac, ".headless"),
					HITCHQUILL_APP_FOLDER: mac,
					HOME: mac,
					HITCHQUILL_STATE_HOME: resolve(mac, ".hitchquill"),
					HITCHQUILL_PROVIDER: "fake",
					HITCHQUILL_SKIP_DEFAULT_CONFIG: "1",
					PATH: process.env.PATH,
				},
				argv: ["--name", "Studio Mac", "--folder", repo],
				daemonEntry,
				log: (message) => {
					logged.push(message);
				},
			});
			stops.push(() => computer.remote.set(false));
			stops.push(() => computer.stop());

			// Both come online; the workspace is listed as the cloud.
			let found: any[] = [];
			await wait(async () => {
				found = (await listComputers()).computers;
				return (
					found.some((item) => item.kind === "cloud" && item.online) &&
					found.some((item) => item.name === "Studio Mac" && item.online)
				);
			});
			const cloudRow = found.find((item) => item.kind === "cloud");
			const macRow = found.find((item) => item.name === "Studio Mac");
			expect(cloudRow).toMatchObject({ name: "Cloud" });
			expect(macRow).toMatchObject({ kind: "computer" });

			// The workspace lets its owner's tab in with no code.
			const cloudLine = new Line(cloudRow, { socket: gatewaySocket });
			stops.push(() => cloudLine.stop());
			void cloudLine.open();
			expect(await cloudLine.request({ kind: "remote.pairing" })).toMatchObject(
				{ paired: true },
			);
			// The computer still asks for its code.
			const macLine = new Line(macRow, { socket: gatewaySocket });
			stops.push(() => macLine.stop());
			void macLine.open();
			expect(await macLine.request({ kind: "remote.pairing" })).toMatchObject({
				paired: false,
			});
			const code = /(\d{6})$/.exec(
				logged.find((message) => message.includes("type this code")) ?? "",
			)?.[1];
			await macLine.request({ kind: "remote.pair", code });

			// One router, as web/boot.js builds it: cloud first, then the Mac.
			const hosts = new Hosts();
			hosts.add(lineHost("cloud", "Cloud", "cloud", cloudLine));
			hosts.add(lineHost(macRow.computerId, "Studio Mac", "computer", macLine));
			expect(await hosts.request({ kind: "app.info" })).toMatchObject({
				environment: "cloud",
			});

			// A chat on the Mac, listed beside the workspace's own.
			const made = await hosts.request({
				kind: "chat.create",
				host: macRow.computerId,
				folder: mac,
				title: "Plan the release",
			});
			const inCloud = await hosts.request({
				kind: "chat.create",
				host: "cloud",
				title: "Cloud notes",
			});
			const sidebar = await hosts.request({ kind: "workspace.list" });
			const titles = sidebar.chats.map((chat: any) => [chat.title, chat.host]);
			expect(titles).toContainEqual(["Plan the release", macRow.computerId]);
			expect(titles).toContainEqual(["Cloud notes", "cloud"]);
			expect(
				sidebar.cities.find((city: any) => city.host === macRow.computerId),
			).toMatchObject({
				environment: "computer",
				environmentName: "Studio Mac",
			});
			expect(inCloud.id ?? inCloud.sessionId).toBeTruthy();

			// Continue in Cloud: the chat moves, and the Mac's copy stops.
			const moved = await moveChat(
				hosts,
				{ folder: mac, sessionId: made.id },
				"cloud",
			);
			expect(moved.host).toBe("cloud");
			const after = await hosts.request({ kind: "workspace.list" });
			expect(
				after.chats.find((chat: any) => chat.sessionId === moved.sessionId),
			).toMatchObject({ title: "Plan the release", host: "cloud" });
			expect(
				after.chats.find((chat: any) => chat.sessionId === made.id),
			).toMatchObject({
				movedTo: { name: "Cloud", sessionId: moved.sessionId },
			});
			await expect(
				hosts.request({
					kind: "chat.send",
					folder: mac,
					sessionId: made.id,
					prompt: "still here?",
				}),
			).rejects.toThrow(/continues in Cloud/);

			// The Mac's chats are its own: no copy of them goes to the server.
			const kept = await hosts.request({
				kind: "chat.create",
				host: macRow.computerId,
				folder: mac,
				title: "Offline notes",
			});
			// Filed in a sidebar folder on the Mac: the browser files it too.
			const filing = await macLine.request({
				kind: "workspace.createFolder",
				city: "personal",
				name: "Scheduled tasks",
			});
			const nightly = await macLine.request({
				kind: "workspace.createFolder",
				city: "personal",
				name: "Nightly",
				parentId: filing.folder.id,
			});
			await macLine.request({
				kind: "workspace.moveChats",
				city: "personal",
				sessionIds: [kept.id],
				folderId: nightly.folder.id,
			});
			await hosts.request({
				kind: "chat.send",
				folder: mac,
				sessionId: kept.id,
				prompt: "Write down the plan",
			});
			// One of the person's own servers, and a team connector switched on.
			const macMcp = resolve(mac, ".hitchquill", ".hitchquill", "mcp.json");
			await mkdir(dirname(macMcp), { recursive: true });
			await writeFile(
				macMcp,
				JSON.stringify({
					mcpServers: { docs: { url: "https://docs.example.test/mcp" } },
				}),
			);
			await computer.context.settings.set("connectors.enabled", ["team-jira"]);
			await macLine.request({ kind: "library.syncNow" });
			// Its Library reached the server too (sign-ins never do).
			await wait(async () =>
				(await api("/v1/library-items")).items.some(
					(item: any) =>
						item.kind === "memory" &&
						item.name === "MEMORY.md" &&
						String(item.content).includes("CHANGELOG"),
				),
			);

			// The person's cloud tasks show in Scheduled in the browser too, as
			// they do in the app: the server is asked for them (this test server
			// runs none, and says so), not left out as if there were no server.
			const scheduled = await cloudLine.request({ kind: "scheduled.snapshot" });
			expect(scheduled.cloudUnavailable).toBe(
				"This HitchQuill server does not run cloud tasks.",
			);

			// The workspace takes the Mac's memory from the server...
			const cloudMemory = resolve(disk, "home", ".hitchquill", "MEMORY.md");
			expect(
				await cloudLine.request({ kind: "library.syncNow" }),
			).toMatchObject({ on: true });
			expect(await readFile(cloudMemory, "utf8")).toContain("CHANGELOG");
			// The person's own server, which the workspace's daemon is given
			// (not left on "Connecting…"). Which of the team's connectors are
			// on is each place's own: the Mac's switch leaves the workspace's.
			expect(
				cloud.context.settings.get<string[]>("connectors.enabled") ?? [],
			).not.toContain("team-jira");
			await wait(async () =>
				(await (await cloud.context.client(undefined)).listMcp()).some(
					(server) => server.id === "docs",
				),
			);
			// ...and a change made in the workspace reaches the Mac the same way.
			await writeFile(
				cloudMemory,
				"- Release notes go in CHANGELOG.md\n- Tag releases vX.Y.Z\n",
			);
			await cloudLine.request({ kind: "library.syncNow" });
			await macLine.request({ kind: "library.syncNow" });
			expect(
				await readFile(resolve(mac, ".hitchquill", "MEMORY.md"), "utf8"),
			).toContain("Tag releases");

			// ...and the turn reaches the store in the background, whole.
			const recordOf = async () =>
				(await api("/v1/sync")).records.find(
					(record: any) => record.kind === "chat" && record.id === kept.id,
				);
			// The turn is over on the Mac first: a copy sent before its answer is
			// written has only the question.
			await wait(async () => {
				const view = await macLine.request({
					kind: "chat.open",
					folder: mac,
					sessionId: kept.id,
				});
				return JSON.stringify(view.messages).includes(
					"Echo: Write down the plan",
				);
			});
			// Then the copy that has it, and not one from a pass under way.
			await wait(async () => {
				await macLine.request({ kind: "chatCopies.syncNow" });
				const list = await macLine.request({
					kind: "workspace.list",
					fresh: true,
				});
				const here = list.chats.find((chat: any) => chat.id === kept.id);
				const body = (await recordOf())?.body;
				return (
					body?.title === "Offline notes" && body.updatedAt === here?.updatedAt
				);
			});
			expect((await recordOf()).by).toBe(macRow.computerId);
			const sent = (await recordOf()).body;
			expect(sent).toMatchObject({ project: "personal" });

			// The browser has the chat from the store, without the Mac, under
			// the same id and in the same sidebar folder.
			await cloudLine.request({ kind: "chatCopies.syncNow" });
			const cloudList = await cloudLine.request({
				kind: "workspace.list",
				fresh: true,
			});
			const linked = cloudList.chats.find((chat: any) => chat.id === kept.id);
			expect(linked).toMatchObject({ title: "Offline notes" });
			// It keeps the time it was last used on the Mac.
			expect(linked.updatedAt).toBe(sent.updatedAt);
			const filedIn = cloudList.folders.find(
				(folder: any) => folder.id === linked.folderId,
			);
			expect(filedIn?.name).toBe("Nightly");
			expect(filedIn.id).toBe(nightly.folder.id);
			expect(
				cloudList.folders.find((folder: any) => folder.id === filedIn.parentId)
					?.name,
			).toBe("Scheduled tasks");
			const seen = await cloudLine.request({
				kind: "chat.open",
				folder: linked.folder,
				sessionId: linked.id,
			});
			expect(JSON.stringify(seen.messages)).toContain("Write down the plan");
			// Every step as it showed on the Mac, not a summary.
			const macView = await macLine.request({
				kind: "chat.open",
				folder: mac,
				sessionId: kept.id,
			});
			expect(seen.messages).toEqual(macView.messages);

			// A turn in the browser runs in the cloud and writes the same record.
			await cloudLine.request({
				kind: "chat.send",
				folder: linked.folder,
				sessionId: linked.id,
				prompt: "From the browser",
			});
			await wait(async () => {
				await cloudLine.request({ kind: "chatCopies.syncNow" });
				return (await recordOf())?.by === "cloud";
			});

			// The Mac brings it in: one chat, same context.
			await macLine.request({ kind: "chatCopies.syncNow" });
			const back = await macLine.request({
				kind: "chat.open",
				folder: mac,
				sessionId: kept.id,
			});
			expect(JSON.stringify(back.messages)).toContain("From the browser");
			expect(JSON.stringify(back.messages)).toContain("Write down the plan");

			// A chat in the repository, filed in its own sidebar folder: the
			// browser has it in that project, in that folder, once only.
			const inRepo = await hosts.request({
				kind: "chat.create",
				host: macRow.computerId,
				folder: repo,
				title: "Fix the build",
			});
			await hosts.request({
				kind: "chat.send",
				folder: repo,
				sessionId: inRepo.id,
				prompt: "Why does CI fail?",
			});
			const macCities = (
				await macLine.request({ kind: "workspace.list", fresh: true })
			).cities;
			const repoCity = macCities.find((city: any) =>
				String(city.key).startsWith("git:"),
			);
			expect(repoCity?.name).toBe("Atlas");
			const reviews = await macLine.request({
				kind: "workspace.createFolder",
				city: repoCity.key,
				name: "MR Reviews",
			});
			// Filed there (the Mac's list reads this layout; moveChats needs the
			// folder's daemon listed live, which a headless Mac doesn't track).
			moveChatSession(repo, inRepo.id, reviews.folder.id);
			await macLine.request({ kind: "chatCopies.syncNow" });
			await cloudLine.request({ kind: "chatCopies.syncNow" });
			await cloudLine.request({ kind: "chatCopies.syncNow" });
			const cloudAll = await cloudLine.request({
				kind: "workspace.list",
				fresh: true,
			});
			const repoChat = cloudAll.chats.find(
				(chat: any) => chat.id === inRepo.id,
			);
			expect(repoChat).toMatchObject({ title: "Fix the build" });
			expect(
				cloudAll.folders.find((folder: any) => folder.id === repoChat.folderId)
					?.name,
			).toBe("MR Reviews");
			// The Mac's record of its project stands, Git remote and all.
			const projectRecord = (await api("/v1/sync")).records.find(
				(record: any) =>
					record.kind === "project" &&
					record.id === "git:git.example.test/team/misc/Atlas",
			);
			expect(projectRecord).toMatchObject({
				by: macRow.computerId,
				deleted: false,
				body: { remote: "https://git.example.test/team/misc/Atlas" },
			});
			const atlases = cloudAll.cities.filter(
				(city: any) => city.name === "Atlas",
			);
			expect(atlases).toHaveLength(1);
			expect(atlases[0].key).toBe(repoChat.city ?? atlases[0].key);
			// The map names its repository, though no clone is made yet.
			const { world } = await cloudLine.request({
				kind: "headquarters.world",
				fresh: true,
			});
			expect(
				world.cities.find((city: any) => city.key === atlases[0].key)?.label,
			).toBe("team/misc/Atlas");
			const repoSeen = await cloudLine.request({
				kind: "chat.open",
				folder: repoChat.folder,
				sessionId: repoChat.id,
			});
			expect(JSON.stringify(repoSeen.messages)).toContain("Why does CI fail?");

			// Stopping the workspace ends its token: the pod can do nothing more.
			await api("/v1/web/workspace", { method: "DELETE" });
			const heartbeat = await realFetch(
				`http://${base}/v1/workspace/heartbeat`,
				{
					method: "POST",
					headers: {
						authorization: `Bearer ${token}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({ busy: false, tabs: 0 }),
				},
			);
			expect([401, 409]).toContain(heartbeat.status);
		} finally {
			for (const stop of stops.reverse()) await stop();
			await Promise.all(stateHomes.map(stopDaemons));
			globalThis.fetch = realFetch;
			for (const disk of disks)
				await rm(disk, { recursive: true, force: true, maxRetries: 5 });
		}
	}, 60_000);
});
