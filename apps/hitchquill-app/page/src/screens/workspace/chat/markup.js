// The chat's markup: the same elements, ids and classes HitchQuill Code's
// chat page has (extension src/chat.ts writes it there), so its stylesheet
// draws it the same. Icons come from the shared icon set.
import { iconSvg } from "@media/icons.mjs";

const STARTERS = {
	business: [
		[
			"I have a folder of documents I'd like summarised. Ask me which folder, list what is in it, then summarise each document and how they relate.",
			"Summarise a folder of documents",
		],
		[
			"I'll describe some data. Ask me what I need, then make it into an Excel spreadsheet I can open.",
			"Make a spreadsheet",
		],
		[
			"Help me write a Word document. Ask me what it is for, draft it, and save it as a .docx.",
			"Draft a Word document",
		],
	],
	developer: [
		["Explain the architecture of this repository", "Explain this codebase"],
		["Plan the next change without editing files", "Plan a change"],
	],
};

/** @param {string} text */
const escapeHtml = (text) =>
	String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** @param {string} name @param {"sm" | "md"} [size] */
const i = (name, size = "md") => iconSvg(name, { size });

/** @param {{ business: boolean, mac: boolean }} options */
export function chatMarkup({ business, mac }) {
	const starters = STARTERS[business ? "business" : "developer"]
		.map(
			([prompt, label]) =>
				`<button type="button" class="starter t-btn" data-prompt="${escapeHtml(prompt)}">${escapeHtml(label)}</button>`,
		)
		.join("");
	const placeholder = business
		? "Ask HitchQuill anything, or ask it to draft something…"
		: "Ask HitchQuill to change, explain, or investigate…";
	const permissions = business
		? [
				["review", "Ask before each change"],
				["acceptEdits", "Edit files, ask for the rest"],
				["sandbox", "Work on its own, checked as it goes"],
				["allowlist", "Only what my team allows"],
				["unrestricted", "Never ask"],
			]
		: [
				["review", "Review each action"],
				["acceptEdits", "Accept edits"],
				["sandbox", "Auto-review / sandbox"],
				["allowlist", "Allowlist"],
				["unrestricted", "Unrestricted"],
			];
	return `<div id="banner" role="status" aria-live="polite" aria-atomic="true"></div>
<header id="threadbar">
<nav class="thread-crumb" aria-label="Chat location"><span id="thread-folder" class="thread-folder" hidden></span><span id="thread-folder-sep" class="thread-crumb-sep" aria-hidden="true" hidden>/</span><h1 id="thread-title">New chat</h1><span id="thread-meta" class="thread-meta"></span></nav>
<span id="thread-state" class="t-pill" data-state="idle"><span class="t-dot" data-state="idle" aria-hidden="true"></span><span id="thread-state-label">Idle</span></span>
<button type="button" class="t-icon-btn thread-actions" id="thread-actions" aria-label="Chat actions" title="Chat actions">${i("more", "sm")}</button>
</header>
<div id="thread-search-box" hidden><label class="sr-only" for="thread-query">Search conversation</label>${i("search", "sm")}<input id="thread-query" type="search" placeholder="Find in conversation…"><span id="thread-results" aria-live="polite"></span><button type="button" class="t-icon-btn" id="thread-search-close" aria-label="Close search" title="Close search (Escape)">${i("close", "sm")}</button></div>
<main id="messages" aria-label="Conversation">
<div id="empty" class="empty"><h2>What should we work on?</h2><p>Describe a task below, or start from an example.</p><div class="starter-grid">${starters}</div></div>
</main>
<section id="plan-panel" class="plan-panel" aria-label="Plan" hidden></section>
<section id="steering-queue" aria-label="Queued steering messages" hidden></section>
<div id="announcer" class="sr-only" role="status" aria-live="polite"></div>
<div id="image-lightbox" class="image-lightbox" hidden role="dialog" aria-modal="true" aria-label="Image preview"><div id="image-lightbox-backdrop" class="image-lightbox-backdrop"></div><div class="image-lightbox-panel"><img id="image-lightbox-img" alt=""><div class="image-lightbox-actions"><span id="image-lightbox-name" class="image-lightbox-name"></span><button type="button" class="t-btn" id="image-lightbox-copy">Copy image</button><button type="button" class="t-btn" id="image-lightbox-save">Save as…</button><button type="button" class="t-btn" id="image-lightbox-close">Close</button></div></div></div>
<form id="composer" aria-label="Message composer"><button type="button" id="jump-to-latest" class="jump-to-latest t-btn" aria-label="Jump to latest message" hidden>${i("chevron-down", "sm")}Latest</button><div class="composer-inner"><div id="drop-zone" aria-hidden="true">Drop files to attach them</div>
<div id="budget-banner" class="action-banner budget-banner" role="status" hidden><span id="budget-banner-text" class="budget-banner-text"></span><div id="budget-banner-actions" class="action-banner-actions"></div></div>
<div id="action-banner" class="action-banner" role="status" hidden><span id="action-banner-text"></span><div id="action-banner-actions" class="action-banner-actions"></div></div>
<label class="sr-only" for="prompt">Message HitchQuill</label>
<div class="prompt-bubble">
<section id="attachments" class="composer-attachments" aria-label="Attached context" hidden></section>
<section id="pending-images" class="composer-images" aria-label="Attached images" hidden></section>
<div class="prompt-wrap">
<div id="suggest-popup" class="suggest-popup" role="listbox" aria-label="Suggestions" hidden></div>
<textarea id="prompt" placeholder="${placeholder}" aria-describedby="composer-help" role="combobox" aria-expanded="false" aria-controls="suggest-popup" aria-autocomplete="list" rows="1"></textarea>
</div>
<div class="composer-controls">
<button type="button" id="attach-plus" class="t-icon-btn" title="Add files or an image (or type / in the message)" aria-label="Add context" aria-haspopup="menu">${i("plus")}</button>
<input type="file" id="file-input" multiple hidden>
${business ? '<span id="model-auto" class="t-chip business-auto" title="Model selection: locked by your admin. HitchQuill picks the best model for each request." aria-label="Model: Auto, locked by your admin">Auto</span><div class="business-hidden" hidden>' : ""}<details class="composer-options model-menu"><summary id="model" class="t-chip" title="Model and reasoning effort" aria-label="Model settings"><span id="model-label">Auto</span>${i("caret-down", "sm")}</summary><div class="composer-options-menu t-menu" role="group" aria-label="Model settings"><div class="model-menu-row model-menu-picker"><label for="model-filter">Model <span id="model-current" class="model-menu-current">Auto</span></label><input type="search" id="model-filter" class="model-filter" placeholder="Search models" autocomplete="off" spellcheck="false" aria-label="Search models" aria-controls="model-list"><div id="model-list" class="model-menu-list" role="listbox" aria-label="Models"></div></div><div class="model-menu-row model-effort" id="effort-row"><span class="model-effort-label">Effort</span><div class="model-effort-choices" id="effort-choices" role="radiogroup" aria-label="Reasoning effort"></div><select id="effort" title="Reasoning effort" hidden><option value="none">None</option><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option><option value="xhigh">Extra high</option><option value="max">Max</option></select></div><div class="model-menu-foot"><button type="button" id="model-make-default" class="t-btn model-make-default" title="Start every new chat on this model and effort">Make default</button></div></div></details>${business ? "</div>" : ""}
<button type="button" id="city-chip" class="t-chip workspace-chip city-chip" hidden></button>
<span class="composer-spacer"></span>
<span class="context-ring-wrap">
<button type="button" id="context-ring" class="context-ring" aria-haspopup="dialog" aria-expanded="false" aria-label="Context usage unknown" title="Context: nothing sent yet" hidden><svg viewBox="0 0 20 20" aria-hidden="true"><circle class="context-ring-track" cx="10" cy="10" r="7.5"/><circle class="context-ring-fill" cx="10" cy="10" r="7.5" pathLength="100"/></svg><span id="context-ring-label"></span></button>
<div id="context-popover" class="context-popover t-menu" role="dialog" aria-label="Context window" hidden></div>
<button type="button" id="multitask-indicator" class="t-chip multitask-chip" aria-haspopup="dialog" aria-expanded="false" hidden></button>
<div id="multitask-popover" class="context-popover t-menu" role="dialog" aria-label="Sub-agents" hidden></div>
</span>
<label class="t-chip permission-chip" id="permission-chip" data-mode="acceptEdits" title="One permission model applies to edits, commands, child runs, connectors, browser actions, and integrations"><span class="sr-only">Permission mode</span><select id="permission-mode">${permissions.map(([value, label]) => `<option value="${value}">${label}</option>`).join("")}</select>${i("caret-down", "sm")}</label>
<button type="button" id="send" class="send-btn" title="Send (Enter)" aria-label="Send">${i("send")}<span id="send-label" class="send-label" hidden></span></button>
<button type="button" id="cancel" class="send-btn stop-btn" title="Interrupt now (Escape)" aria-label="Interrupt now" hidden>${i("stop")}</button>
</div>
</div>
<span id="composer-help" class="sr-only">Press Enter to send, Shift Enter for a new line. During a run, Enter sends the message and HitchQuill decides where it goes; ${mac ? "Option" : "Alt"} Enter queues it for after the run. Press Escape to stop running work. Up Arrow in an empty composer recalls your last message.</span>
<div id="status-wrap" class="sr-only">
<span id="status-spinner" class="status-spinner" aria-hidden="true" hidden></span>
<span id="status">Ready</span>
<span id="status-timer" class="status-timer" hidden></span>
</div>
</div></form>`;
}
