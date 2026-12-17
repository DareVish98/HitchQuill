import { describe, expect, it } from "vitest";
import {
	commandGrantOptions,
	isReadOnlyCommand,
	isReadOnlyKubectl,
	kubectlSubcommand,
} from "../src/agentic.js";

const readOnly = (...args: string[]) => isReadOnlyCommand("kubectl", args);

describe("kubectl: what looks without changing", () => {
	it("allows the usual read commands", () => {
		for (const args of [
			["get", "pods"],
			["get", "pods", "-o", "yaml", "-A"],
			["describe", "deployment", "api"],
			["logs", "pod/api-1", "--tail=100"],
			["top", "nodes"],
			["explain", "pod.spec"],
			["api-resources"],
			["version"],
			["cluster-info"],
			["events", "-n", "prod"],
			["rollout", "status", "deployment/api"],
			["rollout", "history", "deployment/api"],
			["config", "current-context"],
			["config", "get-contexts"],
			["config", "view"],
			["auth", "can-i", "delete", "pods"],
			["--version"],
		])
			expect(readOnly(...args), args.join(" ")).toBe(true);
	});

	it("finds the subcommand after global options", () => {
		expect(
			kubectlSubcommand(["-n", "prod", "--context", "dev", "get", "pods"]),
		).toEqual({
			index: 4,
			name: "get",
		});
		expect(readOnly("-n", "prod", "get", "pods")).toBe(true);
		expect(readOnly("--context=dev", "delete", "pod", "x")).toBe(false);
		// The value of -n is not the subcommand: this is a delete, not a "prod" command.
		expect(readOnly("-n", "prod", "delete", "pod", "x")).toBe(false);
	});

	it("treats every change as needing the permission mode's say", () => {
		for (const args of [
			["delete", "pod", "x"],
			["apply", "-f", "a.yaml"],
			["create", "ns", "x"],
			["patch", "deploy", "api", "-p", "{}"],
			["scale", "deploy/api", "--replicas=0"],
			["rollout", "restart", "deploy/api"],
			["rollout", "undo", "deploy/api"],
			["exec", "pod", "--", "sh"],
			["cp", "pod:/a", "./a"],
			["port-forward", "pod", "8080"],
			["label", "pod", "x=y"],
			["annotate", "pod", "x=y"],
			["drain", "node"],
			["cordon", "node"],
			["edit", "deploy/api"],
			["run", "x", "--image=y"],
			["set", "image", "deploy/api", "a=b"],
			["replace", "-f", "a.yaml"],
			["diff", "-f", "a.yaml"],
			["config", "use-context", "prod"],
			["config", "set-context", "x"],
			["auth", "reconcile", "-f", "r.yaml"],
		])
			expect(readOnly(...args), args.join(" ")).toBe(false);
	});

	it("never counts reading Secrets, or the raw API, as harmless", () => {
		for (const args of [
			["get", "secrets"],
			["get", "secret", "db", "-o", "yaml"],
			["get", "pods,secrets"],
			["get", "secret/db"],
			["describe", "secrets", "db"],
			["get", "--raw", "/api/v1/namespaces/x/secrets"],
			["config", "view", "--raw"],
			["config", "view", "--flatten"],
		])
			expect(readOnly(...args), args.join(" ")).toBe(false);
		expect(isReadOnlyKubectl(["get", "pods", "-l", "app=secrets"])).toBe(true);
	});

	it("offers the narrow 'always allow' choices a subcommand tool gets", () => {
		const options = commandGrantOptions("kubectl", [
			"get",
			"pods",
			"-n",
			"prod",
		]);
		expect(options.map((o) => o.commandPattern)).toEqual([
			"kubectl get pods -n prod",
			"kubectl get *",
		]);
	});
});
