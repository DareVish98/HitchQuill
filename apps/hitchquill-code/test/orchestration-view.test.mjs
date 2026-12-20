import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const launcher = read("../extension/media/launcher.js");
const multi = read("../extension/src/multiChat.ts");
const view = read("../extension/src/orchestrationView.ts");
const page =
	read("../extension/media/orchestration.js") +
	read("../extension/media/orchestration-ui.mjs");

test("orchestrations are listed before plain folders", () => {
	const order = launcher.indexOf(
		'topLevel.filter((item) => item.kind === "orchestration")',
	);
	const rest = launcher.indexOf(
		'topLevel.filter((item) => item.kind !== "orchestration")',
	);
	assert.ok(order > 0 && rest > order);
});

test("navigator rows flag orchestration steps so the Chats list drops them", () => {
	assert.match(
		multi,
		/orchestrationChild:\s*session\?\.contextMetadata\?\.orchestrationChild === true/,
	);
});

test("clicking an orchestration opens its view; only the chevron folds it", () => {
	assert.match(
		launcher,
		/onOpen: orchestration\s*\?\s*\(\) => post\("openOrchestration"/,
	);
	assert.match(launcher, /onOpen && !event\.target\.closest\("\.chevron"\)/);
	// The grid keeps its own entry in the context menu.
	assert.match(launcher, /post\("openOrchestrationOnGrid"/);
});

test("starting an orchestration opens the view, not the grid window", () => {
	assert.match(multi, /this\.openOrchestrationView\(folder\.id\)/);
	assert.doesNotMatch(
		multi,
		/await this\.openNavigatorBoard\(folder\.id\);\s*\} catch/,
	);
	assert.match(
		multi,
		/message\.type === "openOrchestration"[\s\S]{0,400}this\.openOrchestrationView/,
	);
});

test("the view repaints from the same data the list gets", () => {
	assert.match(
		multi,
		/this\.pushOrchestrationViews\(folderLayout\?\.folders\)/,
	);
	assert.match(view, /type: "state"/);
	assert.match(page, /event\.data\?\.type !== "state"/);
	assert.match(multi, /parentModel: parent\?\.activeModel/);
});

test("the view can open each chat and the grid", () => {
	for (const type of ["openChat", "openParent", "openOnGrid"])
		assert.match(page, new RegExp(`type: "${type}"`));
});

test("the new-orchestration dialog asks for the parent and child models", () => {
	for (const id of ["parentModel", "childMode", "childModel"])
		assert.match(multi, new RegExp(`id: "${id}"`));
	for (const mode of ["parent-picks", "same", "fixed"])
		assert.match(multi, new RegExp(`"${mode}"`));
	// The choice travels with the parent chat, where the daemon enforces it.
	assert.match(multi, /orchestrationChildModels: childModels/);
	assert.match(multi, /model: parentModel,\s*mode: "agent"/);
	assert.match(multi, /orchestrationModelGuidance\(childModels, models\)/);
});

test("the parent is told it is re-woken and may steer, and the view can message it", () => {
	assert.match(multi, /re-woken about every 30 seconds/);
	assert.match(multi, /tellOrchestrationParent\(/);
	assert.match(multi, /"next_step",\s*\);/);
	assert.match(view, /message\.type === "tell"/);
	assert.match(page, /type: "tell"/);
	assert.match(page, /orchestration\.childModels|policyLine\(/);
	assert.match(multi, /Array\.isArray\(\s*steersSaved,?\s*\)/);
	// What the person told the orchestrator shows on the page at once.
	assert.match(multi, /this\.toldOrchestrator\.get\(session\.id\)/);
	assert.match(multi, /from: "you", text: note\.slice\(0, 400\)/);
	assert.match(page, /You told the orchestrator about \$\{steer\.child\}/);
});

test("the business edition sees steps and HitchQuill, never models, worktrees or the grid", () => {
	assert.match(view, /business: isBusiness\(\)/);
	assert.match(page, /event\.data\.business === true/);
	// Model chips, the model policy, worktree paths and the grid are all skipped.
	assert.match(
		page,
		/if \(business\) return document\.createDocumentFragment\(\)/,
	);
	assert.match(
		page,
		/function policyLine\(orchestration\) \{\s*if \(business\) return ""/,
	);
	// The selected child names its model and worktree for a developer only.
	assert.match(page, /!business && selected\.model \? modelDisplayName/);
	assert.match(page, /if \(!business && selected\.worktreePath\)/);
	assert.match(
		page,
		/if \(!business\)\s*actions\.append\(\s*button\("Open on grid"/,
	);
	for (const word of [
		"Steps",
		"HitchQuill",
		"Open main chat",
		"Tell HitchQuill about this step",
	])
		assert.ok(page.includes(`"${word}"`), word);
});

test("a business orchestration never lets the parent pick child models", () => {
	assert.match(multi, /const childMode = business\s*\?\s*"same"/);
});

test("a new orchestration takes attachments like a chat prompt", () => {
	const dialogs = read("../extension/src/dialogs.ts");
	const dialogPage = read("../extension/media/dialog.js");
	// The dialog has an attachments row backed by the chat's own collectors.
	assert.match(
		dialogs,
		/type: "text" \| "password" \| "select" \| "textarea" \| "attachments"/,
	);
	assert.match(dialogs, /message\.type === "pickAttachments"/);
	assert.match(dialogPage, /type: "pickAttachments"/);
	assert.match(dialogPage, /type: "removeAttachment"/);
	assert.match(
		multi,
		/attachments: this\.orchestrationAttachments\(context, images\)/,
	);
	assert.match(multi, /type: "attachments" as const/);
	// Files resolve like a chat prompt's, images go as images, both to the parent.
	assert.match(multi, /context\.resolve\(this\.daemon, objective/);
	assert.match(multi, /attached\.items\.map\(promptContextItem\)/);
	assert.match(multi, /images\.attachments,\s*\);/);
	// Children cannot see the parent's attachments, so the parent is told so.
	assert.match(multi, /children cannot see your attachments/);
});

test("the brief box takes pasted and dropped files and images, and permissions are their own field", () => {
	const dialogPage = read("../extension/media/dialog.js");
	const dialogs = read("../extension/src/dialogs.ts");
	assert.match(dialogPage, /addEventListener\("paste"/);
	assert.match(dialogPage, /addEventListener\("drop"/);
	for (const type of ["attachFileBytes", "attachPastedImage", "attachUris"]) {
		assert.match(dialogPage, new RegExp(`type: "${type}"`));
		assert.match(dialogs, new RegExp(`message\\.type === "${type}"`));
	}
	// Permissions are chosen in the dialog, sent with the first prompt, and kept
	// on the parent so check-ins and children run in the same mode.
	assert.match(multi, /id: "permissionMode"/);
	assert.match(multi, /orchestrationPermissionMode: permission/);
	assert.match(multi, /permission,\s*images\.attachments/);
});

test("an attached image shows as a thumbnail that opens larger, like in the chat", () => {
	const dialogPage = read("../extension/media/dialog.js");
	const dialogs = read("../extension/src/dialogs.ts");
	// The image travels to the dialog as a data URL, which the dialog may show.
	assert.match(
		multi,
		/dataUrl: `data:\$\{image\.mimeType\};base64,\$\{image\.dataBase64\}`/,
	);
	assert.match(dialogs, /img-src data:;/);
	// Thumbnail, enlarge, and the ways back out.
	assert.match(dialogPage, /dlg-thumb/);
	assert.match(dialogPage, /function openLightbox\(/);
	assert.match(dialogPage, /function closeLightbox\(/);
	assert.match(dialogPage, /event\.key !== "Escape"/);
	assert.match(
		dialogPage,
		/backdrop\.addEventListener\("click", closeLightbox\)/,
	);
});

test("a long plan is clamped so the children stay on screen, and an empty list says why", () => {
	const css = read("../extension/media/orchestration.css");
	// The whole prompt (thousands of characters) used to print above the children.
	assert.match(page, /const long = shown\.length > 240;/);
	assert.match(page, /Show the full prompt/);
	assert.match(css, /\.orch-objective\.clamped\s*\{[^}]*-webkit-line-clamp: 3/);
	assert.match(css, /\.orch-title\s*\{[^}]*-webkit-line-clamp: 2/);
	// The state pill sits at the top, not centred against a tall heading.
	assert.match(css, /\.orch-title-row\s*\{\s*align-items: flex-start/);
	// With no children yet, the page says the orchestrator is still preparing.
	assert.match(
		page,
		/No child chats yet\. The orchestrator is still preparing/,
	);
	assert.match(page, /No steps yet\. HitchQuill is still getting ready/);
	// ...but not when the planned steps are already listed: that note would
	// contradict the list, so it says nothing has started instead.
	assert.match(page, /if \(!children\.length && !upcoming\)/);
	assert.match(
		page,
		/No chat has started yet\. The steps below start in order/,
	);
});

test("the orchestrator is told what each kind of step needs, with rates", () => {
	const models = readFileSync(
		new URL("../extension/src/orchestrationModels.ts", import.meta.url),
		"utf8",
	);
	assert.match(models, /Do not give every child the most expensive model/);
	assert.match(models, /do not give every child the cheapest/);
	assert.match(
		models,
		/Put the review and merge step on the review pick above/,
	);
	assert.match(models, /Where the plan names a model for a stage, use it/);
});

test("an orchestration child opens in the permission mode picked for the orchestration", () => {
	const daemon = readFileSync(
		new URL("../../agent-daemon/src/server.ts", import.meta.url),
		"utf8",
	);
	// Both ways a child is made record the mode on the child itself...
	assert.equal(
		daemon.match(
			/orchestrationPermissionMode:\s*this\.orchestrationPermissionMode\(parent\)/g,
		)?.length,
		2,
	);
	// ...and a child chat opened without a draft starts in it, not in Review.
	assert.match(
		multi,
		/permissionMode: await this\.orchestrationChildPermission\(sessionId\)/,
	);
	assert.match(multi, /A child made before its own record carried the mode/);
});

test("the parent chat shows an automatic check-in as one quiet line, and folds away the quiet ones", () => {
	const chat = read("../extension/media/chat.js");
	const css = read("../extension/media/chat.css");
	// The daemon's prompt for the model is shown as a marker, like the resume prompt.
	assert.match(
		chat,
		/CHECKIN_PROMPT = \/\^Automatic check-in on your child chats\\\.\//,
	);
	assert.match(chat, /addMessage\("Checked on the children\.", "checkin"/);
	// A check-in answered "No change." disappears with its reply, except the latest.
	assert.match(chat, /\^no change\\\.\?\$\/i\.test\(text\)/);
	assert.match(chat, /if \(!last\) holder\(node\)\.hidden = true/);
	// Run after each reply and after a restored chat is drawn.
	assert.equal(chat.match(/tidyCheckins\(\);/g)?.length, 2);
	assert.match(css, /\.message\.checkin\s*\{/);
	assert.match(
		css,
		/\.message\[hidden\],\s*\.turn\[hidden\]\s*\{\s*display: none/,
	);
});

test("the chat that offers a plan is recorded on the orchestration, and its 'finished' prompt reads as a marker", () => {
	const offer = read("../extension/src/orchestrationOffer.ts");
	const chat = read("../extension/src/chat.ts");
	const ui = read("../extension/media/chat.js");
	assert.match(offer, /originSessionId\?: string/);
	assert.match(
		offer,
		/\.\.\.\(origin \? \{ originSessionId: origin \} : \{\}\)/,
	);
	assert.match(
		chat,
		/message\.orchestration,\s*this\.sessionId \|\| this\.draft\.sessionId/,
	);
	assert.match(
		multi,
		/orchestrationOrigin: \{\s*sessionId: options\.prefill\.originSessionId/,
	);
	assert.match(
		ui,
		/ORCHESTRATION_DONE_PROMPT\s*=\s*\/\^The orchestration you started has finished/,
	);
	assert.match(ui, /addMessage\("The orchestration finished\.", "checkin"/);
});

test("the orchestration page shows what it has cost, and the host fetches it sparingly", () => {
	const css = read("../extension/media/orchestration.css");
	// One line under the title: total, orchestrator against steps, check-ins.
	assert.match(page, /function costLine\(cost, limit\)/);
	assert.match(page, /so far/);
	assert.match(page, /orchestrator \$\{usd\(cost\.parent\.spentUsd\)\}/);
	assert.match(page, /check-in\$\{cost\.checkIns === 1/);
	// Each step's own figure sits on its card.
	assert.match(page, /el\("span", "orch-cost-chip", usd\(spent\)\)/);
	assert.match(css, /\.orch-cost\s*\{/);
	// The host asks the daemon at most every 15 seconds and redraws on arrival.
	assert.match(multi, /Date\.now\(\) - known\.at < 15_000/);
	assert.match(multi, /\.orchestrationCost\(parentSessionId\)/);
	assert.match(multi, /this\.pushOrchestrationViews\(undefined\)/);
	assert.match(multi, /\n\t\t\t\t\tcost,\n/);
});

test("the cost line says when the orchestrator costs more than the steps it coordinates", () => {
	assert.match(
		page,
		/cost\.total\.spentUsd >= 1 && cost\.parent\.spentUsd > steps/,
	);
	assert.match(page, /the orchestrator is the larger share/);
});

test("an open orchestration tab is never repainted from an empty folder list", () => {
	// The cost lookup finishing used to repaint with no folders, which told every
	// open tab "This orchestration is no longer available."
	const push = multi.slice(multi.indexOf("private pushOrchestrationViews("));
	const body = push.slice(0, push.indexOf("private readonly"));
	assert.match(body, /folders\?: /);
	assert.match(
		body,
		/folders \?\? \(root \? readChatFolders\(root\)\.folders : \[\]\)/,
	);
	assert.match(body, /this\.orchestrationSummaries\(current\)/);
	assert.doesNotMatch(body, /this\.orchestrationSummaries\(folders\)/);
});

test("the full prompt opens as rendered markdown, not raw marks", () => {
	// Folded: a plain preview. Open: rendered like a chat renders a message.
	assert.match(page, /plainFlattened\(shown, 400\)/);
	assert.match(page, /full\.innerHTML = renderMarkdown\(shown\)/);
	// The "Carry out this plan:" lead-in is not part of what is read.
	assert.match(page, /replace\(\/\^carry out this plan:\\s\*\/i, ""\)/);
	// The open plan gets the same markdown styles as a child's report.
	const css = readFileSync(
		new URL("../extension/media/orchestration.css", import.meta.url),
		"utf8",
	);
	assert.match(css, /:is\(\.orch-report, \.orch-objective\) table/);
	assert.match(css, /\.orch-objective-open \{[^}]*max-height: 60vh/);
});

test("a step that stopped partial or blocked can be finished or accepted from the page", async () => {
	const { readFile } = await import("node:fs/promises");
	const page =
		(await readFile(
			new URL("../extension/media/orchestration.js", import.meta.url),
			"utf8",
		)) +
		(await readFile(
			new URL("../extension/media/orchestration-ui.mjs", import.meta.url),
			"utf8",
		));
	const view = await readFile(
		new URL("../extension/src/orchestrationView.ts", import.meta.url),
		"utf8",
	);
	const daemon = await readFile(
		new URL("../../agent-daemon/src/server.ts", import.meta.url),
		"utf8",
	);
	// Two buttons, only on a step that fell short, each sending a "step" message.
	assert.match(
		page,
		/\} else if \(fellShort\(item\)\) \{[\s\S]*Finish the rest[\s\S]*Accept as done/,
	);
	assert.match(page, /type: "step"/);
	assert.match(view, /message\.type === "step"/);
	// Accepting counts the step as done for the run it was accepted at only, so a
	// step sent back to finish is judged afresh, and frees what it held back.
	assert.match(daemon, /orchestrationAcceptedRun === last/);
	assert.match(daemon, /orchestrationBlocked: null/);
});

test("needs you has one tab per chat waiting on the person", async () => {
	const page =
		read("../extension/media/orchestration.js") +
		read("../extension/media/orchestration-ui.mjs");
	// The orchestrator when it needs you, then each step that asks, wants an
	// approval, failed, or stopped partial or blocked.
	assert.match(
		page,
		/if \(parentId && needsYou\(own\)\) items\.push\(\{ item: own, isParent: true \}\)/,
	);
	assert.match(
		page,
		/if \(needsYou\(child\) \|\| fellShort\(child\) \|\| child\.stalled\)\s*items\.push/,
	);
	assert.match(page, /tab\.setAttribute\("role", "tab"\)/);
	// Nothing to show, no section; the open tab survives a repaint and moves on
	// once its chat no longer waits.
	assert.match(page, /if \(!items\.length\) return null;/);
	assert.match(page, /needsTab = items\[0\]\.item\.id/);
	// The step cards no longer carry a second copy of it.
	assert.doesNotMatch(page, /card\.append\(top, meta, \.\.\.\(waiting/);
});
