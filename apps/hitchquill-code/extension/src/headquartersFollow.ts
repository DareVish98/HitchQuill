/**
 * Following a run in Headquarters: one short line per step, from the run's
 * own events. Only what kind of work it is and the file or service it
 * touches; never command arguments, tool output, prompts or reasoning.
 */

type FollowEvent = {
	kind: string;
	payload?: {
		status?: string;
		agentEvent?: { type: string; request?: Record<string, unknown> };
		artifact?: { kind?: string; label?: string };
	};
};

const base = (value: unknown) =>
	typeof value === "string"
		? (value.split(/[\\/]/).filter(Boolean).at(-1) ?? "").slice(0, 60)
		: "";
const word = (value: unknown) =>
	typeof value === "string"
		? (value.trim().split(/\s+/)[0] ?? "").replace(/[^\w.-]/g, "").slice(0, 24)
		: "";
const named = (value: unknown) =>
	typeof value === "string"
		? value.replace(/[^\w .:/-]/g, "").slice(0, 40)
		: "";

/** What a tool call is doing, without its arguments. */
export function describeFollowTool(request: Record<string, unknown>): string {
	const file = base(request.path);
	switch (request.tool) {
		case "readFile":
		case "readDocument":
			return file ? `Reading ${file}` : "Reading a file";
		case "writeFile":
		case "applyPatch":
		case "searchReplace":
		case "writeDocument":
			return file ? `Editing ${file}` : "Editing a file";
		case "editBatch":
			return "Editing several files";
		case "run": {
			const program = word(request.command);
			return program ? `Running ${program}` : "Running a command";
		}
		case "task":
		case "chatTask":
			return "Handing work to a helper";
		case "taskOutput":
			return "Collecting a helper's result";
		case "askUser":
			return "Preparing a question for you";
		case "mcpTool": {
			const server = named(request.serverId);
			return server ? `Visiting ${server}` : "Calling a connector";
		}
		case "semanticSearch":
		case "grepSearch":
		case "glob":
		case "listDir":
			return "Searching the code";
		case "historySearch":
		case "chatHistory":
			return "Reading past chats";
		case "gitInfo":
			return "Checking git";
		case "mergeRequest":
			return "Reading the merge request";
		case "gitRebasePush":
			return "Pushing the branch";
		case "ci":
			return "Checking CI";
		case "webFetch":
		case "webSearch":
			return "Looking on the web";
		case "kubectl":
			return "Checking the cluster";
		default:
			return "Working";
	}
}

/** One line for an event worth showing, or undefined. */
export function describeFollowStep(event: FollowEvent): string | undefined {
	switch (event.kind) {
		case "run.started":
			return "Leaving the desk";
		case "run.waiting":
			return "Waiting for your decision";
		case "run.completed":
			return "Delivered the result";
		case "run.failed":
			return "The run failed";
		case "run.cancelled":
			return "Stopped";
		case "run.artifact-attached": {
			const kind = event.payload?.artifact?.kind;
			return kind === "merge-request"
				? "Opened a merge request"
				: kind === "report"
					? "Writing the report"
					: "Saved a result";
		}
		case "run.output": {
			const agent = event.payload?.agentEvent;
			if (agent?.type === "tool_request" && agent.request)
				return describeFollowTool(agent.request);
			if (agent?.type === "approval_request")
				return "Waiting for your decision";
			return undefined;
		}
		default:
			return undefined;
	}
}
