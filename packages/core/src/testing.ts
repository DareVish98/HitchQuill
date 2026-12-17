import { access, readdir, readFile } from "node:fs/promises";
import { basename, relative, resolve } from "node:path";
import type { ProcessManager } from "./process.js";

export type TestFramework = "vitest" | "jest" | "node" | "dotnet" | "gradle";
export type TestCaseResult = {
	name: string;
	status: "passed" | "failed" | "skipped";
	durationMs?: number;
	message?: string;
};
export type TestRunResult = {
	framework: TestFramework;
	passed: number;
	failed: number;
	skipped: number;
	durationMs: number;
	tests: TestCaseResult[];
	raw: string;
};
export type DiscoveredTest = {
	framework: TestFramework;
	path: string;
	command: string;
	args: string[];
};

export async function discoverTests(root: string): Promise<DiscoveredTest[]> {
	const discovered: DiscoveredTest[] = [];
	const exists = async (path: string) =>
		access(path)
			.then(() => true)
			.catch(() => false);
	if (await exists(resolve(root, "package.json"))) {
		const pkg = JSON.parse(
			await readFile(resolve(root, "package.json"), "utf8"),
		) as {
			scripts?: Record<string, string>;
			devDependencies?: Record<string, string>;
		};
		if (pkg.scripts?.test) {
			const framework: TestFramework = pkg.devDependencies?.vitest
				? "vitest"
				: pkg.devDependencies?.jest
					? "jest"
					: "node";
			discovered.push({
				framework,
				path: ".",
				command: "npm",
				args: ["test", "--", "--runInBand"],
			});
		}
	}
	for (const entry of await readdir(root, { withFileTypes: true })) {
		if (!entry.isFile()) continue;
		if (entry.name.endsWith(".sln") || entry.name.endsWith(".csproj")) {
			discovered.push({
				framework: "dotnet",
				path: relative(root, resolve(root, entry.name)),
				command: "dotnet",
				args: ["test", entry.name, "--logger", "console;verbosity=normal"],
			});
		}
		if (["gradlew", "gradlew.bat"].includes(entry.name)) {
			discovered.push({
				framework: "gradle",
				path: entry.name,
				command: `./${entry.name}`,
				args: ["test", "--console=plain"],
			});
		}
	}
	return discovered;
}

export function parseTestOutput(
	framework: TestFramework,
	output: string,
	durationMs = 0,
): TestRunResult {
	const tests: TestCaseResult[] = [];
	if (framework === "dotnet") {
		for (const match of output.matchAll(
			/^\s*(Passed|Failed|Skipped)\s+(.+?)(?:\s+\[(\d+)\s*ms\])?\s*$/gm,
		)) {
			tests.push({
				status: match[1]?.toLowerCase() as TestCaseResult["status"],
				name: match[2]?.trim() ?? "unknown",
				...(match[3] ? { durationMs: Number(match[3]) } : {}),
			});
		}
	} else if (framework === "gradle") {
		for (const match of output.matchAll(
			/^(.+?)\s+>\s+(.+?)\s+(PASSED|FAILED|SKIPPED)$/gm,
		)) {
			tests.push({
				name: `${match[1]} > ${match[2]}`,
				status: match[3]?.toLowerCase() as TestCaseResult["status"],
			});
		}
	} else {
		for (const match of output.matchAll(
			/^\s*(?:✓|PASS)\s+(.+?)(?:\s+\((\d+)\s*m?s\))?\s*$/gm,
		)) {
			tests.push({
				name: match[1]?.trim() ?? "unknown",
				status: "passed",
				...(match[2] ? { durationMs: Number(match[2]) } : {}),
			});
		}
		for (const match of output.matchAll(/^\s*(?:×|✗|FAIL)\s+(.+?)\s*$/gm)) {
			tests.push({ name: match[1]?.trim() ?? "unknown", status: "failed" });
		}
	}
	const summary =
		output.match(
			/Tests?:\s*(?:(\d+)\s+failed,?\s*)?(?:(\d+)\s+passed,?\s*)?(?:(\d+)\s+skipped)?/i,
		) ?? output.match(/Failed:\s*(\d+).*Passed:\s*(\d+).*Skipped:\s*(\d+)/is);
	const count = (status: TestCaseResult["status"]) =>
		tests.filter((test) => test.status === status).length;
	return {
		framework,
		failed: summary?.[1] ? Number(summary[1]) : count("failed"),
		passed: summary?.[2] ? Number(summary[2]) : count("passed"),
		skipped: summary?.[3] ? Number(summary[3]) : count("skipped"),
		durationMs,
		tests,
		raw: output,
	};
}

export class TestRunner {
	constructor(private readonly processes: ProcessManager) {}

	async run(
		test: DiscoveredTest,
		timeoutMs?: number,
		sandbox = false,
	): Promise<TestRunResult> {
		const started = Date.now();
		const result = await this.processes.run({
			command: test.command,
			args: test.args,
			cwd:
				test.path === "." || basename(test.path) === test.path
					? "."
					: test.path,
			timeoutMs,
			sandbox,
		});
		return parseTestOutput(
			test.framework,
			`${result.stdout}\n${result.stderr}`,
			Date.now() - started,
		);
	}
}

export async function runFixTestLoop<T>(options: {
	maxIterations: number;
	signal?: AbortSignal;
	timeoutMs?: number;
	test(): Promise<TestRunResult>;
	fix(result: TestRunResult, iteration: number): Promise<T>;
	onIteration?: (iteration: number, result: TestRunResult) => void;
}): Promise<{
	passed: boolean;
	iterations: number;
	result: TestRunResult;
	fixes: T[];
}> {
	if (options.maxIterations < 0 || options.maxIterations > 100)
		throw new Error("maxIterations must be between 0 and 100");
	const deadline = options.timeoutMs
		? Date.now() + options.timeoutMs
		: Infinity;
	const fixes: T[] = [];
	for (let iteration = 0; iteration <= options.maxIterations; iteration++) {
		if (options.signal?.aborted) throw options.signal.reason;
		if (Date.now() > deadline) throw new Error("fix-test loop timed out");
		const result = await options.test();
		options.onIteration?.(iteration, result);
		if (result.failed === 0)
			return { passed: true, iterations: iteration, result, fixes };
		if (iteration === options.maxIterations)
			return { passed: false, iterations: iteration, result, fixes };
		fixes.push(await options.fix(result, iteration));
	}
	throw new Error("unreachable");
}
