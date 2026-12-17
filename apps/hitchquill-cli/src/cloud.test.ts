import { describe, expect, it } from "vitest";
import {
	describeEvent,
	httpsRepositoryUrl,
	inspectLocalRepository,
	pickEnvironment,
	type Run,
	readGitAuthor,
	readGlabCredential,
	toolchainHint,
} from "./cloud.js";

function scripted(answers: Record<string, string | Error>) {
	const calls: string[][] = [];
	const run: Run = async (command, args) => {
		calls.push([command, ...args]);
		const key = [command, ...args].join(" ");
		const answer = Object.entries(answers).find(([prefix]) =>
			key.startsWith(prefix),
		)?.[1];
		if (answer instanceof Error) throw answer;
		if (answer === undefined) throw new Error(`unexpected: ${key}`);
		return `${answer}\n`;
	};
	return { run, calls };
}

describe("httpsRepositoryUrl", () => {
	it.each([
		[
			"git@gitlab.example:group/sub/proj.git",
			"https://gitlab.example/group/sub/proj.git",
		],
		[
			"ssh://git@gitlab.example/group/proj.git",
			"https://gitlab.example/group/proj.git",
		],
		[
			"https://gitlab.example/group/proj.git",
			"https://gitlab.example/group/proj.git",
		],
		[
			"https://user:pw@gitlab.example/group/proj.git",
			"https://gitlab.example/group/proj.git",
		],
	])("turns %s into %s", (input, output) => {
		expect(httpsRepositoryUrl(input)).toBe(output);
	});
	it("refuses anything else", () => {
		expect(() => httpsRepositoryUrl("file:///etc/passwd")).toThrow();
		expect(() => httpsRepositoryUrl("http://gitlab.example/g/p.git")).toThrow();
	});
});

describe("readGlabCredential", () => {
	it("reads a personal access token and nothing to renew", async () => {
		const { run, calls } = scripted({
			"glab config get token --host gitlab.example": "glpat-abc",
			"glab config get oauth2_refresh_token": "",
			"glab config get client_id": "",
			"glab config get oauth2_expiry_date": "",
		});
		expect(
			await readGlabCredential("gitlab.example", { env: {}, run }),
		).toEqual({ token: "glpat-abc" });
		// The host goes in as an argument, never through a shell.
		expect(calls[0]).toEqual([
			"glab",
			"config",
			"get",
			"token",
			"--host",
			"gitlab.example",
		]);
	});

	it("reads an OAuth login so the cloud task can renew it", async () => {
		const { run } = scripted({
			"glab config get token": "access",
			"glab config get oauth2_refresh_token": "refresh",
			"glab config get client_id": "app",
			"glab config get oauth2_expiry_date": "2030-01-01T02:00:00Z",
		});
		expect(
			await readGlabCredential("gitlab.example", { env: {}, run }),
		).toEqual({
			token: "access",
			refreshToken: "refresh",
			clientId: "app",
			expiresAt: "2030-01-01T02:00:00.000Z",
		});
	});

	it("does not offer renewal without the app's client id", async () => {
		const { run } = scripted({
			"glab config get token": "access",
			"glab config get oauth2_refresh_token": "refresh",
			"glab config get client_id": "",
			"glab config get oauth2_expiry_date": "",
		});
		expect(
			await readGlabCredential("gitlab.example", { env: {}, run }),
		).toEqual({ token: "access" });
	});

	it("keeps an expiry it cannot parse out of the request", async () => {
		const { run } = scripted({
			"glab config get token": "access",
			"glab config get oauth2_refresh_token": "refresh",
			"glab config get client_id": "app",
			"glab config get oauth2_expiry_date": "not a date",
		});
		const credential = await readGlabCredential("gitlab.example", {
			env: {},
			run,
		});
		expect(credential?.refreshToken).toBe("refresh");
		expect(credential?.expiresAt).toBeUndefined();
	});

	it("prefers GITLAB_TOKEN, as glab does, without calling glab", async () => {
		const { run, calls } = scripted({});
		expect(
			await readGlabCredential("gitlab.example", {
				env: { GITLAB_TOKEN: " env-token " },
				run,
			}),
		).toEqual({ token: "env-token" });
		expect(calls).toHaveLength(0);
	});

	it("returns nothing when glab has no token for the host", async () => {
		const { run } = scripted({ "glab config get": new Error("not found") });
		expect(
			await readGlabCredential("gitlab.example", { env: {}, run }),
		).toBeUndefined();
	});

	it("rejects a host that could be an option or a path", async () => {
		const { run } = scripted({});
		await expect(
			readGlabCredential("--hostname evil", { env: {}, run }),
		).rejects.toThrow("invalid");
		await expect(readGlabCredential("a/b", { env: {}, run })).rejects.toThrow();
	});
});

describe("inspectLocalRepository", () => {
	const base = {
		"git remote get-url origin": "git@gitlab.example:g/p.git",
		"git rev-parse HEAD": "abc123",
	};
	it("starts from the pushed commit the checkout is on", async () => {
		const { run } = scripted({
			...base,
			"git status --porcelain": "",
			"git branch --remotes --contains abc123": "  origin/main",
		});
		expect(await inspectLocalRepository("/w", run)).toEqual({
			repository: "https://gitlab.example/g/p.git",
			baseRef: "abc123",
			problems: [],
			dirty: false,
			pushed: true,
		});
	});
	it("says what would be missing", async () => {
		const { run } = scripted({
			...base,
			"git status --porcelain": " M a.ts",
			"git branch --remotes --contains abc123": "",
		});
		const result = await inspectLocalRepository("/w", run);
		expect(result).toMatchObject({ dirty: true, pushed: false });
		expect(result.problems).toHaveLength(2);
		expect(result.problems.join(" ")).toContain("uncommitted");
		expect(result.problems.join(" ")).toContain("not been pushed");
	});
});

describe("describeEvent", () => {
	it("turns run events into short lines", () => {
		expect(
			describeEvent({
				type: "agent-run.completed",
				payload: { branch: "hitchquill/x", commit: "0123456789" },
			}),
		).toBe("done: hitchquill/x @ 01234567");
		expect(
			describeEvent({
				type: "agent-run.progress",
				payload: { toolCalls: 4, elapsedSeconds: 30 },
			}),
		).toBe("4 tool calls, 30s");
		expect(
			describeEvent({ type: "agent-run.created", payload: {} }),
		).toBeUndefined();
		expect(
			describeEvent({ type: "agent-run.failed", payload: { error: "boom" } }),
		).toBe("failed: boom");
		// Model usage counters are not worth a line each.
		expect(
			describeEvent({
				type: "agent-run.progress",
				payload: { modelTokensUsed: 5 },
			}),
		).toBeUndefined();
	});
});

describe("toolchainHint", () => {
	const dir =
		(...names: string[]) =>
		async () =>
			names;
	it("recognises .NET and Python repositories", async () => {
		expect(await toolchainHint("/r", dir("HitchQuill.sln", "README.md"))).toBe(
			".NET",
		);
		expect(await toolchainHint("/r", dir("global.json"))).toBe(".NET");
		expect(await toolchainHint("/r", dir("pyproject.toml"))).toBe("Python");
		expect(await toolchainHint("/r", dir("a.csproj", "requirements.txt"))).toBe(
			".NET and Python",
		);
	});
	it("says nothing for what the default pod can already build", async () => {
		expect(
			await toolchainHint("/r", dir("package.json", "tsconfig.json")),
		).toBeUndefined();
		expect(
			await toolchainHint("/r", async () => {
				throw new Error("x");
			}),
		).toBeUndefined();
	});
});

describe("pickEnvironment", () => {
	it("takes only the named variables that are set and not empty", () => {
		expect(
			pickEnvironment(["A", "B", "C"], {
				A: "1",
				B: "",
				C: undefined,
				D: "no",
			}),
		).toEqual({ A: "1" });
	});
});

describe("readGitAuthor", () => {
	it("reads the name and email git would put on a commit", async () => {
		const { run } = scripted({
			"git config --get user.name": "Ada Lovelace",
			"git config --get user.email": "ada@example.com",
		});
		expect(await readGitAuthor("/r", run)).toEqual({
			name: "Ada Lovelace",
			email: "ada@example.com",
		});
	});
	it("says nothing when git has no identity, so the task uses the default", async () => {
		const { run } = scripted({
			"git config --get user.name": "Ada",
			"git config --get user.email": new Error("not set"),
		});
		expect(await readGitAuthor("/r", run)).toBeUndefined();
	});
});
