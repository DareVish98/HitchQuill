import { describe, expect, it } from "vitest";
import { kubectlRun } from "../src/kubectl-tool.js";

describe("building the kubectl command", () => {
	it("keeps the arguments as a list and puts context and namespace first", () => {
		expect(
			kubectlRun({
				args: ["get", "pods", "-o", "wide"],
				context: "prod-east",
				namespace: "beacon",
			}),
		).toEqual({
			command: "kubectl",
			args: [
				"--context=prod-east",
				"--namespace=beacon",
				"get",
				"pods",
				"-o",
				"wide",
				"--request-timeout=60s",
			],
			timeoutMs: 120_000,
		});
	});

	it("passes cwd and timeout through, and does not time out a change it would wait on", () => {
		const run = kubectlRun({
			args: ["apply", "-f", "k8s/api.yaml"],
			cwd: "/repo",
			timeoutMs: 30_000,
		});
		expect(run).toMatchObject({ cwd: "/repo", timeoutMs: 30_000 });
		expect(run.args).toEqual(["apply", "-f", "k8s/api.yaml"]);
		expect(
			kubectlRun({ args: ["get", "pods", "--request-timeout=5s"] }).args,
		).toEqual(["get", "pods", "--request-timeout=5s"]);
	});

	it("allows every kind of change; whether to ask is the permission mode's call", () => {
		for (const args of [
			["delete", "pod", "x"],
			["apply", "-f", "a.yaml"],
			["scale", "deploy/api", "--replicas=2"],
			["rollout", "restart", "deploy/api"],
			["rollout", "status", "deploy/api"],
			["exec", "pod", "--", "ls", "-it"],
			["cp", "pod:/a", "./a"],
			["wait", "--for=condition=Ready", "pod/x"],
			["-n", "prod", "drain", "node-1"],
		])
			expect(() => kubectlRun({ args }), args.join(" ")).not.toThrow();
	});

	it("refuses what would hang a tool call, and says what to do instead", () => {
		for (const [args, hint] of [
			[["edit", "deploy/api"], /patch/],
			[["attach", "pod"], /logs/],
			[["port-forward", "pod", "80"], /until stopped/],
			[["proxy"], /until stopped/],
			[["exec", "-it", "pod", "--", "sh"], /interactive/],
			[["exec", "--stdin", "--tty", "pod", "--", "sh"], /interactive/],
			[["run", "x", "--image=y", "-ti"], /interactive/],
			[["logs", "-f", "pod"], /--tail/],
			[["logs", "pod", "--follow"], /--tail/],
			[["get", "pods", "-w"], /wait_for/],
			[["get", "pods", "--watch"], /wait_for/],
		] as Array<[string[], RegExp]>)
			expect(() => kubectlRun({ args }), args.join(" ")).toThrow(hint);
	});

	it("refuses options in place of a context or namespace, and a missing command", () => {
		expect(() =>
			kubectlRun({ args: ["get", "pods"], context: "--token=x" }),
		).toThrow(/valid context/);
		expect(() =>
			kubectlRun({ args: ["get", "pods"], namespace: "a b" }),
		).toThrow(/valid namespace/);
		expect(() => kubectlRun({ args: ["-n", "prod"] })).toThrow(
			/give kubectl a command/,
		);
		expect(() => kubectlRun({ args: ["get", "a\0b"] })).toThrow(
			/invalid character/,
		);
	});

	it("reads the end of a pod log when no range is given, and says so", () => {
		const run = kubectlRun({ args: ["logs", "api-1", "-c", "app"] });
		expect(run.args).toContain("--tail=500");
		expect(run.note).toMatch(/last 500 lines.*--tail=N/);
		for (const range of [
			["--tail=50"],
			["--tail", "50"],
			["--since=10m"],
			["--since-time=2024-01-01T00:00:00Z"],
			["--limit-bytes=1000"],
		]) {
			const own = kubectlRun({ args: ["logs", "api-1", ...range] });
			expect(own.args.some((arg) => arg === "--tail=500")).toBe(false);
			expect(own.note).toBeUndefined();
		}
		expect(kubectlRun({ args: ["get", "pods"] }).note).toBeUndefined();
	});
});
