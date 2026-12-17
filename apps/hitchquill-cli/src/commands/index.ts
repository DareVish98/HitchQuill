import { autoCommand, effortCommand } from "./auto.js";
import { feedbackCommand } from "./feedback.js";
import type { CommandHost } from "./host.js";
import { supportCommand } from "./support.js";
import { usageCommand } from "./usage.js";

export { resolveEffort, withSavedAuto } from "./config.js";
export type { CommandHost } from "./host.js";

const COMMANDS: Record<
	string,
	(host: CommandHost, args: string[]) => Promise<number>
> = {
	usage: usageCommand,
	auto: autoCommand,
	effort: effortCommand,
	support: supportCommand,
	feedback: feedbackCommand,
};

export const isExtraCommand = (command: string | undefined): boolean =>
	command !== undefined && Object.hasOwn(COMMANDS, command);

export function runExtraCommand(
	command: string,
	args: string[],
	host: CommandHost,
): Promise<number> {
	const run = COMMANDS[command];
	if (!run) throw host.usageError(`unknown command: ${command}`);
	return run(host, args);
}

export const EXTRA_HELP = `Usage and settings:
  usage [--month|--day|--days N] [--by model|day|chat]   your spend, usage limit, models and biggest chats
  usage --check [--full]       check the dashboard against this computer (like the app's Check My Usage)
  auto show | edit [--set CATEGORY=family:weight,...] [--strategy weighted|economy] [--on|--off] [--reset]
  effort [none|low|medium|high|xhigh|max|default]   default reasoning effort; --effort LEVEL for one run
Support:
  support [--chat ID] [--no-copy]   print and copy the support report (never message text or titles)
  feedback "message" [--attach FILE ...] [--chat ID] [--dry-run]; feedback list
`;
