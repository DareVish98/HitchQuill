#!/usr/bin/env node
import {
	cp,
	mkdir,
	readFile,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deepMerge, mergeProduct } from "./code-oss-merge-product.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const upstream = path.join(repo, "vendor", "code-oss");
const overlay = path.join(repo, "apps", "hitchquill-code");
const defaultStage = path.join(overlay, ".build", "code-oss");
const requestedStage = process.env.HITCHQUILL_CODE_STAGE
	? path.resolve(repo, process.env.HITCHQUILL_CODE_STAGE)
	: defaultStage;
// A distribution folder (for example an organisation's private deployment
// repo) can hold config.json and product.json; each is merged over the
// defaults shipped here, so a company build gets its own server, sign-in and
// model provider without changing this repository.
const distribution = process.env.HITCHQUILL_DISTRIBUTION_DIR
	? path.resolve(process.env.HITCHQUILL_DISTRIBUTION_DIR)
	: undefined;

assertSafeStage(requestedStage);
await assertDirectory(upstream);
if (process.argv.includes("--clean")) {
	await rm(requestedStage, {
		recursive: true,
		force: true,
		maxRetries: 10,
		retryDelay: 100,
	});
}
await mkdir(requestedStage, { recursive: true });

console.log(
	`Staging Code OSS from ${path.relative(repo, upstream)} to ${path.relative(repo, requestedStage)}`,
);
await cp(upstream, requestedStage, {
	recursive: true,
	force: true,
	preserveTimestamps: true,
	filter(source) {
		const relative = path.relative(upstream, source);
		const root = relative.split(path.sep)[0];
		return ![".git", ".build", "node_modules", "out"].includes(root);
	},
});
const stagedPackagePath = path.join(requestedStage, "package.json");
const stagedPackage = JSON.parse(await readFile(stagedPackagePath, "utf8"));
stagedPackage.name = "HitchQuill Code";
stagedPackage.author = { name: "HitchQuill" };
await writeFile(
	stagedPackagePath,
	`${JSON.stringify(stagedPackage, null, 2)}\n`,
);
// Code OSS's dependency walker already tolerates a known upstream xterm
// mismatch while using npm ls's stdout as the package file list. This pinned
// source tree has two more upstream dev-tunnel version mismatches and our
// intentionally local sharp stub. Keep the same narrow allow-list behavior;
// any new/unknown invalid dependency must still fail the package build.
{
	const dependenciesPath = path.join(
		requestedStage,
		"build",
		"lib",
		"dependencies.ts",
	);
	const source = await readFile(dependenciesPath, "utf8");
	const anchor =
		"} else if (/invalid: xterm/.test(match[0])) {\n\t\t\t\tcontinue;";
	const replacement = `${anchor}\n\t\t\t} else if (/invalid: (?:@microsoft\\/dev-tunnels-ssh(?:-tcp)?|sharp)@/.test(match[0])) {\n\t\t\t\tcontinue;\n\t\t\t} else if (/^npm ERR! (?:Log files were not written|You can rerun)/.test(match[0])) {\n\t\t\t\tcontinue;`;
	await writeFile(
		dependenciesPath,
		replaceRequired(
			source,
			anchor,
			replacement,
			"Code OSS dependency validation changed upstream",
		),
	);
}
// HitchQuill ships its own local agent, completion, and credential stack. Remove
// upstream account providers and agent bundles that would expose unrelated
// sign-in/setup routes.
for (const extension of [
	"copilot",
	"github",
	"github-authentication",
	"microsoft-authentication",
]) {
	await rm(path.join(requestedStage, "extensions", extension), {
		recursive: true,
		force: true,
	});
}
// gulpfile.extensions.ts hardcodes the full list of built-in extensions to
// type-check/compile (a perf optimization over glob-scanning extensions/ on
// every gulp invocation, per its own comment) — it doesn't know we just
// deleted three of those extension directories above, so `npm run
// compile-client`/`gulp compile-extensions` fails outright with "path does
// not exist" for each removed extension's tsconfig.json. Strip their entries
// here so the removal above doesn't break every local dev/run build.
{
	const gulpfileExtensions = path.join(
		requestedStage,
		"build",
		"gulpfile.extensions.ts",
	);
	let gulpfileExtensionsSource = await readFile(gulpfileExtensions, "utf8");
	for (const entry of [
		"\t'extensions/github/tsconfig.json',\n",
		"\t'extensions/github-authentication/tsconfig.json',\n",
		"\t'extensions/microsoft-authentication/tsconfig.json',\n",
	]) {
		gulpfileExtensionsSource = replaceRequired(
			gulpfileExtensionsSource,
			entry,
			"",
			`Code OSS gulpfile.extensions.ts compilations list changed upstream (missing: ${entry.trim()})`,
		);
	}
	await writeFile(gulpfileExtensions, gulpfileExtensionsSource);
}
const copilotBuild = path.join(requestedStage, "build", "lib", "copilot.ts");
const copilotBuildSource = await readFile(copilotBuild, "utf8");
const copilotFunction =
	"export function prepareBuiltInCopilotRipgrepShim(platform: string, arch: string, builtInCopilotExtensionDir: string, appNodeModulesDir: string): void {\n";
if (!copilotBuildSource.includes(copilotFunction)) {
	throw new Error("Code - OSS Copilot packaging hook changed upstream");
}
await writeFile(
	copilotBuild,
	copilotBuildSource.replace(
		copilotFunction,
		`${copilotFunction}\tif (!fs.existsSync(builtInCopilotExtensionDir)) return;\n`,
	),
);
// Keep Code OSS's required chat product metadata for workbench startup, but
// route its global Chat affordances to HitchQuill's local dockable workspace.
const chatActions = path.join(
	requestedStage,
	"src",
	"vs",
	"workbench",
	"contrib",
	"chat",
	"browser",
	"actions",
	"chatActions.ts",
);
const chatActionsSource = await readFile(chatActions, "utf8");
const openChatRun =
	"\toverride async run(accessor: ServicesAccessor, opts?: string | IChatViewOpenOptions): Promise<IChatAgentResult & { type?: 'confirmation' } | undefined> {\n";
if (!chatActionsSource.includes(openChatRun)) {
	throw new Error("Code OSS global chat action changed upstream");
}
await writeFile(
	chatActions,
	chatActionsSource.replace(
		openChatRun,
		// `if (accessor.get(ICommandService))` is always truthy at runtime —
		// accessor.get() never returns a falsy value for a registered
		// service — but its return type is ICommandService, not a boolean
		// literal, so tsgo (the fast checker `npm run compile-client` uses)
		// can't constant-fold the condition and mark the rest of the method
		// unreachable. That distinction matters: an earlier version of this
		// patch used a bare `return undefined;` here, which tsgo treated
		// differently from plain tsc — it stopped applying the original
		// body's own early-return narrowing once that body was unreachable,
		// and the build failed with dozens of spurious "possibly
		// undefined"/"property does not exist" errors deep in code that
		// would never execute. Keeping the original body statically
		// reachable (even though it's always skipped at runtime) avoids
		// relying on tsgo's handling of unreachable-code narrowing, and
		// keeps every import/private helper the original body uses looking
		// genuinely "used" — deleting the body outright trades that bug for
		// a pile of "declared but never read" errors instead.
		`${openChatRun}\t\tif (accessor.get(ICommandService)) {\n\t\t\tawait accessor.get(ICommandService).executeCommand('hitchquill.focus');\n\t\t\treturn undefined;\n\t\t}\n`,
	),
);
const chatParticipantContribution = path.join(
	requestedStage,
	"src",
	"vs",
	"workbench",
	"contrib",
	"chat",
	"browser",
	"chatParticipant.contribution.ts",
);
const chatParticipantSource = await readFile(
	chatParticipantContribution,
	"utf8",
);
const upstreamChatVisibility = "\twhen: ContextKeyExpr.and(\n";
if (!chatParticipantSource.includes(upstreamChatVisibility)) {
	throw new Error("Code OSS Chat view visibility contract changed upstream");
}
await writeFile(
	chatParticipantContribution,
	chatParticipantSource.replace(
		upstreamChatVisibility,
		"\twhen: ContextKeyExpr.and(ContextKeyExpr.equals('hitchquill.showUpstreamChat', true),\n",
	),
);
const agentsActions = path.join(
	requestedStage,
	"src",
	"vs",
	"workbench",
	"contrib",
	"chat",
	"electron-browser",
	"agentSessions",
	"agentSessionsActions.ts",
);
let agentsActionsSource = await readFile(agentsActions, "utf8");
agentsActionsSource = replaceRequired(
	agentsActionsSource,
	"\tasync run(accessor: ServicesAccessor) {\n\t\tconst nativeHostService = accessor.get(INativeHostService);\n\t\tconst workspaceContextService = accessor.get(IWorkspaceContextService);\n\t\tconst folderUri = workspaceContextService.getWorkspace().folders[0]?.uri;\n\t\tawait nativeHostService.openAgentsWindow({ folderUri: folderUri?.scheme === Schemas.file ? folderUri : undefined });\n\t}\n",
	"\tasync run(accessor: ServicesAccessor) {\n\t\tawait accessor.get(ICommandService).executeCommand('hitchquill.openAgentsWorkspace');\n\t}\n",
	"Code OSS Open in Agents action changed upstream",
);
agentsActionsSource = replaceRequired(
	agentsActionsSource,
	"\tasync run(accessor: ServicesAccessor, args?: { folderUri?: UriComponents; sessionResource?: UriComponents }) {\n\t\tconst nativeHostService = accessor.get(INativeHostService);\n\t\tawait nativeHostService.openAgentsWindow(args);\n\t}\n",
	"\tasync run(accessor: ServicesAccessor, _args?: { folderUri?: UriComponents; sessionResource?: UriComponents }) {\n\t\tawait accessor.get(ICommandService).executeCommand('hitchquill.openAgentsWorkspace');\n\t}\n",
	"Code OSS Open Agents Window action changed upstream",
);
await writeFile(agentsActions, agentsActionsSource);
const extensionEnablement = path.join(
	requestedStage,
	"src",
	"vs",
	"workbench",
	"services",
	"extensionManagement",
	"browser",
	"extensionEnablementService.ts",
);
const extensionEnablementSource = await readFile(extensionEnablement, "utf8");
await writeFile(
	extensionEnablement,
	replaceRequired(
		replaceRequired(
			extensionEnablementSource,
			"\tprivate ensureChatExtensionInitialDisabledState(): void {\n",
			"\tprivate ensureChatExtensionInitialDisabledState(): void {\n\t\t// HitchQuill's local extension is the product shell, not an optional account-gated chat add-on.\n\t\tif (this._chatExtensionId === 'hitchquill-dev.hitchquill') {\n\t\t\treturn;\n\t\t}\n",
			"Code OSS chat extension enablement migration changed upstream",
		),
		"\tprivate _isDisabledByUnification(identifier: IExtensionIdentifier): boolean {\n\t\treturn this._extensionUnificationEnabled && identifier.id.toLowerCase() === this._completionsExtensionId;\n\t}\n",
		"\tprivate _isDisabledByUnification(identifier: IExtensionIdentifier): boolean {\n\t\t// HitchQuill intentionally provides local chat and completions in one built-in extension.\n\t\tif (identifier.id.toLowerCase() === 'hitchquill-dev.hitchquill') {\n\t\t\treturn false;\n\t\t}\n\t\treturn this._extensionUnificationEnabled && identifier.id.toLowerCase() === this._completionsExtensionId;\n\t}\n",
		"Code OSS extension unification contract changed upstream",
	),
);
const startupPage = path.join(
	requestedStage,
	"src",
	"vs",
	"workbench",
	"contrib",
	"welcomeGettingStarted",
	"browser",
	"startupPage.ts",
);
const startupPageSource = await readFile(startupPage, "utf8");
await writeFile(
	startupPage,
	replaceRequired(
		replaceRequired(
			startupPageSource,
			"\t\tawait this.lifecycleService.when(LifecyclePhase.Restored);\n",
			"\t\tawait this.lifecycleService.when(LifecyclePhase.Restored);\n\t\tif (this.productService.nameShort === 'HitchQuill Code') {\n\t\t\treturn;\n\t\t}\n",
			"Code OSS startup welcome contract changed upstream",
		),
		"\tprivate tryShowOnboarding(): void {\n",
		"\tprivate tryShowOnboarding(): void {\n\t\tif (this.productService.nameShort === 'HitchQuill Code') {\n\t\t\treturn;\n\t\t}\n",
		"Code OSS onboarding contract changed upstream",
	),
);
// HitchQuill shows the active chat's branch in its own status bar item, so the
// built-in Git branch and sync items would only duplicate it. Hide them unless
// the user turns hitchquill.chat.hideGitStatusBar off.
const gitStatusBar = path.join(
	requestedStage,
	"extensions",
	"git",
	"src",
	"statusbar.ts",
);
const gitStatusBarSource = await readFile(gitStatusBar, "utf8");
await writeFile(
	gitStatusBar,
	replaceRequired(
		replaceRequired(
			gitStatusBarSource,
			"\t\tthis.onDidChange = anyEvent(this.syncStatusBar.onDidChange, this.checkoutStatusBar.onDidChange);\n",
			"\t\tthis.onDidChange = anyEvent(this.syncStatusBar.onDidChange, this.checkoutStatusBar.onDidChange, filterEvent(workspace.onDidChangeConfiguration, e => e.affectsConfiguration('hitchquill.chat.hideGitStatusBar')) as unknown as Event<void>);\n",
			"Code OSS Git status bar commands changed upstream",
		),
		"\t\tif (this.repository.isHidden) {\n\t\t\treturn [];\n\t\t}\n",
		"\t\tif (this.repository.isHidden || workspace.getConfiguration('hitchquill.chat').get<boolean>('hideGitStatusBar', true)) {\n\t\t\treturn [];\n\t\t}\n",
		"Code OSS Git status bar visibility changed upstream",
	),
);
if (process.argv.includes("--copy-node-modules")) {
	await cp(
		path.join(upstream, "node_modules"),
		path.join(requestedStage, "node_modules"),
		{
			recursive: true,
			force: true,
			preserveTimestamps: true,
		},
	);
} else {
	await symlink(
		path.join(upstream, "node_modules"),
		path.join(requestedStage, "node_modules"),
		process.platform === "win32" ? "junction" : "dir",
	);
}

const extensionTarget = path.join(requestedStage, "extensions", "hitchquill");
await rm(extensionTarget, { recursive: true, force: true });
await cp(path.join(overlay, "extension"), extensionTarget, {
	recursive: true,
	filter: (source) => !source.split(path.sep).includes(".hitchquill"),
});
const distributionConfig = await readDistributionJson("config.json");
if (distributionConfig) {
	const configPath = path.join(extensionTarget, "config.json");
	const defaults = JSON.parse(await readFile(configPath, "utf8"));
	await writeFile(
		configPath,
		`${JSON.stringify({ ...defaults, ...distributionConfig }, null, "\t")}\n`,
	);
	console.log("Distribution config.json merged over the extension defaults.");
}
await cp(
	path.join(overlay, "branding"),
	path.join(requestedStage, "resources", "hitchquill"),
	{
		recursive: true,
		force: true,
	},
);
for (const [source, target] of [
	["platform/darwin/code.icns", "resources/darwin/code.icns"],
	["platform/darwin/code.icns", "resources/darwin/hitchquill-workspace.icns"],
	["platform/darwin/disk.icns", "resources/darwin/disk.icns"],
	["platform/win32/code.ico", "resources/win32/code.ico"],
	["platform/win32/code_70x70.png", "resources/win32/code_70x70.png"],
	["platform/win32/code_150x150.png", "resources/win32/code_150x150.png"],
	["platform/win32/inno-big-100.bmp", "resources/win32/inno-big-100.bmp"],
	["platform/win32/inno-small-100.bmp", "resources/win32/inno-small-100.bmp"],
	["platform/linux/code.png", "resources/linux/code.png"],
	["platform/server/code-192.png", "resources/server/code-192.png"],
	["platform/server/code-512.png", "resources/server/code-512.png"],
	["platform/server/favicon.ico", "resources/server/favicon.ico"],
	["metadata/linux/code.desktop", "resources/linux/code.desktop"],
	["metadata/linux/code.appdata.xml", "resources/linux/code.appdata.xml"],
	["metadata/server/manifest.json", "resources/server/manifest.json"],
	[
		"metadata/win32/VisualElementsManifest.xml",
		"resources/win32/VisualElementsManifest.xml",
	],
]) {
	await copyBrandResource(source, target);
}
await cp(
	path.join(overlay, "branding", "platform", "linux", "hicolor"),
	path.join(requestedStage, "resources", "linux", "hicolor"),
	{ recursive: true, force: true },
);

const upstreamProduct = JSON.parse(
	await readFile(path.join(upstream, "product.json"), "utf8"),
);
const productOverlay = JSON.parse(
	await readFile(path.join(overlay, "product.json"), "utf8"),
);
const distributionProduct = await readDistributionJson("product.json");
const product = mergeProduct(
	upstreamProduct,
	distributionProduct
		? deepMerge(productOverlay, distributionProduct)
		: productOverlay,
);
await writeFile(
	path.join(requestedStage, "product.json"),
	`${JSON.stringify(product, null, "\t")}\n`,
);
await writeFile(
	path.join(requestedStage, ".hitchquill-overlay"),
	"Generated by scripts/code-oss-stage.mjs; edit apps/hitchquill-code instead.\n",
);

console.log("HitchQuill extension wired as extensions/hitchquill.");
console.log("Product identity, icons, and Open VSX configuration applied.");

async function readDistributionJson(name) {
	if (!distribution) return undefined;
	try {
		return JSON.parse(await readFile(path.join(distribution, name), "utf8"));
	} catch (error) {
		if (error?.code === "ENOENT") return undefined;
		throw error;
	}
}

function assertSafeStage(stage) {
	const allowedRoot = path.join(overlay, ".build");
	const relative = path.relative(allowedRoot, stage);
	if (
		relative.startsWith("..") ||
		path.isAbsolute(relative) ||
		stage === upstream
	) {
		throw new Error(`Refusing unsafe stage path: ${stage}`);
	}
}

async function assertDirectory(directory) {
	const info = await stat(directory);
	if (!info.isDirectory()) {
		throw new Error(`Expected directory: ${directory}`);
	}
}

async function copyBrandResource(source, target) {
	const destination = path.join(requestedStage, target);
	await mkdir(path.dirname(destination), { recursive: true });
	await cp(path.join(overlay, "branding", source), destination, {
		force: true,
	});
}

function replaceRequired(source, expected, replacement, message) {
	if (!source.includes(expected)) throw new Error(message);
	return source.replace(expected, replacement);
}
