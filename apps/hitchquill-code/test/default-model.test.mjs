import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const config = read("../extension/src/modelConfiguration.ts");
const chat = read("../extension/src/chat.ts");
const multi = read("../extension/src/multiChat.ts");
const web = read("../extension/media/chat.js");
const pkg = JSON.parse(read("../extension/package.json"));
const setting =
	pkg.contributes.configuration.properties?.["hitchquill.defaultModel"] ??
	[]
		.concat(pkg.contributes.configuration)
		.map((c) => c.properties?.["hitchquill.defaultModel"])
		.find(Boolean);

test("the default model is a user-only setting a project cannot override", () => {
	assert.equal(setting.scope, "application");
	assert.equal(setting.default, "");
});

test("a new chat starts on the user's default before the project's model", () => {
	assert.match(
		config,
		/defaultNewChatModel\(\)[^{]*\{\s*return userDefaultChatModel\(\) \|\| configuredChatModel\(\);/,
	);
	assert.match(multi, /return defaultNewChatModel\(\)/);
	assert.match(chat, /defaultNewChatModel\(\)/);
});

test("Make default saves the chat's model at user level and reports it back", () => {
	assert.match(
		config,
		/"defaultModel", modelId, vscode\.ConfigurationTarget\.Global/,
	);
	assert.match(chat, /message\.type === "setDefaultModel"/);
	assert.match(chat, /setUserDefaultChatModel\(chosen\)/);
	assert.match(chat, /isDefault:/);
	assert.match(web, /type: "setDefaultModel"/);
	assert.match(web, /data\.isDefault/);
});

test("new chats can start on a permission mode the user picks, user-level only", () => {
	const ext = read("../extension/src/extension.ts");
	const draftStore = read("../extension/src/draftStore.ts");
	const perm =
		pkg.contributes.configuration.properties?.[
			"hitchquill.defaultPermissionMode"
		] ??
		[]
			.concat(pkg.contributes.configuration)
			.map((c) => c.properties?.["hitchquill.defaultPermissionMode"])
			.find(Boolean);
	assert.equal(perm.scope, "application");
	assert.equal(perm.default, "review");
	assert.ok(perm.enum.includes("unrestricted"));
	assert.match(multi, /permissionMode: defaultNewChatPermissionMode\(\)/);
	// Business can pick a mode too: it starts on accept-edits until they do.
	assert.match(
		config,
		/if \(isBusiness\(\)\)\s*return valid\(setting\?\.globalValue\)/,
	);
	assert.match(ext, /\(isBusiness\(\) \? "acceptEdits" : "review"\)/);
	assert.match(draftStore, /permissionMode: defaults\.permissionMode/);
	// Unrestricted is never set without a confirmation.
	assert.match(ext, /Make unrestricted the default/);
	assert.ok(
		pkg.contributes.commands.some(
			(c) => c.command === "hitchquill.setDefaultPermissionMode",
		),
	);
});

test("Make default saves the thinking effort with the model, and follows the effort", () => {
	const effortSetting = []
		.concat(pkg.contributes.configuration)
		.map((c) => c.properties?.["hitchquill.defaultEffort"])
		.find(Boolean);
	assert.equal(effortSetting.scope, "application");
	assert.equal(effortSetting.default, "");
	assert.deepEqual(effortSetting.enum, [
		"",
		"none",
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
	]);
	// the effort is saved with the model, only for a model that has one
	assert.match(
		config,
		/"defaultEffort",\s*DEFAULT_EFFORTS\.includes\(effort\)/,
	);
	assert.match(
		chat,
		/hasEffort = this\.reasoningEffortModels\.has\(chosen\);\s*if \(hasEffort\) await setUserDefaultEffort\(this\.draft\.effort \?\? "none"\)/,
	);
	// the button is "default" only while the model AND its effort are the saved ones
	assert.match(
		chat,
		/label === userDefaultChatModel\(\) &&\s*this\.effortIsDefault\(label\)/,
	);
	assert.match(
		chat,
		/\(this\.draft\.effort \?\? "none"\) === \(userDefaultEffort\(\) \|\| "none"\)/,
	);
	// changing the effort tells the page, which re-enables the button
	assert.match(
		chat,
		/this\.draft\.effort = message\.effort;[\s\S]{0,120}this\.postModel\(\);/,
	);
	// a new chat on the default model starts with the saved effort
	assert.match(
		chat,
		/this\.draft\.effort === undefined &&\s*model === userDefaultChatModel\(\) &&\s*levels\.includes\(userDefaultEffort\(\) as ReasoningEffort\)/,
	);
});

test("Configure Auto is a button in the model menu, not only a link on the Auto row", () => {
	assert.match(chat, /id="model-configure-auto"/);
	assert.match(chat, /Configure Auto…<\/button>/);
	assert.match(
		web,
		/getElementById\("model-configure-auto"\)[\s\S]{0,400}type: "configureAuto"/,
	);
	assert.match(web, /modelConfigureAuto\.hidden = true/);
});

test("a chat opened from a session says which model it is on, even if the page was ready first", () => {
	const open = chat.slice(
		chat.indexOf("private async openSessionImpl("),
		chat.indexOf("this.loadedSession = session;"),
	);
	assert.ok(open.length > 0);
	// the model comes from the saved chat, and the page is told right after
	assert.match(
		open,
		/this\.draft\.model = session\.activeModel \|\| this\.draft\.model;/,
	);
	assert.match(
		open,
		/this\.persistDraft\(\);[\s\S]*this\.postModel\(\);\s*this\.postEffort\(\);\s*this\.postPermissionMode\(\);\s*this\.post\(\{ type: "modeChanged", mode: this\.draft\.mode \}\);/,
	);
});

test("a chat of an orchestration opens in the mode the orchestration was started in", () => {
	const open = chat.slice(
		chat.indexOf("private async openSessionImpl("),
		chat.indexOf("this.loadedSession = session;"),
	);
	// Inherit from the session only when no permission choice was saved.
	assert.match(
		open,
		/orchestrationPermissionMode\(\s*session\.contextMetadata,?\s*\)/,
	);
	assert.match(open, /this\.draft\.permissionMode === undefined/);
	assert.match(open, /this\.draft\.permissionMode = orchestrationMode;/);
	// and the page is told, so the picker is right if it was ready first
	assert.match(open, /this\.postPermissionMode\(\);/);
	// only the modes the picker has are taken
	assert.match(
		chat,
		/value === "review" \|\|\s*value === "acceptEdits" \|\|\s*value === "sandbox" \|\|\s*value === "allowlist" \|\|\s*value === "unrestricted"/,
	);
});
