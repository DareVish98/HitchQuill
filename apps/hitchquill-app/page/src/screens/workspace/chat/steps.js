// What a step is called in the chat: readable words for each tool call,
// never the raw tool name. The same names HitchQuill Code's chat gives
// (media/chat.js describeStep, activitySentence, toolLabel); the shared
// helpers come from its chat-ui.mjs.
import { pollingLabel, waitDescription } from "@media/chat-ui.mjs";

export const STEP_ICONS = {
	command: "terminal",
	read: "file",
	edit: "edit",
	mcp: "plug",
	skill: "library",
	subagent: "orchestration",
	thinking: "info",
	checkpoint: "pin",
	evidence: "check",
	canvas: "chart",
	artifact: "upload",
	input: "terminal",
	approval: "shield",
	steer: "chat",
	note: "info",
};

const PAST_TO_PRESENT = {
	ran: "Running",
	read: "Reading",
	wrote: "Writing",
	made: "Making",
	got: "Getting",
	found: "Finding",
	built: "Building",
	set: "Setting",
	put: "Putting",
	took: "Taking",
	sent: "Sending",
	began: "Beginning",
	did: "Doing",
	saw: "Seeing",
	left: "Leaving",
	kept: "Keeping",
	showed: "Showing",
	hit: "Hitting",
	cut: "Cutting",
};

/** "Checked the pods" -> "Checking the pods"; unknown first words stay.
 * @param {string} text */
export function presentTense(text) {
	const match = String(text).match(/^(\S+)([\s\S]*)$/);
	if (!match) return text;
	const [, first, rest] = match;
	const mapped =
		PAST_TO_PRESENT[
			/** @type {keyof typeof PAST_TO_PRESENT} */ (first.toLowerCase())
		];
	if (mapped) return mapped + rest;
	if (!/^[A-Z][a-z]+ed$/.test(first)) return text;
	const stem = first.slice(0, -2);
	if (/[^aeiou]i$/.test(stem)) return `${stem.slice(0, -1)}ying${rest}`;
	return `${stem}ing${rest}`;
}

/** A field of a tool call: live calls carry it at the top, saved ones under
 * `arguments`. @param {any} request @param {string} name */
export function field(request, name) {
	return request?.[name] ?? request?.arguments?.[name];
}

/** The command line a run step ran. @param {any} request */
export function commandLine(request) {
	const args = field(request, "args");
	return [field(request, "command"), ...(Array.isArray(args) ? args : [])]
		.filter(Boolean)
		.join(" ");
}

/** @param {string} action */
export function browserVerb(action) {
	return (
		{
			tabs: "Listed existing browser tabs",
			select: "Selected a browser tab",
			open: "Opened",
			screenshot: "Looked at the page",
			read: "Read the page",
			click: "Clicked",
			type: "Typed",
			key: "Pressed a key",
			scroll: "Scrolled",
			close: "Finished using the browser",
		}[action] || "Used the browser"
	);
}

/** What a wait waits on. @param {any} request */
export function waitSubject(request = {}) {
	const condition = field(request, "condition");
	if (condition === "file") return `file ${field(request, "path") || ""}`;
	if (condition === "process")
		return `process ${field(request, "processId") || ""}`;
	if (condition === "task") return `task ${field(request, "taskId") || ""}`;
	if (condition === "ci_job")
		return field(request, "ciJob")
			? `job ${field(request, "ciJob")} in pipeline ${field(request, "ciPipelineId") || ""}`
			: `pipeline ${field(request, "ciPipelineId") || ""}`;
	const line = commandLine(request);
	return line.length > 56 ? `${line.slice(0, 55)}…` : line;
}

/** "checks every 30s". @param {any} request */
export function waitHint(request = {}) {
	const interval = Number(field(request, "intervalSeconds"));
	const span = (/** @type {number} */ seconds) =>
		seconds < 90
			? `${Math.round(seconds)}s`
			: seconds < 5400
				? `${Math.round(seconds / 60)} min`
				: `${(seconds / 3600).toFixed(1)} h`;
	return interval > 0 ? `checks every ${span(interval)}` : "";
}

/** @param {any} request */
export function waitLimitText(request = {}) {
	const timeout = Number(field(request, "timeoutSeconds") ?? 1800);
	const minutes = Math.round(timeout / 60);
	return `Gives up after ${timeout < 120 ? `${Math.round(timeout)}s` : `${minutes} min`} if it never sees the result.`;
}

/**
 * A step's kind, verb and code-font subject.
 * @param {any} request
 * @param {string} [target]
 * @returns {{ kind: string, verb: string, code: string, described: string, pastTitle?: string }}
 */
export function describeStep(request = {}, target = "") {
	const f = (/** @type {string} */ name) => field(request, name);
	const path = f("path") || "";
	let kind = "tool";
	let verb = "";
	let code = "";
	let described = "";
	let pastTitle;
	switch (request.tool) {
		case "run":
			kind = "command";
			code = target || commandLine(request);
			described = String(f("description") || "").trim();
			if (described) {
				pastTitle = described;
				verb = presentTense(described);
			}
			break;
		case "readFile":
			kind = "read";
			verb = "Read";
			code = path;
			break;
		case "listDir":
			kind = "read";
			verb = "Listed";
			code = path;
			break;
		case "grepSearch":
		case "semanticSearch":
		case "historySearch":
			kind = "read";
			verb = "Searched";
			code = f("pattern") || f("query") || "";
			break;
		case "chatHistory":
			kind = "read";
			verb = "Looked through your chats";
			code = f("query") || f("action") || "";
			break;
		case "glob":
			kind = "read";
			verb = "Found files";
			code = f("pattern") || "";
			break;
		case "prepareWorktree":
			kind = "edit";
			verb = f("existingPath")
				? "Selected existing workspace"
				: "Prepared isolated workspace";
			code = f("existingPath") || f("task") || "";
			break;
		case "gitInfo":
			kind = "read";
			verb = "Checked git";
			code = `git ${f("action") || ""}`.trim();
			break;
		case "fileOps":
			kind = "edit";
			verb =
				f("action") === "move"
					? "Moved"
					: f("action") === "delete"
						? "Deleted"
						: "Created folder";
			code = f("action") === "move" && f("to") ? `${path} → ${f("to")}` : path;
			break;
		case "gitRebasePush":
			kind = "command";
			verb = "Rebased and pushed";
			code = f("onto") || "onto the default branch";
			break;
		case "ci":
			kind = "read";
			verb = f("action") === "retry" ? "Retried in CI" : "Checked CI";
			code = [f("action"), f("jobName") || f("url") || ""]
				.filter(Boolean)
				.join(" ");
			break;
		case "dataQuery":
			kind = "read";
			verb = "Queried";
			code = [path, f("query")].filter(Boolean).join(" · ");
			break;
		case "kubectl":
			kind = "command";
			code = target || `kubectl ${(f("args") || []).join(" ")}`.trim();
			break;
		case "readDocument":
			kind = "read";
			verb = "Read document";
			code = path;
			break;
		case "readFolder":
			kind = "read";
			verb =
				f("detail") === "list" ? "Listed documents in" : "Read documents in";
			code = path;
			break;
		case "writeDocument":
			kind = "edit";
			verb = "Saved document";
			code = path;
			break;
		case "mergeRequest":
			kind = "read";
			verb = "Read merge request";
			code = f("url") || [f("project"), f("iid")].filter(Boolean).join("!");
			break;
		case "webFetch":
			kind = "read";
			verb = "Fetched";
			code = f("url") || "";
			break;
		case "appInput":
			verb =
				{
					focus: "Focused an app window",
					read: "Read an app window",
					click: "Clicked in another app",
					type: "Typed in another app",
					key: "Pressed a key in another app",
					scroll: "Scrolled in another app",
					release: "Stopped controlling other apps",
				}[/** @type {string} */ (f("action"))] || "Controlled another app";
			break;
		case "screen":
			kind = "read";
			verb =
				f("action") === "windows"
					? "Looked at the open windows"
					: "Looked at a window on your screen";
			break;
		case "browser":
			kind = "read";
			verb = browserVerb(f("action"));
			code = f("url") || "";
			break;
		case "webSearch":
			kind = "read";
			verb = "Searched the web";
			code = f("query") || "";
			break;
		case "taskOutput":
			verb = "Checked on a sub-agent";
			code = f("taskId") || "";
			break;
		case "chatTask":
			verb =
				f("action") === "create"
					? "Started a child chat"
					: f("action") === "message"
						? "Messaged a child chat"
						: "Checked on child chats";
			code = f("title") || "";
			break;
		case "appData":
			kind = "read";
			verb =
				{
					usage_summary: "Checked usage",
					app_status: "Checked the app's status",
					cloud_tasks: "Checked cloud tasks",
					app_library: "Looked through the Library",
					app_settings: "Read the settings",
					scheduled_tasks: "Checked scheduled tasks",
				}[/** @type {string} */ (f("name"))] ||
				"Looked something up in the app";
			code =
				f("query") || [f("groupBy"), f("range")].filter(Boolean).join(" · ");
			break;
		case "appView":
			kind = "read";
			verb =
				{
					list: "Listed the app's views",
					open: "Opened a view",
					read: "Read a view",
				}[/** @type {string} */ (f("action"))] || "Looked at the app";
			code = [f("view"), f("tab"), f("query")].filter(Boolean).join(" · ");
			break;
		case "readCloudTaskLog":
			kind = "read";
			verb =
				f("stream") === "pod"
					? "Read a cloud task's pod output"
					: "Read a cloud task's log";
			code = f("query") || String(f("task") || "").slice(0, 8);
			break;
		case "manageScheduledTask":
			verb = "Changed a scheduled task";
			code = f("task") || "";
			break;
		case "writeFile":
			kind = "edit";
			verb = "Wrote";
			code = path;
			break;
		case "applyPatch":
		case "searchReplace":
		case "editBatch":
			kind = "edit";
			verb = "Edited";
			code = path || target;
			break;
		case "mcpTool": {
			kind = "mcp";
			verb = f("name") || "tool";
			const values = f("arguments");
			code = firstArgumentText(
				values && typeof values === "object" ? values : request.arguments,
			);
			break;
		}
		case "createCanvas":
		case "updateCanvas":
			kind = "canvas";
			verb =
				request.tool === "createCanvas" ? "Created canvas" : "Updated canvas";
			code = path;
			break;
		case "showMockup":
			kind = "canvas";
			verb = "Drew a mockup";
			code = f("title") || "";
			break;
		case "publishArtifact":
			kind = "artifact";
			verb = "Publish";
			code = path;
			break;
		case "waitFor":
			described = waitDescription(request);
			verb = described;
			if (/^Waiting (?:on|for) /.test(described))
				pastTitle = described.replace(/^Waiting (?:on|for) /, "Waited for ");
			code = waitSubject(request);
			break;
		case "useSkill":
			kind = "skill";
			verb = f("source") === "user" ? "Skill you attached" : "Used skill";
			code = f("skill") || target;
			break;
		case "proposePlan":
			verb = "Proposed a plan";
			break;
		case "updatePlan":
			verb = "Updated the plan";
			break;
		case "proposeCloudTask":
			verb = "Suggested a cloud task";
			code = f("objective") || "";
			break;
		case "proposeScheduledTask":
			verb = "Suggested a scheduled task";
			code = f("name") || "";
			break;
		default:
			verb = "Used a tool";
			code = target;
	}
	return { kind, verb, code: described ? "" : code, described, pastTitle };
}

/** @param {any} value */
function firstArgumentText(value) {
	if (!value || typeof value !== "object") return "";
	for (const key of ["query", "pattern", "path", "file", "uri", "repo"])
		if (typeof value[key] === "string" && value[key]) return value[key];
	const first = Object.entries(value).find(
		([key, item]) =>
			typeof item === "string" && item && key !== "serverId" && key !== "name",
	)?.[1];
	return typeof first === "string" ? first : "";
}

/** What the live line says while a tool runs. @param {any} request
 * @param {boolean} business */
export function activitySentence(request = {}, business = false) {
	const f = (/** @type {string} */ name) => field(request, name);
	const path = f("path") || "";
	switch (request.tool) {
		case "run": {
			const line = commandLine(request);
			const said = String(f("description") || "").trim();
			return (
				pollingLabel(line) ||
				(said ? presentTense(said) : `Running ${line}`.trim())
			);
		}
		case "readFile":
			return `Reading ${path}`;
		case "listDir":
			return `Listing ${path}`;
		case "writeFile":
			return `Writing ${path}`;
		case "applyPatch":
		case "searchReplace":
		case "editBatch":
			return path ? `Editing ${path}` : "Editing files";
		case "grepSearch":
		case "semanticSearch":
		case "historySearch":
			return "Searching the codebase";
		case "chatHistory":
			return "Reading your past chats";
		case "glob":
			return "Finding files";
		case "gitInfo":
			return "Checking git";
		case "screen":
			return "Looking at your screen";
		case "appInput":
			return "Controlling another app (press Stop to take back control)";
		case "browser":
			return business
				? "Using a web browser"
				: `Browser: ${f("action") || "working"}`;
		case "webFetch":
			return "Reading a web page";
		case "webSearch":
			return "Searching the web";
		case "taskOutput":
			return "Checking on a sub-agent";
		case "appData":
			return "Checking the app";
		case "appView":
			return "Looking at the app";
		case "readDocument":
			return `Reading ${path || "a document"}`;
		case "readFolder":
			return `Reading the documents in ${path || "a folder"}`;
		case "writeDocument":
			return `Saving ${path || "a document"}`;
		case "useSkill":
			return `Loading skill ${f("skill") || ""}`.trim();
		case "waitFor":
			return waitDescription(request);
		case "mcpTool":
			return `Calling ${f("serverId") || "a connector"} · ${f("name") || "tool"}`;
		case "createCanvas":
		case "updateCanvas":
			return `Drawing canvas ${path}`;
		case "showMockup":
			return `Drawing ${f("title") || "a mockup"}`;
		case "publishArtifact":
			return `Publishing ${path}`;
		case "askUser":
			return "Waiting for your answer…";
		default: {
			const step = describeStep(request);
			return presentTense(`${step.verb} ${step.code}`.trim()) || "Working";
		}
	}
}

/** "Created 2 files"-style kind for a card class. */
export const STEP_KIND_FOR_CARD = {
	"tool-card": "tool",
	"mcp-tool-card": "mcp",
	"task-card": "subagent",
	"diff-card": "edit",
	"reasoning-card": "thinking",
	checkpoint: "checkpoint",
	"evidence-card": "evidence",
};

/** Waits for a minute or more read as "12 of 30 min".
 * @param {any} request */
export function waitTimeoutMs(request) {
	return Number(field(request, "timeoutSeconds") ?? 1800) * 1000;
}
