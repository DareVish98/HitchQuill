import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { mergeProduct } from "../../../scripts/code-oss-merge-product.mjs";

const repo = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../..",
);

test("overlay replaces identity and removes Microsoft service configuration", () => {
	const result = mergeProduct(
		{
			nameShort: "Code - OSS",
			applicationName: "code-oss",
			telemetryEndpoint: "https://example.microsoft.com",
			defaultChatAgent: { extensionId: "GitHub.copilot" },
			voiceWsUrl: "wss://example.microsoft.com",
			builtInExtensions: [{ name: "microsoft.extension" }],
			nested: { retained: true },
		},
		{
			nameShort: "HitchQuill Code",
			applicationName: "hitchquill-code",
			extensionsGallery: { serviceUrl: "https://open-vsx.org/vscode/gallery" },
			builtInExtensions: [],
			defaultChatAgent: {
				extensionId: "hitchquill-dev.hitchquill",
				chatExtensionId: "hitchquill-dev.hitchquill",
			},
		},
	);

	assert.equal(result.nameShort, "HitchQuill Code");
	assert.equal(result.applicationName, "hitchquill-code");
	assert.equal(result.telemetryEndpoint, undefined);
	assert.equal(
		result.defaultChatAgent.extensionId,
		"hitchquill-dev.hitchquill",
	);
	assert.equal(
		result.defaultChatAgent.chatExtensionId,
		"hitchquill-dev.hitchquill",
	);
	assert.equal(result.voiceWsUrl, undefined);
	assert.deepEqual(result.builtInExtensions, []);
	assert.equal(result.nested.retained, true);
	assert.match(
		result.extensionsGallery.serviceUrl,
		/^https:\/\/open-vsx\.org\//,
	);
});

test("overlay cannot re-enable built-in extension auto updates", () => {
	const result = mergeProduct(
		{ builtInExtensionsEnabledWithAutoUpdates: ["GitHub.copilot-chat"] },
		{ builtInExtensionsEnabledWithAutoUpdates: ["another.extension"] },
	);
	assert.deepEqual(result.builtInExtensionsEnabledWithAutoUpdates, []);
});

test("Databricks profile settings never persist credentials", async () => {
	const extension = JSON.parse(
		await readFile(
			new URL("../extension/package.json", import.meta.url),
			"utf8",
		),
	);
	const properties = extension.contributes.configuration.properties;
	assert.equal(properties["hitchquill.provider.kind"].default, "local");
	assert.equal(properties["hitchquill.provider.localServer"].default, "ollama");
	assert.equal(properties["hitchquill.provider.allowExternal"].default, false);
	assert.deepEqual(properties["hitchquill.provider.databricksAuth"].enum, [
		"cli",
		"pat",
		"oauth-m2m",
		"oauth-user",
	]);
	assert.equal(properties["hitchquill.provider.databricksAuth"].default, "cli");
	assert.equal(
		properties["hitchquill.provider.databricksEndpointPrefix"].default,
		"databricks-",
	);
	assert.equal(
		properties["hitchquill.provider.databricksEndpointTask"].default,
		"llm/v1/chat",
	);
	assert.equal(
		properties["hitchquill.provider.databricksClientSecret"],
		undefined,
	);
	assert.equal(properties["hitchquill.provider.apiKey"], undefined);
	const commands = extension.contributes.commands.map(({ command }) => command);
	assert.ok(commands.includes("hitchquill.setApiKey"));
	assert.ok(commands.includes("hitchquill.configureLocalProvider"));
	assert.ok(commands.includes("hitchquill.setOAuthClientSecret"));
	assert.ok(commands.includes("hitchquill.testProvider"));
	assert.ok(commands.includes("hitchquill.selectModel"));
	assert.ok(commands.includes("hitchquill.manageCustomAgents"));
});

test("custom-agent management remains daemon-backed and policy-validated", async () => {
	const [agents, rpc] = await Promise.all([
		readFile(new URL("../extension/src/agents.ts", import.meta.url), "utf8"),
		readFile(new URL("../extension/src/rpc.ts", import.meta.url), "utf8"),
	]);
	assert.match(agents, /this\.daemon\.saveCustomAgent/);
	assert.match(agents, /this\.daemon\.duplicateCustomAgent/);
	assert.match(agents, /this\.daemon\.validateCustomAgent/);
	assert.match(rpc, /listCustomAgents/);
});

test("default chat contract resolves to HitchQuill local participant without sign-in", async () => {
	const [product, extension] = await Promise.all([
		readFile(new URL("../product.json", import.meta.url), "utf8").then(
			JSON.parse,
		),
		readFile(
			new URL("../extension/package.json", import.meta.url),
			"utf8",
		).then(JSON.parse),
	]);
	assert.equal(
		product.defaultChatAgent.extensionId,
		`${extension.publisher}.${extension.name}`,
	);
	assert.equal(
		product.defaultChatAgent.chatExtensionId,
		`${extension.publisher}.${extension.name}`,
	);
	assert.ok(extension.enabledApiProposals.includes("defaultChatParticipant"));
	assert.ok(
		extension.contributes.chatParticipants.some(
			(participant) =>
				participant.id === "hitchquill.local" && participant.isDefault === true,
		),
	);
	assert.equal(
		extension.contributes.configurationDefaults["chat.titleBar.signIn.enabled"],
		false,
	);
	assert.equal(
		extension.contributes.configurationDefaults[
			"workbench.activity.showAccounts"
		],
		false,
	);
	assert.equal(
		extension.contributes.configurationDefaults["workbench.startupEditor"],
		"none",
	);
	assert.equal(
		extension.contributes.configurationDefaults["chat.disableAIFeatures"],
		true,
	);
	for (const view of extension.contributes.views.hitchquill.slice(1)) {
		assert.equal(view.visibility, "collapsed");
	}
	for (const provider of Object.values(product.defaultChatAgent.provider)) {
		assert.equal(provider.id, "hitchquill-local");
	}
});

test("checked-in HitchQuill identity assets have required formats and dimensions", async () => {
	const branding = path.join(repo, "apps/hitchquill-code/branding");
	const manifest = JSON.parse(
		await readFile(path.join(branding, "assets-manifest.json"), "utf8"),
	);
	const source = await readFile(path.join(branding, "source/hq/HQ-app.png"));
	assert.equal(sha256(source), manifest.approvedSourceSha256);
	assert.deepEqual(pngSize(source), [1024, 1024]);

	for (const size of [16, 24, 32, 48, 64, 128, 256, 512]) {
		const png = await readFile(
			path.join(
				branding,
				`platform/linux/hicolor/${size}x${size}/apps/hitchquill-code.png`,
			),
		);
		assert.deepEqual(pngSize(png), [size, size]);
	}
	assert.deepEqual(
		pngSize(
			await readFile(path.join(branding, "platform/win32/code_70x70.png")),
		),
		[70, 70],
	);
	assert.deepEqual(
		pngSize(
			await readFile(path.join(branding, "platform/win32/code_150x150.png")),
		),
		[150, 150],
	);

	const ico = await readFile(path.join(branding, "platform/win32/code.ico"));
	assert.equal(ico.readUInt16LE(0), 0);
	assert.equal(ico.readUInt16LE(2), 1);
	assert.equal(ico.readUInt16LE(4), 7);
	const icoSizes = new Set();
	for (let index = 0; index < ico.readUInt16LE(4); index++) {
		const width = ico[6 + index * 16] || 256;
		const height = ico[7 + index * 16] || 256;
		assert.equal(width, height);
		icoSizes.add(width);
	}
	assert.deepEqual(icoSizes, new Set([16, 24, 32, 48, 64, 128, 256]));

	for (const name of ["code.icns", "disk.icns"]) {
		const icns = await readFile(path.join(branding, "platform/darwin", name));
		assert.equal(icns.subarray(0, 4).toString("ascii"), "icns");
		assert.ok(icns.includes(Buffer.from("ic10")));
	}
	assert.deepEqual(
		pngSize(
			await readFile(path.join(branding, "platform/server/code-192.png")),
		),
		[192, 192],
	);
	assert.deepEqual(
		pngSize(
			await readFile(path.join(branding, "platform/server/code-512.png")),
		),
		[512, 512],
	);
});

test("packaging and client metadata reference HitchQuill-owned identity", async () => {
	const [stage, extension, activity, rider, linuxDesktop, windowsManifest] =
		await Promise.all([
			readFile(path.join(repo, "scripts/code-oss-stage.mjs"), "utf8"),
			readFile(
				path.join(repo, "apps/hitchquill-code/extension/package.json"),
				"utf8",
			),
			readFile(
				path.join(repo, "apps/hitchquill-code/extension/media/activity.svg"),
				"utf8",
			),
			readFile(
				path.join(
					repo,
					"apps/rider-plugin/src/main/resources/META-INF/plugin.xml",
				),
				"utf8",
			),
			readFile(
				path.join(
					repo,
					"apps/hitchquill-code/branding/metadata/linux/code.desktop",
				),
				"utf8",
			),
			readFile(
				path.join(
					repo,
					"apps/hitchquill-code/branding/metadata/win32/VisualElementsManifest.xml",
				),
				"utf8",
			),
		]);
	assert.match(stage, /platform\/darwin\/code\.icns/);
	assert.match(stage, /resources\/darwin\/hitchquill-workspace\.icns/);
	const electronPackaging = await readFile(
		path.join(repo, "vendor/code-oss/build/lib/electron.ts"),
		"utf8",
	);
	assert.match(
		electronPackaging,
		/darwinBundleDocumentType\(\['code-workspace'\], 'hitchquill-workspace'/,
	);
	assert.match(stage, /platform\/win32\/code\.ico/);
	assert.match(stage, /platform\/linux\/code\.png/);
	assert.match(stage, /platform\/server\/favicon\.ico/);
	assert.match(stage, /hitchquill\.chat\.hideGitStatusBar/);
	assert.match(stage, /executeCommand\('hitchquill\.focus'\)/);
	assert.match(stage, /executeCommand\('hitchquill\.openAgentsWorkspace'\)/);
	assert.match(stage, /hitchquill\.showUpstreamChat/);
	assert.match(
		stage,
		/this\._chatExtensionId === 'hitchquill-dev\.hitchquill'/,
	);
	assert.match(
		stage,
		/identifier\.id\.toLowerCase\(\) === 'hitchquill-dev\.hitchquill'/,
	);
	assert.match(stage, /this\.productService\.nameShort === 'HitchQuill Code'/);
	assert.match(stage, /"github-authentication"/);
	assert.match(stage, /"microsoft-authentication"/);
	assert.equal(JSON.parse(extension).icon, "media/icon.png");
	assert.match(
		JSON.parse(extension).contributes.viewsContainers.activitybar[0].icon,
		/activity\.svg$/,
	);
	assert.match(activity, /currentColor/);
	assert.doesNotMatch(activity, /#C5C5C5|comment-discussion/);
	assert.match(rider, /icon="\/icons\/hitchquillToolWindow\.svg"/);
	assert.match(linuxDesktop, /^Icon=@@ICON@@$/m);
	assert.match(windowsManifest, /ShortDisplayName="HitchQuill Code"/);
	assert.doesNotMatch(
		`${linuxDesktop}\n${windowsManifest}`,
		/Code - OSS|Visual Studio Code/,
	);
});

test("packaged macOS application uses the generated HitchQuill icon when present", async (t) => {
	const app = path.join(
		repo,
		"apps/hitchquill-code/.build/VSCode-darwin-arm64/HitchQuill Code.app",
	);
	const plistPath = path.join(app, "Contents/Info.plist");
	try {
		await access(plistPath);
	} catch {
		t.skip("macOS application has not been packaged on this host");
		return;
	}
	const plist = await readFile(plistPath);
	assert.ok(plist.includes(Buffer.from("dev.hitchquill.code")));
	assert.ok(plist.includes(Buffer.from("HitchQuill Code.icns")));
	const packaged = await readFile(
		path.join(app, "Contents/Resources/HitchQuill Code.icns"),
	);
	const canonical = await readFile(
		path.join(repo, "apps/hitchquill-code/branding/platform/darwin/code.icns"),
	);
	assert.equal(sha256(packaged), sha256(canonical));
});

test("macOS release signing requires stable production identity", async () => {
	const [product, signing, credentialDocs] = await Promise.all([
		readFile(path.join(repo, "apps/hitchquill-code/product.json"), "utf8"),
		readFile(path.join(repo, "scripts/sign-release.sh"), "utf8"),
		readFile(path.join(repo, "docs/macos-credentials.md"), "utf8"),
	]);
	assert.equal(
		JSON.parse(product).darwinBundleIdentifier,
		"dev.hitchquill.code",
	);
	assert.match(signing, /Developer ID Application:/);
	assert.match(signing, /TeamIdentifier=\$APPLE_TEAM_ID/);
	assert.match(signing, /anchor apple generic/);
	assert.match(signing, /Signature=adhoc/);
	assert.match(credentialDocs, /HitchQuill Code Safe Storage/);
	assert.match(credentialDocs, /HitchQuill Code Key/);
	assert.doesNotMatch(signing, /set-key-partition-list/);
});

test("staged Code OSS platform resources contain no upstream app icon", async (t) => {
	const staged = path.join(
		repo,
		"apps/hitchquill-code/.build/code-oss/resources",
	);
	try {
		await access(staged);
	} catch {
		t.skip("Code OSS has not been staged on this host");
		return;
	}
	for (const [target, source] of [
		["darwin/code.icns", "platform/darwin/code.icns"],
		["win32/code.ico", "platform/win32/code.ico"],
		["win32/code_70x70.png", "platform/win32/code_70x70.png"],
		["win32/code_150x150.png", "platform/win32/code_150x150.png"],
		["linux/code.png", "platform/linux/code.png"],
		["server/favicon.ico", "platform/server/favicon.ico"],
		["server/code-192.png", "platform/server/code-192.png"],
		["server/code-512.png", "platform/server/code-512.png"],
	]) {
		const [actual, expected] = await Promise.all([
			readFile(path.join(staged, target)),
			readFile(path.join(repo, "apps/hitchquill-code/branding", source)),
		]);
		assert.equal(sha256(actual), sha256(expected), target);
	}
	const webManifest = await readFile(
		path.join(staged, "server/manifest.json"),
		"utf8",
	);
	assert.match(webManifest, /"name": "HitchQuill Code"/);
	assert.doesNotMatch(webManifest, /Code - OSS|Visual Studio Code/);
});

function pngSize(buffer) {
	assert.equal(buffer.subarray(1, 4).toString("ascii"), "PNG");
	return [buffer.readUInt32BE(16), buffer.readUInt32BE(20)];
}

function sha256(buffer) {
	return createHash("sha256").update(buffer).digest("hex");
}
