/**
 * What a chat asks the person to approve, in their words: "Turn on the
 * scheduled task "Nightly review"", never a request name and its ids. The
 * same line is shown in the app, the browser and Slack, where the person may
 * only have a phone and no idea what `scheduled.setEnabled` is.
 */

/** Names for the things a request points at by id. Each may give up
 * (undefined), and the line then says "a chat" or "a scheduled task". */
export type PlainNames = {
	chat(sessionId: string, folder?: string): Promise<string | undefined>;
	task(id: string): Promise<string | undefined>;
	orchestration(id: string, folder?: string): Promise<string | undefined>;
};

const text = (value: unknown, max = 160): string | undefined => {
	if (typeof value !== "string") return undefined;
	const one = value.replace(/\s+/g, " ").trim();
	if (!one) return undefined;
	return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};
const quoted = (value: string) => `"${value}"`;
const baseName = (folder: unknown) =>
	typeof folder === "string" && folder
		? (folder.split(/[\\/]/).filter(Boolean).pop() ?? folder)
		: undefined;
const count = (list: unknown, one: string, many: string) => {
	const n = Array.isArray(list) ? list.length : 0;
	return n === 1 ? one : `${n} ${many}`;
};

const MODES: Record<string, string> = {
	review: "ask before each change",
	sandbox: "work only in its sandbox",
	allowlist: "only do what is on its allow list",
	default: "ask before each change",
	plan: "plan only, change nothing",
	unrestricted: "do anything without asking",
	bypass: "do anything without asking",
};

const STEP_ACTIONS: Record<string, string> = {
	finish: "Finish",
	accept: "Accept",
	nudge: "Nudge",
	restart: "Restart",
	retry: "Retry",
};

/** "Library: sign in again" for a request with no words of its own. */
function fromName(name: string): string {
	const parts = name.split(".");
	const last = parts.pop() ?? name;
	const words = last
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/[-_]/g, " ")
		.toLowerCase();
	const area = parts[0]
		? parts[0].charAt(0).toUpperCase() + parts[0].slice(1)
		: "";
	return area ? `${area}: ${words}.` : `${words}.`;
}

/**
 * The line for one request. `what` is its catalogue description, used when
 * there is no better wording.
 */
export async function plainAsk(
	name: string,
	args: Record<string, unknown>,
	names: PlainNames,
	what?: string,
): Promise<string> {
	const folder = typeof args.folder === "string" ? args.folder : undefined;
	const chat = async (key = "sessionId") => {
		const id = typeof args[key] === "string" ? String(args[key]) : "";
		const title = id
			? text(await names.chat(id, folder).catch(() => undefined), 80)
			: undefined;
		return title ? `the chat ${quoted(title)}` : "a chat";
	};
	const task = async () => {
		const id = typeof args.id === "string" ? args.id : "";
		const title = id
			? text(await names.task(id).catch(() => undefined), 80)
			: undefined;
		return title ? `the scheduled task ${quoted(title)}` : "a scheduled task";
	};
	const orchestration = async () => {
		const id = typeof args.id === "string" ? args.id : "";
		const title = id
			? text(await names.orchestration(id, folder).catch(() => undefined), 80)
			: undefined;
		return title ? `the orchestration ${quoted(title)}` : "an orchestration";
	};
	const where = baseName(folder);
	switch (name) {
		case "chat.create": {
			const title = text(args.title, 80);
			return `Start a new chat${title ? ` ${quoted(title)}` : ""}${where ? ` in ${where}` : ""}.`;
		}
		case "chat.send": {
			const said = text(args.prompt, 200);
			return `Send a message to ${await chat()}${said ? `: ${quoted(said)}` : "."}`;
		}
		case "chat.rename": {
			const title = text(args.title, 80);
			return `Rename ${await chat()}${title ? ` to ${quoted(title)}` : ""}.`;
		}
		case "chat.fork":
			return `Copy ${await chat()} into a new chat.`;
		case "chat.stop":
			return `Stop ${await chat()} from working.`;
		case "chat.compact":
			return `Summarise ${await chat()} to make room in it.`;
		case "chat.rewind":
			return `Remove the later messages of ${await chat()}, from one message on.`;
		case "chat.permission": {
			const mode = MODES[String(args.permissionMode)];
			return `Change what ${await chat()} may do${mode ? `: ${mode}` : ""}.`;
		}
		case "chat.preferences": {
			const model = text(args.model, 60);
			const effort = text(args.effort, 20);
			const to = [model, effort ? `${effort} effort` : undefined]
				.filter(Boolean)
				.join(", ");
			return `Switch ${await chat()}${to ? ` to ${to}` : " to another model"}.`;
		}
		case "chat.setDefaults": {
			const model = text(args.model, 60);
			const effort = text(args.effort, 20);
			const to = [model, effort ? `${effort} effort` : undefined]
				.filter(Boolean)
				.join(", ");
			return `Change the model new chats start with${to ? ` to ${to}` : ""}.`;
		}
		case "library.slack.setPrefs":
			return "Change your Slack settings.";
		case "account.setThemeColours":
			return "Change the app's colours.";
		case "account.provider.save":
			return "Change where your models come from.";
		case "workspace.archive": {
			const off = args.archived === false;
			const ids = Array.isArray(args.sessionIds)
				? args.sessionIds.filter((id): id is string => typeof id === "string")
				: [];
			let which = ids.length ? `${ids.length} chats` : await chat();
			if (ids.length === 1) {
				const title = text(
					await names.chat(ids[0] ?? "", folder).catch(() => undefined),
					80,
				);
				which = title ? `the chat ${quoted(title)}` : "a chat";
			}
			return `${off ? "Bring back" : "Archive"} ${which}${off ? " from the archive" : ""}.`;
		}
		case "workspace.pin":
			return `${args.pinned === false ? "Unpin" : "Pin"} ${await chat()}.`;
		case "workspace.moveChats":
			return `Move ${count(args.sessionIds, "a chat", "chats")} into ${args.folderId ? "a sidebar folder" : "no folder"}.`;
		case "workspace.createFolder": {
			const title = text(args.name, 80);
			return `Make a sidebar folder${title ? ` ${quoted(title)}` : ""}.`;
		}
		case "workspace.delete":
			return `Delete ${await chat()} and the chats it started.`;
		case "orchestrations.start": {
			const title = text(args.title ?? args.objective ?? args.goal, 120);
			return `Start an orchestration${title ? `: ${quoted(title)}` : ""}.`;
		}
		case "orchestrations.tell": {
			const said = text(args.text, 200);
			return `Tell a step of ${await orchestration()}${said ? `: ${quoted(said)}` : " something"}.`;
		}
		case "orchestrations.step": {
			const verb = STEP_ACTIONS[String(args.action)] ?? "Change";
			return `${verb} a step of ${await orchestration()}.`;
		}
		case "orchestrations.stop":
			return `Stop ${await orchestration()}, keeping its work.`;
		case "scheduled.save": {
			const form =
				args.form && typeof args.form === "object"
					? (args.form as Record<string, unknown>)
					: {};
			if (typeof form.id === "string") {
				const title = text(
					await names.task(form.id).catch(() => undefined),
					80,
				);
				return `Change the scheduled task${title ? ` ${quoted(title)}` : ""}.`;
			}
			const title = text(form.name, 80);
			return `Make a new scheduled task${title ? ` ${quoted(title)}` : ""}.`;
		}
		case "scheduled.runNow":
			return `Run ${await task()} now.`;
		case "scheduled.setEnabled":
			return `Turn ${args.enabled === false ? "off" : "on"} ${await task()}.`;
		case "scheduled.remove":
			return `Delete ${await task()}.`;
		default:
			return what ?? fromName(name);
	}
}
