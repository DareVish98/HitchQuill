// Loads extension/src/context.ts in plain Node for tests: bundles it with
// esbuild and swaps the editor API ("vscode") and, optionally, document
// extraction for stubs read from globals at import time.
import { readFile, stat } from "node:fs/promises";
import { build } from "../../../node_modules/esbuild/lib/main.js";

export function fakeVscode(overrides = {}) {
	const config = overrides.config ?? {};
	const workspaceRoot = overrides.workspaceRoot;
	const uri = (path) => ({
		scheme: "file",
		fsPath: path,
		path,
		toString: () => `file://${path}`,
	});
	return {
		FileType: { File: 1, Directory: 2, SymbolicLink: 64 },
		DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
		Uri: {
			file: uri,
			parse(value) {
				const parsed = new URL(value);
				if (parsed.protocol !== "file:")
					return {
						scheme: parsed.protocol.replace(/:$/, ""),
						fsPath: "",
						path: parsed.pathname,
						toString: () => value,
					};
				return uri(decodeURIComponent(parsed.pathname));
			},
			joinPath(base, ...parts) {
				return uri([base.fsPath, ...parts].join("/"));
			},
		},
		languages: { getDiagnostics: () => [] },
		workspace: {
			textDocuments: overrides.textDocuments ?? [],
			onDidChangeTextDocument: () => ({ dispose() {} }),
			getConfiguration: (section) => ({
				get: (name, fallback) => config[`${section}.${name}`] ?? fallback,
			}),
			getWorkspaceFolder: (target) =>
				workspaceRoot === undefined
					? {}
					: target.fsPath.startsWith(`${workspaceRoot}/`)
						? { uri: uri(workspaceRoot) }
						: undefined,
			asRelativePath: (target) =>
				workspaceRoot && target.fsPath.startsWith(`${workspaceRoot}/`)
					? target.fsPath.slice(workspaceRoot.length + 1)
					: target.fsPath,
			fs: {
				async stat(target) {
					const result = await stat(target.fsPath);
					return {
						type: result.isDirectory() ? 2 : 1,
						size: result.size,
						mtime: result.mtimeMs,
					};
				},
				readFile: (target) => readFile(target.fsPath),
				async readDirectory(target) {
					const { readdir } = await import("node:fs/promises");
					const entries = await readdir(target.fsPath, {
						withFileTypes: true,
					});
					return entries.map((entry) => [
						entry.name,
						entry.isSymbolicLink() ? 64 : entry.isDirectory() ? 2 : 1,
					]);
				},
			},
		},
		window: {
			activeTextEditor: undefined,
			showWarningMessage:
				overrides.showWarningMessage ?? (async () => "Attach Resources"),
		},
	};
}

/** Import context.ts with `vscode` (and optionally `./documentText`) taken
 * from globalThis.__hitchquillContextTestVscode / __hitchquillContextTestDocuments. */
export async function loadContextModule({ stubDocuments = true } = {}) {
	const result = await build({
		entryPoints: [
			new URL("../extension/src/context.ts", import.meta.url).pathname,
		],
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node22",
		write: false,
		plugins: [
			{
				name: "test-stubs",
				setup(builder) {
					builder.onResolve({ filter: /^vscode$/ }, () => ({
						path: "vscode",
						namespace: "stub",
					}));
					if (stubDocuments)
						builder.onResolve({ filter: /\/documentText$/ }, () => ({
							path: "documents",
							namespace: "stub",
						}));
					builder.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({
						contents:
							args.path === "vscode"
								? "module.exports = globalThis.__hitchquillContextTestVscode;"
								: "module.exports = globalThis.__hitchquillContextTestDocuments;",
						loader: "js",
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
	);
}
