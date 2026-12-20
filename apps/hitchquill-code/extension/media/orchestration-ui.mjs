// The orchestration's parts, drawn once for two places: the full
// orchestration tab (orchestration.js) and the app's Orchestrations page,
// which shows the same steps round a map (library.js). Every button posts the
// same messages either way; the host routes them (orchestrationView.ts).
import { modelDisplayName, renderMarkdown } from "./chat-ui.mjs";
import { questionOptions } from "./grid-ui.mjs";
import {
	chatPhase,
	fellShort,
	formatRelativeLong,
	needsYou,
	orchestrationProgress,
	orchestrationState,
	phaseLabel,
	plannedSteps,
} from "./multi-chat-ui.mjs";
import { plainFlattened } from "./plain-snippet.mjs";

/** Where messages go and how the page is repainted: the full orchestration
 * tab and the app's Orchestrations page each set their own. */
let vscode = { postMessage() {}, getState() {}, setState() {} };
let repaint = () => {};
let data = null;
let now = Date.now();
let selectedId = null;
let business = false;
let objectiveOpen = false;
/** The chat whose tab is open in "Needs you". */
let needsTab = null;
/** Stop is asked twice, in place: the first click swaps the button for
 * "Cancel" and "Yes, stop"; it falls back on its own if left alone. */
let confirmingStop = false;
let confirmStopTimer;
let stopping = false;

function setConfirmingStop(value) {
	confirmingStop = value;
	clearTimeout(confirmStopTimer);
	if (value)
		confirmStopTimer = setTimeout(() => {
			confirmingStop = false;
			render();
		}, 8000);
	render();
	// Focus once, on the confirming button, not on every repaint after.
	if (value) document.querySelector(".orch-stop-yes")?.focus();
}

function stopNow() {
	clearTimeout(confirmStopTimer);
	confirmingStop = false;
	stopping = true;
	// Back to normal if the daemon never reports the stop (it failed).
	setTimeout(() => {
		stopping = false;
		render();
	}, 20000);
	vscode.postMessage({ type: "stop" });
	render();
}

/** Business wording: steps and HitchQuill, never children, models or worktrees. */
const words = () =>
	business
		? {
				parent: "HitchQuill",
				parentName: "HitchQuill",
				children: "Steps",
				done: "steps done",
				planning: "Planning the steps",
				openParent: "Open main chat",
				watching:
					"Keeping an eye on each step and adjusting if one goes off track",
				tell: "Tell HitchQuill about this step",
				tellHint:
					"HitchQuill passes it to that step. You can also tell HitchQuill in the main chat.",
				placeholder: (title) =>
					`About “${title}”, e.g. skip the summary, only the totals matter`,
				sentTo: "HitchQuill",
				error: "Problem",
			}
		: {
				parent: "Parent",
				parentName: "Orchestrator",
				children: "Children",
				done: "done",
				planning: "Planning child chats",
				openParent: "Open parent chat",
				watching:
					"Watching the children · checks in about every 30s and steers if needed",
				tell: "Tell the orchestrator",
				tellHint:
					"Sent to the orchestrator, which passes it on to this child. You can also open the parent chat and tell it anything: it keeps watching the children and relays what matters. Open the child's chat to talk to it directly.",
				placeholder: (title) =>
					`About ${title}, e.g. skip latency, cost and safety are enough`,
				sentTo: "Orchestrator",
				error: "Error",
			};

const STATE_WORD = {
	running: "Running",
	waiting: "Needs you",
	failed: "Failed",
	incomplete: "Stopped early",
	cancelled: "Stopped",
	stopping: "Stopping",
	done: "Done",
	idle: "Idle",
};

const usd = (value) =>
	value >= 0.995 ? `$${value.toFixed(2)}` : `$${value.toFixed(3)}`;

/**
 * What the orchestration has cost, in one line above its steps: the total,
 * then the orchestrator against the steps, and how often the orchestrator was
 * woken to check on them (each wake is a model call over its whole chat).
 */
function costLine(cost, limit) {
	if (!cost || !(cost.total.spentUsd > 0)) return null;
	const steps = cost.children.reduce(
		(sum, item) => sum + item.cost.spentUsd,
		0,
	);
	const approx = cost.total.approximate ? "about " : "";
	const limited = Number(limit) > 0;
	const parts = [
		limited
			? `${approx}${usd(cost.total.spentUsd)} of ${usd(Number(limit))} limit`
			: `${approx}${usd(cost.total.spentUsd)} so far`,
		`orchestrator ${usd(cost.parent.spentUsd)}`,
		`${business ? "steps" : "children"} ${usd(steps)}`,
	];
	// The orchestrator only coordinates: when it costs more than the work it
	// coordinates, an orchestration is not paying for itself.
	if (cost.total.spentUsd >= 1 && cost.parent.spentUsd > steps)
		parts.push("the orchestrator is the larger share");
	if (limited && cost.total.spentUsd >= Number(limit))
		parts.push("limit reached: the orchestration was stopped");
	if (cost.checkIns > 0 && !business)
		parts.push(`${cost.checkIns} check-in${cost.checkIns === 1 ? "" : "s"}`);
	return el("p", "orch-cost orch-muted", parts.join(" · "));
}

function el(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

/** What the person has typed in each box, by key, across rebuilds. */
const drafts = new Map();
/** Question keys whose "Other…" box is open. */
const openOthers = new Set();

/** Gives a box its saved text and keeps saving it. */
function keepDraft(input, key) {
	input.dataset.draftKey = key;
	input.dataset.key = key;
	input.value = drafts.get(key) ?? "";
	input.addEventListener("input", () => drafts.set(key, input.value));
}

/** Where the cursor is in a box about to be rebuilt, or nothing. */
export function focusedDraft() {
	const active = document.activeElement;
	const key = active?.dataset?.draftKey;
	if (!key) return undefined;
	return { key, start: active.selectionStart, end: active.selectionEnd };
}

/** Puts the cursor back in the rebuilt box. */
export function restoreFocus(saved) {
	if (!saved) return;
	const next = [...document.querySelectorAll("[data-draft-key]")].find(
		(node) => node.dataset.draftKey === saved.key,
	);
	if (!next) return;
	next.focus({ preventScroll: true });
	try {
		next.setSelectionRange(saved.start, saved.end);
	} catch {
		// Not a text box that keeps a selection.
	}
}

function button(label, onClick, className = "t-btn") {
	const node = el("button", className, label);
	node.type = "button";
	node.addEventListener("click", onClick);
	return node;
}

/** A question a chat asked, with its answers as buttons and an "Other…" box,
 * so it is answered where it is seen. Several questions at once open the chat. */
function questionBlock(item, sessionId) {
	const question = item?.question;
	if (!question?.runId || !question?.requestId || !sessionId) return null;
	const block = el("div", "orch-question");
	block.append(
		el("p", "orch-question-text", question.text || "Asked you a question."),
	);
	const row = el("div", "orch-question-options");
	if (question.count > 1) {
		row.append(
			button(
				`Answer ${question.count} questions…`,
				() => vscode.postMessage({ type: "openChat", sessionId }),
				"t-btn t-primary",
			),
		);
		block.append(row);
		return block;
	}
	let sent = false;
	const answer = (value) => {
		const text = String(value || "").trim();
		if (!text || sent) return;
		sent = true;
		drafts.delete(key);
		openOthers.delete(key);
		block.dataset.sent = "true";
		vscode.postMessage({
			type: "answer",
			sessionId,
			runId: question.runId,
			requestId: question.requestId,
			answer: text.slice(0, 4000),
		});
	};
	for (const option of questionOptions(question))
		row.append(button(option, () => answer(option)));
	const key = `answer:${sessionId}:${question.requestId}`;
	const form = el("form", "orch-question-other");
	form.hidden = !openOthers.has(key);
	const input = el("textarea", "orch-tell-input");
	keepDraft(input, key);
	input.rows = 3;
	input.placeholder = "Your answer";
	input.setAttribute("aria-label", "Your answer");
	input.addEventListener("keydown", (event) => {
		if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
			event.preventDefault();
			form.requestSubmit();
		}
	});
	const send = el("button", "t-btn t-primary", "Send");
	send.type = "submit";
	form.addEventListener("submit", (event) => {
		event.preventDefault();
		answer(input.value);
	});
	form.append(input, send);
	row.append(
		button(
			"Other…",
			() => {
				openOthers.add(key);
				form.hidden = false;
				input.focus();
			},
			"t-btn t-ghost",
		),
	);
	block.append(row, form);
	return block;
}

/** An approval a chat waits on: what it wants to do, with Allow and Deny
 * here, so nobody has to open the chat to say yes. */
function approvalBlock(item) {
	const approval = item?.approval;
	if (!approval?.runId || !approval?.requestId || !item.id) return null;
	const block = el("div", "orch-question orch-approval");
	block.append(el("p", "orch-question-text", approval.text || approval.reason));
	if (approval.reason && approval.reason !== approval.text)
		block.append(el("p", "orch-muted", approval.reason));
	let sent = false;
	const decide = (approved) => {
		if (sent) return;
		sent = true;
		block.dataset.sent = "true";
		vscode.postMessage({
			type: "decide",
			sessionId: item.id,
			runId: approval.runId,
			requestId: approval.requestId,
			approved,
		});
	};
	const row = el("div", "orch-question-options");
	row.append(
		button("Allow", () => decide(true), "t-btn t-primary"),
		button("Deny", () => decide(false), "t-btn t-ghost"),
	);
	block.append(row);
	return block;
}

/** The question or approval a card's chat waits on, answered inside the card. */
function waitingBlock(item, sessionId) {
	const node = questionBlock(item, sessionId) || approvalBlock(item);
	if (!node) return null;
	// Clicking or typing in it is not selecting the card.
	for (const type of ["click", "keydown"])
		node.addEventListener(type, (event) => event.stopPropagation());
	return node;
}

function pill(label, kind) {
	return el("span", `orch-pill ${kind}`, label);
}

/** What a step's pill says: waiting for earlier steps, or held back for good. */
function childLabel(item) {
	if (item.stalled) return "Stalled";
	if (item.blocked) return "Not started";
	if (item.held) return "Waiting";
	if (fellShort(item))
		return item.result.kind === "blocked" ? "Blocked" : "Partial";
	return needsYou(item) ? "Needs you" : phaseLabel(item);
}

/** The names of the steps this one waits for, as a sentence part. */
function waitsFor(item) {
	return (item.after || []).map((step) => step.title).join(", ");
}

/**
 * Children in the order they run: each after the steps it waits for, otherwise
 * in the order they were created. A step cannot appear before what it follows.
 */
function orderChildren(children) {
	const byId = new Map(children.map((child) => [child.id, child]));
	const placed = new Set();
	const ordered = [];
	const place = (child, trail = new Set()) => {
		if (placed.has(child.id) || trail.has(child.id)) return;
		trail.add(child.id);
		for (const step of child.after || []) {
			const earlier = byId.get(step.id);
			if (earlier) place(earlier, trail);
		}
		placed.add(child.id);
		ordered.push(child);
	};
	for (const child of children) place(child);
	return ordered;
}

function kindFor(item) {
	if (item.held) return "idle";
	if (item.stalled) return "failed";
	// Held back by an earlier step that did not succeed: not failed, it never ran.
	if (item.blocked) return "waiting";
	if (fellShort(item)) return "waiting";
	const phase = chatPhase(item);
	if (needsYou(item)) return "waiting";
	if (phase === "running") return "running";
	if (phase === "failed") return "failed";
	if (phase === "done") return "done";
	return "idle";
}

function modelChip(model) {
	if (business) return document.createDocumentFragment();
	return el(
		"span",
		"orch-chip",
		model ? modelDisplayName(model) : "Default model",
	);
}

const POLICY_LABEL = {
	"parent-picks": "Parent picks each child's model",
	same: "Children use the parent's model",
	fixed: "One model for all children",
};

function policyLine(orchestration) {
	if (business) return "";
	const policy = orchestration.childModels;
	if (!policy?.mode) return "";
	if (policy.mode === "fixed" && policy.model)
		return `All children use ${modelDisplayName(policy.model)}`;
	return POLICY_LABEL[policy.mode] || "";
}

function steerRow(steer, label) {
	const row = el("div", "orch-steer");
	row.append(
		el("span", "orch-muted", `${formatRelativeLong(steer.at, now)} · ${label}`),
		el("div", "", steer.text),
	);
	return row;
}

/** The last two parts of a path, so a long worktree location stays one line. */
function shortPath(path) {
	const parts = String(path || "")
		.split("/")
		.filter(Boolean);
	return parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : parts.join("/");
}

/** The selected child: who it is, what it reported, then how to steer it. */
function selectedPanel(selected, w) {
	const nodes = [];
	const kind = kindFor(selected);
	const head = el("div", "orch-sel-head");
	const titleBlock = el("div", "orch-sel-title");
	titleBlock.append(
		el("h2", "orch-sel-name", selected.title),
		el(
			"span",
			"orch-muted",
			[
				selected.updatedAt
					? `Last activity ${formatRelativeLong(selected.updatedAt, now)}`
					: "",
				!business && selected.model ? modelDisplayName(selected.model) : "",
			]
				.filter(Boolean)
				.join(" · "),
		),
	);
	head.append(titleBlock, pill(childLabel(selected), kind));
	nodes.push(head);

	const open = el("div", "orch-card-actions orch-sel-actions");
	open.append(
		button(
			"Open chat",
			() => vscode.postMessage({ type: "openChat", sessionId: selected.id }),
			"t-btn t-primary",
		),
	);
	nodes.push(open);

	const facts = el("dl", "orch-facts");
	const fact = (label, value, title) => {
		if (!value) return;
		const dd = el("dd", "", value);
		if (title) dd.title = title;
		facts.append(el("dt", "", label), dd);
	};
	if (selected.held || selected.blocked)
		fact(
			selected.blocked ? "Held back" : "Starts after",
			waitsFor(selected),
			selected.blocked
				? "It will not start by itself. The orchestrator can start it anyway or drop it."
				: "It starts by itself when these have finished.",
		);
	fact("Doing now", selected.activity);
	if (selected.stalled) fact("Quiet for", minutes(selected.quietMs));
	if (selected.clashes?.length)
		fact(
			"Same files as",
			selected.clashes.map((clash) => clash.title).join(", "),
			[...new Set(selected.clashes.flatMap((clash) => clash.files))].join("\n"),
		);
	// A question is answered right here; anything else it waits on is named.
	if (!selected.question) fact("Waiting on", selected.ask);
	fact(w.error, selected.error);
	if (!business && selected.worktreePath)
		fact("Worktree", shortPath(selected.worktreePath), selected.worktreePath);
	if (facts.children.length) nodes.push(facts);
	// The question or approval is in "Needs you" at the top.
	if (
		selected.stalled ||
		fellShort(selected) ||
		(chatPhase(selected) === "failed" && !selected.blocked)
	) {
		const again = el("div", "orch-card-actions");
		again.append(stepButton("Try again on…", selected.id, "retry"));
		nodes.push(again);
	}

	const report = selected.report || selected.preview;
	if (report) {
		nodes.push(el("h2", "orch-label", "Latest report"));
		const body = el("div", "orch-report");
		// The same renderer the chat uses: it escapes everything it does not know.
		body.innerHTML = selected.report
			? renderMarkdown(selected.report)
			: renderMarkdown(plainFlattened(selected.preview, 400));
		nodes.push(body);
	}

	const steers = selected.steers || [];
	if (steers.length) {
		nodes.push(el("h2", "orch-label", "Steers sent"));
		for (const steer of [...steers].reverse().slice(0, 5))
			nodes.push(
				steerRow(
					steer,
					steer.from === "parent" ? w.sentTo : "You told the orchestrator",
				),
			);
	}

	nodes.push(el("h2", "orch-label", w.tell));
	const form = el("form", "orch-tell");
	const row = el("div", "orch-tell-row");
	const input = el("textarea", "orch-tell-input");
	keepDraft(input, `tell:${selected.id}`);
	input.rows = 5;
	input.placeholder = w.placeholder(selected.title);
	input.setAttribute("aria-label", `${w.tell}: ${selected.title}`);
	const error = el("p", "orch-error");
	error.hidden = true;
	input.addEventListener("input", () => {
		error.hidden = true;
	});
	// Enter sends; Shift+Enter makes a new line.
	input.addEventListener("keydown", (event) => {
		if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
			event.preventDefault();
			form.requestSubmit();
		}
	});
	const send = el("button", "t-btn t-primary", "Send");
	send.type = "submit";
	form.addEventListener("submit", (event) => {
		event.preventDefault();
		const text = input.value.trim();
		if (!text) {
			error.textContent = "Write something to send first.";
			error.hidden = false;
			return;
		}
		vscode.postMessage({ type: "tell", sessionId: selected.id, text });
		input.value = "";
		drafts.delete(`tell:${selected.id}`);
		send.textContent = "Sent";
		setTimeout(() => {
			send.textContent = "Send";
		}, 1500);
	});
	row.append(input, send);
	form.append(row, error);
	nodes.push(form);
	nodes.push(el("p", "orch-muted", w.tellHint));
	return nodes;
}

/** Every chat that waits on the person: the orchestrator or a step asking,
 * wanting an approval, failed, or stopped partial or blocked. One tab each. */
function needsYouItems(parent, parentId, children) {
	const items = [];
	const own = { ...parent, id: parentId };
	if (parentId && needsYou(own)) items.push({ item: own, isParent: true });
	for (const child of children)
		if (needsYou(child) || fellShort(child) || child.stalled)
			items.push({ item: child });
	return items;
}

/** What a tab says the chat wants. */
function needsKind(item) {
	if (item.stalled) return "stalled";
	const phase = chatPhase(item);
	if (item.question || phase === "question") return "asks";
	if (item.approval || phase === "approval") return "approve";
	if (fellShort(item))
		return item.result.kind === "blocked" ? "blocked" : "partial";
	if (phase === "failed") return "failed";
	return "needs you";
}

/** "9 min", "1 h 12 min". */
function minutes(ms) {
	const total = Math.max(1, Math.round(ms / 60_000));
	return total < 60
		? `${total} min`
		: `${Math.floor(total / 60)} h${total % 60 ? ` ${total % 60} min` : ""}`;
}

/** The steps that changed the same files as this one, as one line. */
function clashText(item) {
	if (!item.clashes?.length) return "";
	const files = [...new Set(item.clashes.flatMap((clash) => clash.files))];
	return `Same files as ${item.clashes.map((clash) => clash.title).join(", ")}: ${files.slice(0, 3).join(", ")}${files.length > 3 ? ` and ${files.length - 3} more` : ""}`;
}

/** A button that asks the daemon to act on a step. */
function stepButton(label, sessionId, action, className = "t-btn") {
	return button(
		label,
		(event) => {
			event.stopPropagation();
			vscode.postMessage({ type: "step", sessionId, action });
		},
		className,
	);
}

/** A box to tell a step something, through the orchestrator. */
function tellBox(item) {
	const form = el("form", "orch-question-other");
	const input = el("textarea", "orch-tell-input");
	keepDraft(input, `needs-tell:${item.id}`);
	input.rows = 2;
	input.placeholder = "Or tell it what to do instead";
	input.setAttribute("aria-label", `Tell ${item.title}`);
	input.addEventListener("keydown", (event) => {
		if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
			event.preventDefault();
			form.requestSubmit();
		}
	});
	const send = el("button", "t-btn", "Send");
	send.type = "submit";
	form.addEventListener("submit", (event) => {
		event.preventDefault();
		const text = input.value.trim();
		if (!text) {
			input.focus();
			return;
		}
		vscode.postMessage({ type: "tell", sessionId: item.id, text });
		input.value = "";
		drafts.delete(`needs-tell:${item.id}`);
		send.textContent = "Sent";
		setTimeout(() => {
			send.textContent = "Send";
		}, 1500);
	});
	form.append(input, send);
	return form;
}

/** The open tab: that one chat's question, approval or decision, alone. */
function needsPane(entry, children, w) {
	const { item, isParent } = entry;
	const pane = el("div", "orch-needs-pane");
	pane.setAttribute("role", "tabpanel");
	const top = el("div", "orch-card-row");
	const name = el("div", "orch-needs-name");
	name.append(
		el("span", "orch-name", isParent ? w.parentName : item.title),
		modelChip(isParent ? data.parentModel : item.model),
	);
	const spent = isParent
		? data.cost?.parent?.spentUsd
		: data.cost?.children.find((step) => step.id === item.id)?.cost.spentUsd;
	if (spent > 0) name.append(el("span", "orch-muted", usd(spent)));
	top.append(name);
	const when = formatRelativeLong(item.updatedAt, now);
	if (when) top.append(el("span", "orch-muted", when));
	pane.append(top);
	const actions = el("div", "orch-card-actions");
	const waiting = waitingBlock(item, item.id);
	const clash = clashText(item);
	if (waiting) {
		pane.append(waiting);
	} else if (item.stalled) {
		pane.append(
			el(
				"p",
				"orch-stalled",
				`No output for ${minutes(item.quietMs)}.${item.activity ? ` Last thing it did: ${item.activity}.` : ""}`,
			),
		);
		if (clash) pane.append(el("p", "orch-clash", clash));
		actions.append(
			stepButton("Nudge it", item.id, "nudge", "t-btn t-primary"),
			stepButton("Restart it", item.id, "restart"),
			stepButton("Try again on…", item.id, "retry"),
		);
		pane.append(
			el(
				"p",
				"orch-muted",
				"Nudge asks it what it's waiting on. Restart stops the run and starts it again from where it stands.",
			),
		);
	} else if (fellShort(item)) {
		if (item.result.detail)
			pane.append(
				el(
					"p",
					"orch-remains",
					`${item.result.kind === "blocked" ? "Needs" : "Remains"}: ${item.result.detail}`,
				),
			);
		// Its Result line is already the box above.
		const report = plainFlattened(
			String(item.report || item.preview || "").replace(
				/^[\s>*_`#-]*result[\s*_`]*:.*$/gim,
				"",
			),
			320,
		);
		if (report) pane.append(el("p", "orch-muted orch-needs-report", report));
		const held = children
			.filter((step) => (step.after || []).some((dep) => dep.id === item.id))
			.map((step) => step.title);
		if (held.length)
			pane.append(el("p", "orch-muted", `Holds back ${held.join(", ")}`));
		if (clash) pane.append(el("p", "orch-clash", clash));
		actions.append(
			button(
				"Finish the rest",
				() =>
					vscode.postMessage({
						type: "step",
						sessionId: item.id,
						action: "continue",
					}),
				"t-btn t-primary",
			),
			button("Accept as done", () =>
				vscode.postMessage({
					type: "step",
					sessionId: item.id,
					action: "accept",
				}),
			),
			stepButton("Try again on…", item.id, "retry"),
		);
	} else {
		const said = item.error || item.ask || plainFlattened(item.preview, 240);
		if (said) pane.append(el("p", "orch-question-text", said));
		if (!isParent && chatPhase(item) === "failed" && !item.blocked)
			actions.append(
				stepButton("Try again on…", item.id, "retry", "t-btn t-primary"),
			);
	}
	actions.append(
		button(isParent ? w.openParent : "Open chat", () =>
			vscode.postMessage(
				isParent
					? { type: "openParent" }
					: { type: "openChat", sessionId: item.id },
			),
		),
	);
	pane.append(actions);
	if (!isParent && fellShort(item)) pane.append(tellBox(item));
	return pane;
}

/** "Needs you": one tab per chat waiting on the person, nothing when none is. */
function needsYouSection(parent, children, w) {
	const items = needsYouItems(parent, data.parentSessionId, children);
	if (!items.length) return null;
	if (!items.some((entry) => entry.item.id === needsTab))
		needsTab = items[0].item.id;
	const section = el("section", "orch-needs");
	const head = el("div", "orch-card-row");
	head.append(
		el("h2", "orch-label", "Needs you"),
		el(
			"span",
			"orch-muted",
			`${items.length} chat${items.length === 1 ? "" : "s"}`,
		),
	);
	const tabs = el("div", "orch-needs-tabs");
	tabs.setAttribute("role", "tablist");
	let open;
	for (const entry of items) {
		const { item, isParent } = entry;
		const tab = el("button", "orch-needs-tab");
		tab.type = "button";
		tab.setAttribute("role", "tab");
		const on = item.id === needsTab;
		tab.setAttribute("aria-selected", String(on));
		if (on) open = entry;
		tab.append(
			el("span", "orch-needs-dot"),
			el("span", "", isParent ? w.parentName : item.title),
			el("span", "orch-needs-kind", needsKind(item)),
		);
		tab.addEventListener("click", () => {
			needsTab = item.id;
			render();
		});
		tabs.append(tab);
	}
	section.append(head, tabs, needsPane(open, children, w));
	return section;
}

/** One step's card in the list. */
function childCard(child) {
	const kind = kindFor(child);
	const card = el(
		"div",
		`orch-card orch-child${child.id === selectedId ? " selected" : ""}`,
	);
	card.tabIndex = 0;
	card.setAttribute("role", "button");
	card.setAttribute("aria-pressed", String(child.id === selectedId));
	const select = () => {
		selectedId = child.id;
		vscode.setState({ selectedId });
		render();
	};
	card.addEventListener("click", select);
	card.addEventListener("keydown", (event) => {
		if (event.key === "Enter" || event.key === " ") {
			event.preventDefault();
			select();
		}
	});
	const top = el("div", "orch-card-row");
	const name = el("span", "orch-name");
	name.append(
		el("span", `orch-dot ${kind}`),
		document.createTextNode(child.title),
	);
	top.append(name, pill(childLabel(child), kind));
	const meta = el("div", "orch-card-row orch-muted");
	meta.append(
		el(
			"span",
			"",
			child.blocked ||
				(child.result?.accepted
					? `Accepted as done${child.result.accepted.detail ? ` · it said: ${child.result.accepted.detail}` : ""}`
					: "") ||
				(fellShort(child) && child.result.detail
					? `${child.result.kind === "blocked" ? "Needs" : "Remains"}: ${child.result.detail}`
					: "") ||
				(child.held && waitsFor(child) ? `Waits for ${waitsFor(child)}` : "") ||
				child.ask ||
				child.activity ||
				plainFlattened(child.report || child.preview) ||
				phaseLabel(child),
		),
		modelChip(child.model),
	);
	const spent = data.cost?.children.find((item) => item.id === child.id)?.cost
		.spentUsd;
	if (spent > 0) meta.append(el("span", "orch-cost-chip", usd(spent)));
	const clash = clashText(child);
	const clashRow = clash ? el("div", "orch-clash", clash) : null;
	const buttons = el("div", "orch-card-actions");
	buttons.append(
		button("Open chat", (event) => {
			event.stopPropagation();
			vscode.postMessage({ type: "openChat", sessionId: child.id });
		}),
	);
	// What it waits on you for (a question, an approval, a partial result) is
	// in "Needs you" above, one tab per chat.
	card.append(top, meta, ...(clashRow ? [clashRow] : []), buttons);
	return card;
}

/** A stage the plan named that has no chat yet. */
function plannedCard(step) {
	const card = el("div", "orch-card orch-child orch-planned");
	const top = el("div", "orch-card-row");
	const name = el("span", "orch-name");
	name.append(el("span", "orch-dot idle"), document.createTextNode(step.title));
	top.append(name, pill("Planned", "idle"));
	card.append(top);
	if (step.after?.length)
		card.append(
			el(
				"div",
				"orch-card-row orch-muted",
				`Starts after ${step.after.join(", ")}`,
			),
		);
	return card;
}

/**
 * The steps in waves: a step is one wave after the latest step it waits for,
 * so the first wave starts at once and each later one starts as what it waits
 * for finishes. A planned stage goes one wave after the stages it follows.
 */
function stepWaves(children, planned, plan) {
	const byId = new Map(children.map((child) => [child.id, child]));
	const level = new Map();
	const depth = (child, trail = new Set()) => {
		if (level.has(child.id)) return level.get(child.id);
		if (trail.has(child.id)) return 0;
		trail.add(child.id);
		let found = 0;
		for (const step of child.after || []) {
			const earlier = byId.get(step.id);
			if (earlier) found = Math.max(found, depth(earlier, trail) + 1);
		}
		level.set(child.id, found);
		return found;
	};
	for (const child of children) depth(child);
	const titles = (plan || []).map((stage) => stage.title);
	const stageLevel = new Map();
	for (const child of children) {
		const own = level.get(child.id);
		const names = Array.isArray(child.stages)
			? child.stages.map((index) => titles[index]).filter(Boolean)
			: [child.title];
		for (const name of names)
			stageLevel.set(name, Math.max(stageLevel.get(name) ?? 0, own));
	}
	const plannedLevel = new Map();
	const plannedDepth = (step, trail = new Set()) => {
		if (plannedLevel.has(step.title)) return plannedLevel.get(step.title);
		if (trail.has(step.title)) return 0;
		trail.add(step.title);
		let found = 0;
		for (const name of step.after || []) {
			if (stageLevel.has(name))
				found = Math.max(found, stageLevel.get(name) + 1);
			else {
				const other = planned.find((item) => item.title === name);
				if (other) found = Math.max(found, plannedDepth(other, trail) + 1);
			}
		}
		plannedLevel.set(step.title, found);
		return found;
	};
	for (const step of planned) plannedDepth(step);
	const last = Math.max(-1, ...level.values(), ...plannedLevel.values());
	const waves = [];
	for (let index = 0; index <= last; index++)
		waves.push({
			children: children.filter((child) => level.get(child.id) === index),
			planned: planned.filter((step) => plannedLevel.get(step.title) === index),
		});
	return waves.filter((wave) => wave.children.length || wave.planned.length);
}

/**
 * What the steps still to run should cost, from what the finished ones did:
 * their average, times the steps left, as a range. Nothing until a step has
 * finished, and nothing once none is left.
 */
function forecastLine(children) {
	const costOf = (id) =>
		data.cost?.children.find((item) => item.id === id)?.cost.spentUsd ?? 0;
	const settled = children.filter(
		(child) => chatPhase(child) === "done" && costOf(child.id) > 0,
	);
	const left =
		children.filter(
			(child) => child.held || child.stalled || chatPhase(child) === "running",
		).length + plannedSteps(data.plannedSteps, children).length;
	if (!settled.length || !left) return null;
	const average =
		settled.reduce((sum, child) => sum + costOf(child.id), 0) / settled.length;
	const low = average * left * 0.7;
	const high = average * left * 1.3;
	const spent = data.cost?.total.spentUsd ?? 0;
	const limit = Number(data.budgetUsd);
	const fits =
		limit > 0
			? spent + high <= limit
				? " · fits the limit"
				: spent + low > limit
					? " · likely to pass the limit"
					: " · may pass the limit"
			: "";
	return el(
		"p",
		"orch-cost orch-muted",
		`Remaining ${left} step${left === 1 ? "" : "s"} ≈ ${usd(low)}–${usd(high)}${fits}`,
	);
}

/** Opens a merge request (or any https link) in the browser. */
function linkButton(label, url) {
	const node = el("a", "orch-link", label);
	node.href = url;
	node.addEventListener("click", (event) => {
		event.preventDefault();
		vscode.postMessage({ type: "openLink", url });
	});
	return node;
}

/**
 * Once it has finished: what it made and what it cost, step by step, what was
 * left undone (each with a chat to carry it on), and its plan to keep.
 */
function summarySection(children, state, w) {
	const section = el("section", "orch-card orch-summary-card");
	const costOf = (id) =>
		data.cost?.children.find((item) => item.id === id)?.cost.spentUsd ?? 0;
	const top = el("div", "orch-card-row");
	top.append(el("h2", "orch-sel-name", "Summary"));
	const ends = children
		.map((child) => Date.parse(child.runEndedAt || ""))
		.filter(Number.isFinite);
	const began = Date.parse(data.startedAt || "");
	const took =
		Number.isFinite(began) && ends.length
			? ` · took ${minutes(Math.max(...ends) - began)}`
			: "";
	top.append(
		el(
			"span",
			"orch-muted",
			`${data.cost ? usd(data.cost.total.spentUsd) : ""}${took}`,
		),
	);
	section.append(top);
	const accepted = children.filter((child) => child.result?.accepted);
	const short = children.filter(fellShort);
	const failed = children.filter(
		(child) => child.blocked || chatPhase(child) === "failed",
	);
	const done = children.filter(
		(child) =>
			chatPhase(child) === "done" &&
			!fellShort(child) &&
			!child.result?.accepted,
	);
	const requests = data.mergeRequests || [];
	const counts = el("div", "orch-summary-counts");
	for (const [number, label] of [
		[done.length, "done"],
		[accepted.length, "accepted as partial"],
		[short.length, "did not finish"],
		[failed.length, "failed or did not start"],
		[requests.length, `merge request${requests.length === 1 ? "" : "s"}`],
	]) {
		if (!number && label !== "done") continue;
		const item = el("span");
		item.append(el("strong", "", String(number)), ` ${label}`);
		counts.append(item);
	}
	section.append(counts);
	if (requests.length) {
		section.append(el("h3", "orch-label", "Merge requests"));
		for (const request of requests) {
			const row = el("div", "orch-summary-row");
			row.append(linkButton(request.label || request.url, request.url));
			section.append(row);
		}
	}
	const open = [...accepted, ...short];
	if (open.length) {
		section.append(el("h3", "orch-label", "Still open"));
		for (const child of open) {
			const left = child.result?.accepted?.detail || child.result?.detail;
			const row = el("div", "orch-summary-open");
			row.append(
				el(
					"p",
					"orch-remains",
					`${child.title}${child.result?.accepted ? " was accepted as partial" : " did not finish"}${left ? `: ${left}` : "."}`,
				),
				button("Make it a follow-up chat", () =>
					vscode.postMessage({ type: "followUp", sessionId: child.id }),
				),
			);
			section.append(row);
		}
	}
	section.append(el("h3", "orch-label", business ? "Steps" : "Children"));
	for (const child of children) {
		const row = el("div", "orch-summary-row");
		const start = Date.parse(child.runStartedAt || "");
		const end = Date.parse(child.runEndedAt || "");
		const facts = el("span", "orch-muted");
		facts.textContent = [
			Number.isFinite(start) && Number.isFinite(end)
				? minutes(end - start)
				: "",
			costOf(child.id) > 0 ? usd(costOf(child.id)) : "",
		]
			.filter(Boolean)
			.join(" · ");
		const right = el("span", "orch-summary-right");
		right.append(
			facts,
			pill(
				child.result?.accepted ? "Accepted" : childLabel(child),
				kindFor(child),
			),
		);
		row.append(el("span", "", child.title), right);
		section.append(row);
	}
	const actions = el("div", "orch-card-actions");
	actions.append(
		button(
			w.openParent,
			() => vscode.postMessage({ type: "openParent" }),
			"t-btn t-primary",
		),
		button("Save plan as template", () =>
			vscode.postMessage({ type: "saveTemplate" }),
		),
	);
	section.append(actions);
	section.dataset.state = state;
	return section;
}

function render() {
	repaint();
}

/** The whole orchestration tab, drawn into `root`. */
export function buildOrchestration(root) {
	if (!data) {
		root.append(el("p", "empty", "This orchestration is no longer available."));
		return;
	}
	const progress = orchestrationProgress(data);
	const state = orchestrationState(data);
	const children = orderChildren(data.children || []);
	const finished = ["done", "incomplete", "failed", "cancelled"].includes(
		state,
	);
	if (!children.some((child) => child.id === selectedId))
		selectedId = children[0]?.id || null;

	const head = el("header", "orch-head");
	const title = el("div", "orch-title-row");
	const heading = el("div", "orch-heading");
	heading.append(el("h1", "orch-title", data.title));
	if (data.objective) {
		// A plan can be thousands of characters: show three lines, the rest on
		// request, so the children are on screen without scrolling past it.
		// A plan handed over from a chat is markdown: folded, a plain three-line
		// preview of it; open, rendered the way a chat renders it (headings, lists,
		// tables, code) instead of the raw marks.
		const shown = data.objective.replace(/^carry out this plan:\s*/i, "");
		const long = shown.length > 240;
		if (long && !objectiveOpen) {
			heading.append(
				el("p", "orch-objective clamped", plainFlattened(shown, 400)),
			);
		} else {
			const full = el("div", "orch-objective orch-objective-open");
			full.innerHTML = renderMarkdown(shown);
			heading.append(full);
		}
		if (long)
			heading.append(
				button(
					objectiveOpen ? "Show less" : "Show the full prompt",
					() => {
						objectiveOpen = !objectiveOpen;
						render();
					},
					"t-btn orch-more",
				),
			);
	}
	title.append(heading, pill(STATE_WORD[state] || "Idle", state));
	head.append(title);
	const summary = el("div", "orch-summary");
	const w = words();
	const counts = [`${progress.done} of ${progress.total} ${w.done}`];
	if (progress.running) counts.push(`${progress.running} running`);
	// The same chats as the "Needs you" tabs: a step that stopped partial
	// waits on you too.
	const needing = needsYouItems(
		{ status: data.parentStatus, ...(data.parent || {}) },
		data.parentSessionId,
		children,
	).length;
	counts.push(`${needing} need${needing === 1 ? "s" : ""} you`);
	if (progress.failed) counts.push(`${progress.failed} failed`);
	if (progress.blocked) counts.push(`${progress.blocked} held back`);
	summary.append(
		el("strong", "", progress.total ? counts[0] : w.planning),
		el(
			"span",
			"orch-muted",
			progress.total ? ` · ${counts.slice(1).join(" · ")}` : "",
		),
	);
	const spend = costLine(data.cost, data.budgetUsd);
	if (spend) head.append(spend);
	const forecast = finished ? null : forecastLine(children);
	if (forecast) head.append(forecast);
	const actions = el("div", "orch-actions");
	if (!data.stopped && data.parentSessionId) {
		const saved =
			"Ends every run and saves what each step has done as a commit on its own branch.";
		if (stopping) {
			const stop = button("Stopping…", () => {}, "t-btn t-danger");
			stop.disabled = true;
			actions.append(stop);
		} else if (confirmingStop) {
			const group = el("span", "orch-confirm");
			group.setAttribute("role", "group");
			group.setAttribute("aria-label", "Confirm stop");
			const yes = button(
				"Yes, stop",
				() => stopNow(),
				"t-btn t-danger orch-stop-yes",
			);
			yes.title = saved;
			group.append(
				el("span", "orch-muted", "Every run ends now."),
				button("Cancel", () => setConfirmingStop(false), "t-btn t-ghost"),
				yes,
			);
			actions.append(group);
		} else {
			const stop = button(
				business ? "Stop" : "Stop orchestration",
				() => setConfirmingStop(true),
				"t-btn t-danger",
			);
			stop.title = saved;
			actions.append(stop);
		}
	}
	if (!business)
		actions.append(
			button("Open on grid", () => vscode.postMessage({ type: "openOnGrid" })),
		);
	summary.append(actions);
	head.append(summary);
	const bar = el("div", "orch-bar");
	bar.setAttribute("role", "progressbar");
	bar.setAttribute("aria-valuemin", "0");
	bar.setAttribute("aria-valuemax", String(progress.total || 1));
	bar.setAttribute("aria-valuenow", String(progress.done));
	bar.setAttribute("aria-label", "Children done");
	const fill = el("i");
	fill.style.width = `${progress.total ? Math.round((progress.done / progress.total) * 100) : 0}%`;
	bar.append(fill);
	head.append(bar);
	root.append(head);
	const needs = needsYouSection(
		{ status: data.parentStatus, ...(data.parent || {}) },
		children,
		w,
	);
	if (needs) root.append(needs);
	if (finished) root.append(summarySection(children, state, w));

	const columns = el("div", "orch-columns");
	const list = el("section", "orch-list");
	list.append(el("h2", "orch-label", w.parent));
	const parent = { status: data.parentStatus, ...(data.parent || {}) };
	const parentCard = el("div", "orch-card orch-parent");
	const parentTop = el("div", "orch-card-row");
	parentTop.append(
		el("span", "orch-name", w.parentName),
		modelChip(data.parentModel),
	);
	parentCard.append(parentTop);
	const watching = children.some((child) =>
		["running", "approval", "question"].includes(chatPhase(child)),
	);
	parentCard.append(
		el(
			"p",
			"orch-muted",
			watching
				? w.watching
				: plainFlattened(data.parentReport || data.parentPreview) ||
						phaseLabel(parent),
		),
	);
	const policy = policyLine(data);
	if (policy) parentCard.append(el("p", "orch-muted", policy));
	// Its question or approval is answered in "Needs you" above.
	const recent = children
		.flatMap((child) =>
			(child.steers || []).map((steer) => ({ ...steer, child: child.title })),
		)
		.sort((a, b) => String(b.at).localeCompare(String(a.at)))
		.slice(0, 3);
	for (const steer of recent)
		parentCard.append(
			steerRow(
				steer,
				steer.from === "you"
					? `You told the orchestrator about ${steer.child}`
					: `Told ${steer.child}`,
			),
		);
	const parentActions = el("div", "orch-card-actions");
	parentActions.append(
		button(w.openParent, () => vscode.postMessage({ type: "openParent" })),
	);
	parentCard.append(parentActions);
	list.append(parentCard);

	list.append(el("h2", "orch-label", w.children));
	// Planned steps listed below are what is coming, so the empty-list note
	// ("no child chats yet") would contradict them: it says what is waiting.
	const upcoming = plannedSteps(data.plannedSteps, children).length;
	if (!children.length && upcoming)
		list.append(
			el(
				"p",
				"orch-muted",
				business
					? "Nothing has started yet. The steps below start in order."
					: "No chat has started yet. The steps below start in order, each in its own chat.",
			),
		);
	if (!children.length && !upcoming)
		list.append(
			el(
				"p",
				"orch-muted",
				business
					? "No steps yet. HitchQuill is still getting ready; they appear here when it starts the first one. Open the main chat to see what it is doing."
					: "No child chats yet. The orchestrator is still preparing (reading, setting up); they appear here when it starts the first one. Open the parent chat to see what it is doing.",
			),
		);
	// The steps in waves, so it is clear why one has not started: it waits
	// for a step in an earlier wave. One wave is just the list.
	const waves = stepWaves(
		children,
		plannedSteps(data.plannedSteps, children),
		data.plannedSteps,
	);
	for (const [index, wave] of waves.entries()) {
		let box = list;
		if (waves.length > 1) {
			box = el("div", "orch-wave");
			box.append(
				el(
					"p",
					"orch-wave-label",
					index === 0 ? "Wave 1 · starts first" : `Wave ${index + 1}`,
				),
			);
			list.append(box);
		}
		for (const child of wave.children) box.append(childCard(child));
		for (const step of wave.planned) box.append(plannedCard(step));
	}

	const detail = el("aside", "orch-detail");
	const selected = children.find((child) => child.id === selectedId);
	if (selected) detail.append(...selectedPanel(selected, w));
	else
		detail.append(el("p", "orch-muted", "Select a child to see its details."));

	columns.append(list, detail);
	root.append(columns);
}

/** Where this module posts and how it repaints. `getState`/`setState` keep the
 * picked step across reloads of the full tab. */
export function configureOrchestration(host) {
	vscode = {
		postMessage: host.postMessage,
		getState: host.getState ?? (() => undefined),
		setState: host.setState ?? (() => {}),
	};
	repaint = host.render;
	selectedId = vscode.getState()?.selectedId || selectedId;
}

/** The latest orchestration the host sent. */
export function setOrchestration(next, options = {}) {
	data = next;
	business = options.business === true;
	now = options.now || Date.now();
}

/** The orchestrator's card: what it is doing, how it picks models, and the
 * latest steers it sent or passed on. */
function parentSection(children, w) {
	const parent = { status: data.parentStatus, ...(data.parent || {}) };
	const card = el("div", "orch-card orch-parent");
	const top = el("div", "orch-card-row");
	top.append(
		el("span", "orch-name", w.parentName),
		modelChip(data.parentModel),
	);
	card.append(top);
	const watching = children.some((child) =>
		["running", "approval", "question"].includes(chatPhase(child)),
	);
	card.append(
		el(
			"p",
			"orch-muted",
			watching
				? w.watching
				: plainFlattened(data.parentReport || data.parentPreview) ||
						phaseLabel(parent),
		),
	);
	const policy = policyLine(data);
	if (policy) card.append(el("p", "orch-muted", policy));
	const recent = children
		.flatMap((child) =>
			(child.steers || []).map((steer) => ({ ...steer, child: child.title })),
		)
		.sort((a, b) => String(b.at).localeCompare(String(a.at)))
		.slice(0, 3);
	for (const steer of recent)
		card.append(
			steerRow(
				steer,
				steer.from === "you"
					? `You told the orchestrator about ${steer.child}`
					: `Told ${steer.child}`,
			),
		);
	const actions = el("div", "orch-card-actions");
	actions.append(
		button(w.openParent, () => vscode.postMessage({ type: "openParent" })),
	);
	if (data.stopped || orchestrationState(data) === "done")
		actions.append(
			button("Save plan as template", () =>
				vscode.postMessage({ type: "saveTemplate" }),
			),
		);
	card.append(actions);
	return card;
}

/** The line under the title: steps done, running, needing you, failed and
 * held back, what it has cost, what the rest should cost, and the full prompt
 * when the objective is long. */
function overviewSection(children, finished, w) {
	const box = el("div", "orch-overview");
	const progress = orchestrationProgress(data);
	const counts = [`${progress.done} of ${progress.total} ${w.done}`];
	if (progress.running) counts.push(`${progress.running} running`);
	const needing = needsYouItems(
		{ status: data.parentStatus, ...(data.parent || {}) },
		data.parentSessionId,
		children,
	).length;
	counts.push(`${needing} need${needing === 1 ? "s" : ""} you`);
	if (progress.failed) counts.push(`${progress.failed} failed`);
	if (progress.blocked) counts.push(`${progress.blocked} held back`);
	const line = el("p", "orch-overview-line");
	line.append(
		el("strong", "", progress.total ? counts[0] : w.planning),
		el(
			"span",
			"orch-muted",
			progress.total ? ` · ${counts.slice(1).join(" · ")}` : "",
		),
	);
	box.append(line);
	const bar = el("div", "orch-bar");
	bar.setAttribute("role", "progressbar");
	bar.setAttribute("aria-valuemin", "0");
	bar.setAttribute("aria-valuemax", String(progress.total || 1));
	bar.setAttribute("aria-valuenow", String(progress.done));
	bar.setAttribute("aria-label", "Steps done");
	const fill = el("i");
	fill.style.width = `${progress.total ? Math.round((progress.done / progress.total) * 100) : 0}%`;
	bar.append(fill);
	box.append(bar);
	const spend = costLine(data.cost, data.budgetUsd);
	if (spend) box.append(spend);
	const forecast = finished ? null : forecastLine(children);
	if (forecast) box.append(forecast);
	if (data.stopped?.outcome || data.stopped?.reason)
		box.append(
			el(
				"p",
				"orch-muted",
				[data.stopped.outcome, data.stopped.reason].filter(Boolean).join(" · "),
			),
		);
	const shown = String(data.objective || "").replace(
		/^carry out this plan:\s*/i,
		"",
	);
	if (shown.length > 240) {
		if (objectiveOpen) {
			const full = el("div", "orch-objective orch-objective-open");
			full.innerHTML = renderMarkdown(shown);
			box.append(full);
		}
		box.append(
			button(
				objectiveOpen ? "Show less" : "Show the full prompt",
				() => {
					objectiveOpen = !objectiveOpen;
					render();
				},
				"t-btn orch-more",
			),
		);
	}
	return box;
}

/** A step the plan named that has no chat yet, as the map page's inspector. */
function plannedPanel(step) {
	const nodes = [];
	const head = el("div", "orch-sel-head");
	head.append(el("h2", "orch-sel-name", step.title), pill("Planned", "idle"));
	nodes.push(head);
	nodes.push(
		el(
			"p",
			"orch-muted",
			step.after?.length
				? `Starts after ${step.after.join(", ")}. Its chat starts when the orchestrator reaches it.`
				: "Its chat starts when the orchestrator reaches it.",
		),
	);
	return nodes;
}

/**
 * The orchestration as the app's Orchestrations page draws it round its map:
 * the overview, "Needs you", the summary once it has finished, the
 * orchestrator's card, the picked step's panel (report, steers, "Tell the
 * orchestrator") and the plan in waves. Each step's label and kind come from
 * the same rules as the full tab, so the two never disagree.
 */
export function orchestrationMapParts(pickedId) {
	if (!data) return null;
	const w = words();
	const state = orchestrationState(data);
	const children = orderChildren(data.children || []);
	const planned = plannedSteps(data.plannedSteps, children);
	const finished = ["done", "incomplete", "failed", "cancelled"].includes(
		state,
	);
	const pickedChild =
		children.find((child) => child.id === pickedId) ||
		children.find((child) => kindFor(child) === "waiting") ||
		children.find((child) => kindFor(child) === "running") ||
		children[0];
	const pickedPlan = planned.find(
		(step) => `planned:${step.title}` === pickedId,
	);
	const waves = stepWaves(children, planned, data.plannedSteps).map(
		(wave, index, all) => ({
			label:
				all.length > 1
					? index === 0
						? "Wave 1 · starts first"
						: `Wave ${index + 1}`
					: "",
			steps: [
				...wave.children.map((child) => ({
					id: child.id,
					title: child.title,
					label: child.result?.accepted ? "Accepted" : childLabel(child),
					kind: kindFor(child),
					after: (child.after || []).map((step) => step.title),
					planned: false,
				})),
				...wave.planned.map((step) => ({
					id: `planned:${step.title}`,
					title: step.title,
					label: "Planned",
					kind: "idle",
					after: step.after || [],
					planned: true,
				})),
			],
		}),
	);
	const picked = pickedPlan
		? `planned:${pickedPlan.title}`
		: pickedChild?.id || waves[0]?.steps[0]?.id;
	return {
		state,
		stateWord: STATE_WORD[state] || "Idle",
		picked,
		waves,
		overview: overviewSection(children, finished, w),
		needs: needsYouSection(
			{ status: data.parentStatus, ...(data.parent || {}) },
			children,
			w,
		),
		summary: finished ? summarySection(children, state, w) : null,
		parent: parentSection(children, w),
		step: pickedPlan
			? plannedPanel(pickedPlan)
			: pickedChild
				? selectedPanel(pickedChild, w)
				: [el("p", "orch-muted", "No steps yet.")],
	};
}
