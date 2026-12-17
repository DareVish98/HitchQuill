import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../..",
);
const output = await build({
	entryPoints: [
		path.join(root, "apps/hitchquill-code/extension/src/modelConfiguration.ts"),
	],
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
	plugins: [
		{
			name: "settings-mocks",
			setup(api) {
				api.onResolve(
					{ filter: /^(vscode|@hitchquill\/protocol)$/ },
					(args) => ({
						path: args.path,
						namespace: "settings-mocks",
					}),
				);
				api.onLoad({ filter: /.*/, namespace: "settings-mocks" }, (args) => ({
					contents:
						args.path === "vscode"
							? "export const workspace = { getConfiguration: () => ({ inspect: (key) => globalThis.testSettings[key] }) }; export const ConfigurationTarget = { Global: 1 };"
							: "export const defaultSubagentModelPolicy = { default: { type: 'inherit' }, roles: {}, taskCategories: {} }; export const defaultAutoModelPreferences = {};",
					loader: "js",
				}));
			},
		},
	],
});
const settings = await import(
	`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
);

test("global sub-agent model wins over a stale repository setting", () => {
	globalThis.testSettings = {
		model: {
			globalValue: "team_gpt-6_1-luna",
			workspaceFolderValue: "team_gpt-6_1-sol",
		},
		modelPolicy: {
			globalValue: {
				default: { type: "inherit" },
				roles: {
					explore: { type: "model", model: "team_gpt-6_1-sol" },
				},
				taskCategories: {},
			},
		},
	};
	assert.equal(settings.configuredSubagentModel(), "team_gpt-6_1-luna");
	assert.deepEqual(settings.configuredSubagentModelPolicy().default, {
		type: "model",
		model: "team_gpt-6_1-luna",
	});
	assert.deepEqual(settings.configuredSubagentModelPolicy().roles, {});
});

test("sub-agent model settings are application-wide", async () => {
	const manifest = JSON.parse(
		await readFile(
			path.join(root, "apps/hitchquill-code/extension/package.json"),
			"utf8",
		),
	);
	const properties = manifest.contributes.configuration.properties;
	assert.equal(properties["hitchquill.subagents.model"].scope, "application");
	assert.equal(
		properties["hitchquill.subagents.modelPolicy"].scope,
		"application",
	);
});
