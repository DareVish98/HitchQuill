import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (name) =>
	readFileSync(new URL(`../extension/${name}`, import.meta.url), "utf8");

test("business chats accept file edits without asking; commands still follow the policy", () => {
	const helper = read("src/businessPermissions.ts");
	assert.match(helper, /pickerMode === undefined && isBusiness\(\)/);
	for (const file of ["src/chat.ts", "src/multiChat.ts"]) {
		const source = read(file);
		assert.match(source, /daemonPermissionMode\(/);
		assert.doesNotMatch(source, /toDaemonPermissionMode\(/);
	}
});

test("people can send feedback from the HitchQuill menu", () => {
	const service = read("src/editionService.ts");
	assert.match(
		read("src/businessHomeLogic.ts"),
		/label: "Send feedback",[\s\S]*?command: "hitchquill\.sendFeedback"/,
	);
	assert.match(service, /\/v1\/feedback/);
	assert.match(service, /registerCommand\("hitchquill\.sendFeedback"/);
	const pkg = JSON.parse(read("package.json"));
	assert.ok(
		pkg.contributes.commands.some(
			(c) => c.command === "hitchquill.sendFeedback",
		),
	);
});

test("the dashboard opens from the HitchQuill menu, the business rail and the palette", () => {
	assert.match(
		read("src/businessHomeLogic.ts"),
		/command: "hitchquill\.openDashboard"/,
	);
	assert.match(
		read("src/editionService.ts"),
		/registerCommand\("hitchquill\.openDashboard"/,
	);
	assert.match(
		read("src/librarySections.ts"),
		/command: "hitchquill\.openDashboard"/,
	);
	const pkg = JSON.parse(read("package.json"));
	assert.ok(
		pkg.contributes.commands.some(
			(c) => c.command === "hitchquill.openDashboard",
		),
	);
});

test("admins can switch views even when the server says business", () => {
	const service = read("src/editionService.ts");
	assert.match(service, /get canSwitchView\(\)/);
	assert.match(service, /KEY\.admin\) === true/);
	assert.match(
		service,
		/if \(view === "developer" && !this\.canSwitchView\) return false/,
	);
	assert.match(service, /roles\.includes\("admin"\)/);
});

test("business users see the chat navigator first, and still have the Library", () => {
	const pkg = JSON.parse(read("package.json"));
	assert.equal(pkg.contributes.views.hitchquillLibrary[0].when, undefined);
	const service = read("src/editionService.ts");
	assert.match(
		service,
		/shellOn\(\)\s*\?\s*"hitchquill\.shell\.layout"\s*:\s*"workbench\.view\.extension\.hitchquill"/,
	);
	assert.doesNotMatch(
		service,
		/"workbench\.view\.extension\.hitchquillLibrary"/,
	);
	assert.match(
		read("src/businessHomeLogic.ts"),
		/label: "Chats",[\s\S]*?command: "workbench\.view\.extension\.hitchquill"/,
	);
	const rail = read("src/librarySections.ts");
	assert.doesNotMatch(rail, /"Chats", "Your conversations"/);
	assert.match(rail, /"Connectors", "Switch tools on or off"/);
});

test("a business user's unreadable history is set aside automatically, never deleted", () => {
	const source = read("src/extension.ts");
	assert.match(source, /readiness\.errorCode === "SESSION_STORE_KEY_MISMATCH"/);
	assert.match(source, /daemon\s*\.archiveUnreadableHistory\(true\)/);
	// A locked keychain (key missing) is not archived: the key may come back.
	assert.doesNotMatch(source, /errorCode === "SESSION_STORE_KEY_MISSING"/);
});

test("business: Send feedback closes the Library list, and the navigator has a Library button", () => {
	const rail = read("src/librarySections.ts");
	assert.match(
		rail,
		/\[\.\.\.BUSINESS_SECTIONS, DASHBOARD_SECTION, FEEDBACK_SECTION\]/,
	);
	assert.match(rail, /tab: "feedback",\s*label: "My feedback"/);
	const pkg = JSON.parse(read("package.json"));
	const button = pkg.contributes.menus["view/title"].find(
		(entry) =>
			entry.command === "hitchquill.openLibrary" &&
			entry.when ===
				"view == hitchquill.chat && hitchquill.edition == 'business'",
	);
	assert.ok(button, "Library button in the chat navigator title bar");
});

test("business windows open on the chat navigator, and keep the permission picker", () => {
	const service = read("src/editionService.ts");
	const focus = service.indexOf('"workbench.view.extension.hitchquill"');
	const gate = service.indexOf("if (!first || !restore)");
	assert.ok(focus > service.indexOf("}", gate), "focus runs on every launch");
	assert.doesNotMatch(
		read("media/chat.js"),
		/permissionChip\.style\.display = "none"/,
	);
});

test("the permission picker has a real Accept edits option, shown for business chats by default", () => {
	const chat = read("src/chat.ts");
	assert.match(chat, /<option value="acceptEdits">Accept edits<\/option>/);
	assert.match(chat, /if \(mode === "acceptEdits"\) return "acceptEdits"/);
	assert.match(
		chat,
		/mode === undefined && isBusiness\(\)\) return "acceptEdits"/,
	);
	assert.doesNotMatch(chat, /if \(mode === "acceptEdits"\) return "sandbox"/);
});

test("the Library never lets anyone edit the server address; it only opens the website", () => {
	const page = read("media/library.js");
	const host = read("src/library.ts");
	assert.doesNotMatch(
		page,
		/Save Server|artifact-server-input|toggleServerPanel/,
	);
	assert.doesNotMatch(host, /setArtifactServer|saveArtifactServer/);
	assert.match(
		page,
		/button\("Open HitchQuill website", \(\) => act\("openWebsite"\)/,
	);
	assert.match(host, /case "openWebsite":/);
});

test("the upstream editor's Agents window is gone: nothing creates it, no recents entry", () => {
	const vendor = (path) =>
		readFileSync(
			new URL(`../../../vendor/code-oss/${path}`, import.meta.url),
			"utf8",
		);
	assert.doesNotMatch(
		vendor(
			"src/vs/workbench/contrib/chat/electron-browser/chat.contribution.ts",
		),
		/OpenChatSessionInAgentsWindowAction/,
	);
	assert.doesNotMatch(
		vendor("src/vs/platform/windows/electron-main/windowsMainService.ts"),
		/openAgentsWindow|ensureAgentsWindow/,
	);
	assert.match(
		vendor("src/vs/platform/native/electron-main/nativeHostMainService.ts"),
		/async openAgentsWindow\(_windowId[^)]*\): Promise<void> \{\s*\}/,
	);
	assert.doesNotMatch(
		vendor("src/vs/code/electron-main/app.ts"),
		/args\['agents'\]/,
	);
	assert.doesNotMatch(
		vendor("src/vs/platform/environment/node/argv.ts"),
		/'agents':/,
	);
	const recents = vendor(
		"src/vs/platform/workspaces/electron-main/workspacesHistoryMainService.ts",
	);
	assert.match(recents, /withoutAgentSessionsWorkspaces/);
	assert.doesNotMatch(recents, /Agents Window/);
});

test("side chats and forks cannot pile up, and any chat can be deleted on its own", () => {
	const chat = read("src/chat.ts");
	assert.match(chat, /this\.forking \?\?= this\.forkOnce\(/);
	const multi = read("src/multiChat.ts");
	// A draft fork nobody has typed in is reopened, not duplicated.
	assert.match(multi, /item\.forkedFromDraftId === source\.id/);
	// A draft forked with the Fork command is a Fork, not a "Side chat".
	assert.match(multi, /await this\.openDraftFork\(source\.state, false\)/);
	assert.match(multi, /async deleteCurrentChat\(\)/);
	assert.match(multi, /side chat\$\{/);
	assert.match(read("src/extension.ts"), /"hitchquill\.deleteCurrentChat"/);
	const pkg = JSON.parse(read("package.json"));
	assert.ok(
		pkg.contributes.commands.some(
			(c) => c.command === "hitchquill.deleteCurrentChat",
		),
	);
	const menus = pkg.contributes.menus["editor/title"].filter(
		(entry) => entry.command === "hitchquill.deleteCurrentChat",
	);
	assert.equal(menus.length, 1);
	// The confirmation says what goes with a chat that has others made from it.
	assert.match(read("media/launcher.js"), /and the \$\{madeFromIt\} chat/);
	// The Chats list asks before deleting any row, including children.
	assert.doesNotMatch(
		read("media/launcher.js"),
		/confirmingDeleteId === item\.id && keyPrefix === "chat"/,
	);
});

test("a side chat or fork opens beside the chat; the original keeps its tab", () => {
	const chat = read("src/chat.ts");
	const body = chat.slice(chat.indexOf("private async forkOnce("));
	const fork = body.slice(0, body.indexOf("\n\t}\n"));
	assert.match(fork, /"hitchquill\.openChatSessionBeside",\s*fork\.id/);
	assert.doesNotMatch(fork, /this\.openSession\(fork\.id\)/);
	assert.match(read("src/extension.ts"), /"hitchquill\.openChatSessionBeside"/);
	// The "also has N side chats" count does not count the chat itself.
	assert.match(
		read("src/multiChat.ts"),
		/descendantIds\(current\.boundSessionId\)\.length - 1/,
	);
});

test("a side chat left over the original chat's tab is separated, and ids never alias", () => {
	const multi = read("src/multiChat.ts");
	assert.match(multi, /private async repairClashingDrafts\(\)/);
	assert.match(
		multi,
		/draft\.sessionId\s*&&\s*draft\.sessionId !== draft\.id\s*&&\s*known\.has\(draft\.id\)/,
	);
	assert.match(multi, /void this\.repairClashingDrafts\(\)/);
	// A tab bound to another session is not "this chat" just because its draft id matches.
	assert.match(
		multi,
		/!controller\.boundSessionId\s*&&\s*controller\.draftId === sessionId/,
	);
});

test("deleting a chat also closes its tab when the editor never revived the panel", () => {
	const multi = read("src/multiChat.ts");
	assert.match(
		multi,
		/private async closeUnrevivedTabs\(deleted: DraftChatState\[\]\)/,
	);
	assert.match(multi, /await this\.closeUnrevivedTabs\(/);
	assert.match(multi, /staleWebviewTabs\(MultiChatManager\.panelType\)/);
});

test("switching to the business view resets chats to Auto and accept-edits, and locks the model label", () => {
	const chat = read("src/chat.ts");
	assert.match(chat, /onEditionChanged\(/);
	assert.match(
		chat,
		/this\.draft\.model = "";\s*this\.draft\.permissionMode = "acceptEdits"/,
	);
	assert.match(
		chat,
		/id="model-auto"[^>]*title="Model selection: locked by your admin/,
	);
});

test("the HitchQuill menu cannot be opened twice, and the chat list has a Library button", () => {
	// The Menu is one Home tab: a second request brings it forward.
	assert.match(
		read("src/businessHome.ts"),
		/if \(this\.panel\) \{\s*this\.panel\.reveal\(/,
	);
	const launcher = read("media/launcher.js");
	assert.match(launcher, /id="businessLibrary"/);
	assert.match(launcher, /\["businessLibrary", "library"\]/);
});

test("files with no app of their own open in the editor, not an error dialog", () => {
	const helper = read("src/openFile.ts");
	assert.match(helper, /showTextDocument/);
	for (const file of ["src/chat.ts", "src/library.ts"])
		assert.match(read(file), /openFileForUser\(item\.path\)/);
});

test("a business window opens on the chat navigator even if it was left on another sidebar", () => {
	const layout = readFileSync(
		new URL(
			"../../../vendor/code-oss/src/vs/workbench/browser/layout.ts",
			import.meta.url,
		),
		"utf8",
	);
	assert.match(layout, /workbench\.activityBar\.location'\) === 'hidden'/);
});

test("a file published from a chat is not offered for publishing again under Made in chats", () => {
	const library = read("src/library.ts");
	assert.match(library, /path\.endsWith\(`\/\$\{known\}`\)/);
});

test("a same-named file of a different size is not taken for the published one", () => {
	const library = read("src/library.ts");
	assert.match(library, /fingerprint\(path\) === artifact\.sourceSha256/);
	assert.match(read("../../agent-daemon/src/server.ts"), /sourceSizeBytes/);
});

test("published rows say when the file was edited and offer an update when it changed since publishing", () => {
	const ui = read("media/library.js");
	assert.match(ui, /Edited since publishing/);
	assert.match(ui, /file edited \$\{timeAgo\(artifact\.editedAt\)\}/);
	assert.match(ui, /"Publish update"/);
	assert.match(read("src/library.ts"), /editedSincePublishing/);
});

test("every edition has a My feedback section at the end of the Library, with text and several attachments", () => {
	const ui = read("media/library.js");
	assert.match(ui, /id: "feedback",\s*label: "My feedback"/);
	assert.match(ui, /"usage",\s*"notifications",\s*"feedback",\s*\]/);
	assert.match(ui, /type: "file",\s*multiple: ""/);
	assert.match(ui, /onpaste/);
	assert.match(ui, /act\("sendFeedback"/);
	const sections = read("src/librarySections.ts");
	assert.match(sections, /tab: "feedback",\s*label: "My feedback"/);
	assert.doesNotMatch(sections, /command: "hitchquill\.sendFeedback"/);
	assert.match(
		read("src/library.ts"),
		/"history",\s*"notifications",\s*"feedback",\s*\] as const/,
	);
	assert.match(read("src/editionService.ts"), /submitFeedback\(/);
});

test("My feedback is a conversation: the sender can add to an item and answer the team", () => {
	const ui = read("media/library.js");
	assert.match(ui, /act\("replyFeedback", \{ id, text \}\)/);
	// Unsent text survives a refresh of the list, and a failed send keeps it.
	assert.match(ui, /feedbackReplies\.drafts\.set\(item\.id/);
	assert.match(ui, /message\.type === "feedbackReplySent"/);
	assert.match(ui, /reply\.author === "user" \? "You"/);
	assert.match(read("src/library.ts"), /case "replyFeedback":/);
	const service = read("src/editionService.ts");
	assert.match(service, /replyToFeedback\(/);
	assert.match(
		service,
		/\/v1\/feedback\/\$\{encodeURIComponent\(id\)\}\/replies/,
	);
});

test("business windows have no tab strip (the top bar is the way around), and Fork is the one way to branch a chat", () => {
	assert.match(read("src/edition.ts"), /"workbench\.editor\.showTabs": "none"/);
	const pkg = JSON.parse(read("package.json"));
	const commands = pkg.contributes.commands.map((entry) => entry.command);
	for (const gone of [
		"hitchquill.sideChat",
		"hitchquill.chatMenu.sideChat",
		"hitchquill.openCurrentChatToSide",
	])
		assert.ok(!commands.includes(gone), `${gone} was removed`);
	const fork = pkg.contributes.commands.find(
		(entry) => entry.command === "hitchquill.forkCurrentChat",
	);
	assert.equal(fork.icon, "$(repo-forked)");
	assert.ok(
		pkg.contributes.menus["editor/title"].some(
			(entry) =>
				entry.command === "hitchquill.forkCurrentChat" &&
				entry.group.startsWith("navigation"),
		),
	);
	assert.doesNotMatch(read("media/chat-ui.mjs"), /\/sidechat/);
	const manager = read("src/multiChat.ts");
	assert.match(manager, /workbench\.action\.moveEditorToRightGroup/);
	assert.doesNotMatch(manager, /This chat is the only one open/);
});

test("Made for you: Markdown opens rendered for business users, rows with the same name show their folder, the list comes from the record", () => {
	assert.match(read("src/openFile.ts"), /markdown\.showPreview/);
	assert.match(read("media/review.js"), /other\.title === item\.title/);
	const chat = read("src/chat.ts");
	assert.match(chat, /listRecordedDeliverables\(id\)/);
	assert.match(chat, /existsSync\(item\.path\)/);
	assert.match(read("src/extension.ts"), /setDeveloperView\(!isBusiness\(\)\)/);
});

test("a business chat's empty state offers document examples, a developer's keeps the code ones", () => {
	const chat = read("src/chat.ts");
	// Document examples for business, and for a developer with no folder open.
	assert.match(chat, /\$\{emptyStarters\(this\.usesOwnFolder\(\)\)\}/);
	const body = chat.slice(chat.indexOf("export function emptyStarters"));
	const business = body.slice(0, body.indexOf(": [\n\t\t\t\t["));
	assert.match(business, /Summarise a folder of documents/);
	assert.match(business, /Make a spreadsheet/);
	assert.match(business, /Draft a Word document/);
	assert.match(body, /Explain this codebase/);
	assert.match(body, /Plan a change/);
});

test("business Activity: plain status words, no daemon restart, memory figures, checks or terminal", () => {
	const script = read("media/library.js");
	const health = script.slice(
		script.indexOf("function renderHealth"),
		script.indexOf("function renderHealth") + 4000,
	);
	assert.match(health, /const business = EDITION === "business";/);
	assert.match(health, /"Start again"/);
	assert.match(health, /"HitchQuill isn't connected"/);
	assert.doesNotMatch(health, /business \? \[\] : \[restart\]/);
	assert.match(
		health,
		/chats\.length \+ stuck\.length,\s*\/\/[^\n]*\n[^\n]*\n\s*\[\],/,
	);
	assert.match(health, /"Connected and working"/);
	assert.match(
		health,
		/: \[memoryLine, \.\.\.\(health\.warnings \?\? \[\]\)\]/,
	);
	assert.match(
		script,
		/EDITION === "business" \|\| !TERMINALS\s*\? null\s*: button\("Plan affected checks"/,
	);
	assert.match(
		script,
		/EDITION === "business" \|\| !TERMINALS\s*\? \[\]\s*: \[\s*button\("Open terminal"/,
	);
});

test("screenshot gaps: one restart button, plain business empty list and meter, agent kinds in words", () => {
	const library = read("media/library.js");
	assert.match(library, /const AGENT_KIND_TEXT = \{/);
	assert.match(library, /generalPurpose: "Can change files"/);
	assert.match(library, /text: agentKindText\(definition\)/);
	assert.doesNotMatch(library, /: \(definition\.kind \?\? ""\)/);
	const launcher = read("media/launcher.js");
	assert.match(
		launcher,
		/inBusinessView\(\)\s*\? "Start a chat to ask a question, draft something or look through your files\."/,
	);
	assert.match(launcher, /if \(inBusinessView\(\)\) actions\.append\(start\);/);
	assert.match(
		read("media/chat.js"),
		/BUSINESS && !contextDetail\s*\? `\$\{Math\.round\(percent\)\}% full`/,
	);
});
