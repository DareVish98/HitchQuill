/**
 * Plain names for the steps under a chat on the Activity page, instead of the
 * agent's tool names ("readFile", "run", "Tool result"). Pure, so it is tested
 * without the editor. A developer sees the file or command; a business user
 * sees what happened in everyday words.
 */

/** What a step did, kept from its tool request so the label can follow the
 * view the person switches to. */
export interface TaskStep {
	tool?: string;
	path?: string;
	command?: string;
	description?: string;
	server?: string;
	name?: string;
	title?: string;
	effect?: string;
	/** "approval" for a question asked before a step, "result" for a result
	 * whose step was never seen. */
	kind?: "tool" | "approval" | "result";
}

type Loose = Record<string, unknown>;

const text = (value: unknown): string | undefined =>
	typeof value === "string" && value.trim() ? value.trim() : undefined;

/** The parts of a tool request a label needs. */
export function stepFromRequest(request: unknown): TaskStep {
	const r = (request ?? {}) as Loose;
	const args = (r.arguments ?? {}) as Loose;
	const pick = (key: string) => text(r[key]) ?? text(args[key]);
	const edits = Array.isArray(r.edits) ? (r.edits as Loose[]) : [];
	return {
		kind: "tool",
		tool: text(r.tool),
		path: pick("path") ?? text(edits[0]?.path),
		command: pick("command"),
		description: pick("description"),
		server: (pick("serverId") ?? pick("server"))?.replace(/^catalog-/, ""),
		name: pick("name"),
		title: pick("title"),
	};
}

const fileName = (path?: string): string | undefined =>
	path?.split(/[\\/]/).pop() || undefined;

/** Words for a tool name nobody listed: "grepSearch" → "Grep search". */
function words(tool: string): string {
	const spaced = tool
		.replace(/[_-]+/g, " ")
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.toLowerCase()
		.trim();
	return spaced ? spaced[0].toUpperCase() + spaced.slice(1) : "A step";
}

const EFFECT_ASK: Record<string, [developer: string, business: string]> = {
	write: ["Asked to change files", "Asked before changing a file"],
	execute: ["Asked to run a command", "Asked before running a step"],
	network: ["Asked to use the network", "Asked before going online"],
	read: ["Asked to read files", "Asked before reading a file"],
};

export function stepLabel(step: TaskStep, business = false): string {
	if (step.kind === "approval") {
		const pair = step.effect ? EFFECT_ASK[step.effect] : undefined;
		return pair
			? pair[business ? 1 : 0]
			: business
				? "Asked before a step"
				: `Asked for approval${step.effect ? ` (${step.effect})` : ""}`;
	}
	if (step.kind === "result" || !step.tool)
		return business ? "Finished a step" : "Step finished";
	const file = fileName(step.path);
	const at = (verb: string, target?: string) =>
		target ? `${verb} ${target}` : verb;
	if (business)
		switch (step.tool) {
			case "readFile":
				return at("Read", file);
			case "writeFile":
				return at("Wrote", file);
			case "applyPatch":
			case "searchReplace":
			case "editBatch":
				return at("Edited", file);
			case "run":
				return "Ran a step on your computer";
			case "waitFor":
				return "Waited for something to finish";
			case "mcpTool":
				return step.server ? `Used ${step.server}` : "Used a connector";
			case "createCanvas":
			case "updateCanvas":
				return "Worked on a canvas";
			case "showMockup":
				return "Drew a mockup";
			case "publishArtifact":
				return "Published a page";
			case "browser":
				return "Used a web browser";
			case "screen":
				return "Looked at your screen";
			case "appInput":
				return "Controlled another app";
			case "grepSearch":
			case "semanticSearch":
			case "listDir":
			case "glob":
				return "Looked through your files";
			case "chatTask":
				return "Worked with another chat";
			default:
				return "Worked on your request";
		}
	switch (step.tool) {
		case "readFile":
			return at("Read", step.path);
		case "writeFile":
			return at("Wrote", step.path);
		case "applyPatch":
		case "searchReplace":
		case "editBatch":
			return at("Edited", step.path);
		case "run":
			return step.description ?? at("Ran", step.command);
		case "waitFor":
			return step.description ?? "Waited";
		case "mcpTool":
			return step.server
				? `${step.server}${step.name ? ` · ${step.name}` : ""}`
				: "Used a connector";
		case "createCanvas":
			return at("Created canvas", step.path);
		case "updateCanvas":
			return at("Updated canvas", step.path);
		case "showMockup":
			return at("Drew a mockup", step.title && `· ${step.title}`);
		case "publishArtifact":
			return at("Published", step.path);
		case "browser":
			return "Used the browser";
		case "screen":
			return "Looked at the screen";
		case "appInput":
			return "Controlled an app";
		case "grepSearch":
			return "Searched files";
		case "semanticSearch":
			return "Searched the code";
		case "listDir":
			return at("Listed", step.path);
		case "chatTask":
			return step.title
				? `Child chat: ${step.title}`
				: "Worked with a child chat";
		default:
			return at(words(step.tool), file);
	}
}
