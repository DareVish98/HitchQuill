import { isReadOnlyCommand } from "@hitchquill/core";
import { describe, expect, it } from "vitest";
import { validateWaitRequest, type WaitForRequest } from "../src/wait-tool.js";

// Every status probe a person might wait on: each must either be polled or
// refused with a message that says what to poll instead. Run through the
// same check the daemon uses before a wait starts.
const wait = (command: string, args: string[]) => () =>
	validateWaitRequest(
		{
			id: "w",
			tool: "waitFor",
			condition: "command",
			command,
			args,
			successPattern: "x",
		} as WaitForRequest,
		isReadOnlyCommand,
	);

describe("wait_for status probes", () => {
	it.each<[string, string[]]>([
		[
			"curl",
			[
				"-s",
				"-o",
				"/dev/null",
				"-w",
				"%{http_code}",
				"https://preview.example.com/health",
			],
		],
		["curl", ["-sf", "https://preview.example.com/health"]],
		[
			"curl",
			[
				"-sS",
				"--fail",
				"-H",
				"Authorization: Bearer t",
				"http://localhost:5000/health",
			],
		],
		["curl", ["-sI", "--max-time", "5", "https://x.test/"]],
		[
			"curl",
			[
				"--silent",
				"--output=/dev/null",
				"--write-out=%{http_code}",
				"https://x.test/",
			],
		],
		["wget", ["-qO-", "http://localhost:5000"]],
		["wget", ["-q", "-O", "-", "http://localhost:5000"]],
		["wget", ["--spider", "-q", "http://localhost:5000"]],
		["kubectl", ["rollout", "status", "deploy/x", "-n", "ns"]],
		["kubectl", ["get", "pods", "-n", "ns"]],
		["glab", ["ci", "status"]],
		["glab", ["api", "projects/x/jobs/1"]],
		["gh", ["pr", "checks"]],
		["gh", ["run", "view", "123"]],
		["pgrep", ["-f", "Acme.Api"]],
		["lsof", ["-nP", "-iTCP:5000", "-sTCP:LISTEN"]],
		["nc", ["-z", "localhost", "5000"]],
		["nc", ["-zv", "-w", "2", "localhost", "5000"]],
		["test", ["-f", "out.json"]],
		["ps", ["-p", "123"]],
		["git", ["ls-remote", "origin", "main"]],
		["git", ["status", "--porcelain"]],
		["docker", ["ps"]],
		["docker", ["inspect", "x"]],
		["docker", ["logs", "--tail", "20", "x"]],
		["dig", ["+short", "preview.example.com"]],
		["host", ["preview.example.com"]],
		["nslookup", ["preview.example.com"]],
		["ping", ["-c", "1", "host"]],
		["helm", ["status", "x"]],
		["systemctl", ["is-active", "nginx"]],
		["pg_isready", ["-h", "localhost"]],
		["jq", [".status", "status.json"]],
		["grep", ["-c", "DONE", "log"]],
	])("polls %s %j", (command, args) => {
		expect(wait(command, args)).not.toThrow();
	});

	it.each<[string, string[]]>([
		["curl", ["-X", "POST", "https://x.test/retry"]],
		["curl", ["-sd", "a=1", "https://x.test/"]],
		["curl", ["--data", "a=1", "https://x.test/"]],
		["curl", ["--json", "{}", "https://x.test/"]],
		["curl", ["-F", "f=@x", "https://x.test/"]],
		["curl", ["-T", "x", "https://x.test/"]],
		["curl", ["-o", "page.html", "https://x.test/"]],
		["curl", ["-O", "https://x.test/a"]],
		["curl", ["-K", "cfg"]],
		["curl", ["-c", "jar", "https://x.test/"]],
		["curl", ["file:///etc/passwd"]],
		["wget", ["http://x.test/a"]],
		["wget", ["-O", "a.html", "http://x.test/a"]],
		["nc", ["localhost", "5000"]],
		["nc", ["-l", "5000"]],
		["lsof", ["+r", "1", "-i:5000"]],
		["nslookup", []],
		["ping", ["host"]],
		["git", ["ls-remote", "--upload-pack=touch x", "origin"]],
		["docker", ["rm", "x"]],
		["docker", ["logs", "-f", "x"]],
		["helm", ["upgrade", "x", "chart"]],
		["systemctl", ["restart", "nginx"]],
		["kubectl", ["delete", "pod", "x"]],
		["glab", ["api", "-X", "POST", "projects/x/jobs/1/retry"]],
	])("refuses %s %j", (command, args) => {
		expect(wait(command, args)).toThrow(/read-only/);
	});

	it("refuses a shell pipeline and says what to poll instead", () => {
		expect(wait("sh", ["-c", "glab api x | jq .status"])).toThrow(
			/not a shell script.*success_pattern.*run_in_background/s,
		);
	});
});
