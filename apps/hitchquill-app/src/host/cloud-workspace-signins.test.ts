import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
	setUpSigninHelper,
	signinEnv,
	workspaceSignins,
} from "./cloud-workspace.js";

const run = promisify(execFile);
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const done of cleanup.splice(0)) await done();
});

const JIRA = {
	name: "jira",
	host: "https://jira.example.test",
	auth: "basic" as const,
	env: "JIRA_TOKEN",
	username: "pat@example.test",
	token: "tok-1",
};

describe("a workspace's own sign-ins", () => {
	it("sets each token as the variable it names, and lists them without tokens", () => {
		const env = signinEnv(
			[
				JIRA,
				{
					name: "notes",
					host: "https://notes.example.test",
					auth: "oauth",
					env: "NOTES_TOKEN",
					error: "Sign in again.",
				},
			],
			"/home/me/.hitchquill/bin",
			"/usr/bin",
		);
		expect(env.JIRA_TOKEN).toBe("tok-1");
		expect(env.JIRA_TOKEN_USER).toBe("pat@example.test");
		expect(env.NOTES_TOKEN).toBeUndefined();
		expect(env.PATH).toBe("/home/me/.hitchquill/bin:/usr/bin");
		const listed = JSON.parse(env.HITCHQUILL_SIGNINS as string);
		expect(listed).toEqual([
			expect.objectContaining({ name: "jira", env: "JIRA_TOKEN" }),
			expect.objectContaining({ name: "notes", error: "Sign in again." }),
		]);
		expect(env.HITCHQUILL_SIGNINS).not.toContain("tok-1");
		expect(signinEnv([])).toEqual({});
	});

	it("asks the team server with the workspace's token, and skips bad names", async () => {
		const asked: string[] = [];
		const list = await workspaceSignins({
			serverUrl: "https://hq.example.test/",
			token: "ws-1",
			fetch: (async (input: string | URL | Request, init?: RequestInit) => {
				asked.push(
					`${String(input)} ${new Headers(init?.headers).get("authorization")}`,
				);
				return new Response(
					JSON.stringify({ signins: [JIRA, { ...JIRA, env: "bad name" }] }),
				);
			}) as typeof fetch,
		});
		expect(asked).toEqual([
			"https://hq.example.test/v1/workspace/signins Bearer ws-1",
		]);
		expect(list).toEqual([JIRA]);
		const down = await workspaceSignins({
			serverUrl: "https://hq.example.test",
			token: "ws-1",
			fetch: (async () => {
				throw new Error("offline");
			}) as typeof fetch,
		});
		expect(down).toEqual([]);
	});

	it("hq-signin prints a current token for one sign-in", async () => {
		const home = await mkdtemp(join(tmpdir(), "hq-signin-"));
		cleanup.push(() => rm(home, { recursive: true, force: true }));
		const tokenFile = join(home, "workspace-token");
		await writeFile(tokenFile, "ws-2\n");
		const server: Server = createServer((request, response) => {
			if (request.headers.authorization !== "Bearer ws-2") {
				response.writeHead(401).end();
				return;
			}
			response
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify({ signins: [JIRA] }));
		});
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		cleanup.push(() => new Promise<void>((done) => server.close(() => done())));
		const port = (server.address() as { port: number }).port;
		const dir = await setUpSigninHelper({
			home,
			serverUrl: `http://127.0.0.1:${port}`,
			tokenFile,
		});
		const { stdout } = await run(join(dir, "hq-signin"), ["Jira"]);
		expect(stdout).toBe("tok-1\n");
		await expect(run(join(dir, "hq-signin"), ["nope"])).rejects.toMatchObject({
			stderr: expect.stringContaining("no sign-in called nope"),
		});
	});
});
