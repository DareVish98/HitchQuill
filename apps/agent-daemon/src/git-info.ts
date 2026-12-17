import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export type GitInfoRequest = {
	action: "status" | "diff" | "log" | "branches" | "show" | "grep";
	ref?: string;
	path?: string;
	staged?: boolean;
	limit: number;
	/** For grep. */
	pattern?: string;
	fixed?: boolean;
	ignoreCase?: boolean;
	context?: number;
};

const MAX_OUTPUT_CHARS = 60_000;
const SAFE_REF = /^[A-Za-z0-9_./@^~:{}+,-]+$/;

function checkedRef(ref: string | undefined): string | undefined {
	if (ref === undefined || ref === "") return undefined;
	if (ref.startsWith("-") || !SAFE_REF.test(ref) || ref.length > 200)
		throw new Error(
			`"${ref}" is not a branch, tag or commit name; options cannot be passed here`,
		);
	return ref;
}

function checkedPath(path: string | undefined): string[] {
	if (path === undefined || path === "") return [];
	if (path.includes("\0"))
		throw new Error("path contains an invalid character");
	return ["--", path];
}

/** The git arguments for a read-only question, built from fixed shapes so no
 * option, alias or external program can be injected through `ref` or `path`. */
export function gitInfoArgs(request: GitInfoRequest): string[] {
	const ref = checkedRef(request.ref);
	switch (request.action) {
		case "status":
			return ["status", "--short", "--branch", "--untracked-files=normal"];
		case "diff":
			return [
				"diff",
				"--no-color",
				"--no-ext-diff",
				"--no-textconv",
				"--stat",
				"--patch",
				...(request.staged ? ["--staged"] : []),
				...(ref ? [ref] : []),
				...checkedPath(request.path),
			];
		case "log":
			return [
				"log",
				"--no-color",
				"--decorate",
				"--date=short",
				"--pretty=format:%h %ad %an  %s%d",
				"-n",
				String(Math.min(Math.max(request.limit, 1), 100)),
				...(ref ? [ref] : []),
				...checkedPath(request.path),
			];
		case "branches":
			return ["branch", "--all", "-vv", "--no-color"];
		case "grep": {
			if (!request.pattern) throw new Error("grep needs a pattern to look for");
			return [
				"grep",
				"--no-color",
				"-n",
				"-I",
				request.fixed ? "-F" : "-E",
				...(request.ignoreCase ? ["-i"] : []),
				...(request.context
					? ["-C", String(Math.min(request.context, 10))]
					: []),
				// -e keeps a pattern that starts with "-" from being read as an option.
				"-e",
				request.pattern,
				...(ref ? [ref] : []),
				...checkedPath(request.path),
			];
		}
		case "show":
			return [
				"show",
				"--no-color",
				"--no-ext-diff",
				"--no-textconv",
				"--stat",
				"--patch",
				ref ?? "HEAD",
				...checkedPath(request.path),
			];
	}
}

export async function runGitInfo(
	cwd: string,
	request: GitInfoRequest,
): Promise<string> {
	const args = gitInfoArgs(request);
	try {
		const { stdout } = await run(
			"git",
			["--no-pager", "--no-optional-locks", ...args],
			{
				cwd,
				timeout: 20_000,
				maxBuffer: 8 * 1024 * 1024,
				env: { ...process.env, GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0" },
			},
		);
		const text = stdout.trimEnd();
		const body = text || "(nothing to show)";
		return body.length > MAX_OUTPUT_CHARS
			? `${body.slice(0, MAX_OUTPUT_CHARS)}\n[output cut at ${MAX_OUTPUT_CHARS} characters; ask for a narrower path or range]`
			: body;
	} catch (error) {
		const failure = error as {
			stderr?: string;
			stdout?: string;
			message?: string;
			code?: number | string;
		};
		// A diff or show bigger than the buffer: what was read is still the
		// start of the answer, so give it (cut) instead of failing outright.
		if (
			failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" &&
			typeof failure.stdout === "string"
		)
			return `${failure.stdout.slice(0, MAX_OUTPUT_CHARS).trimEnd()}\n[output cut: it was larger than the 8 MB read limit; ask for a narrower path or range]`;
		// git grep exits 1, with nothing on stderr, when nothing matched.
		if (args[0] === "grep" && failure.code === 1 && !failure.stderr?.trim())
			return "(no matches)";
		const detail = (failure.stderr ?? failure.message ?? String(error)).trim();
		throw new Error(`git ${args[0]} failed: ${detail.split("\n")[0]}`);
	}
}
