import type { HitchQuillClient } from "@hitchquill/client";
import { describeTurns, rewindToTurn, userTurns } from "./chat.js";
import { type CommandIo, CommandUsageError, requireArg } from "./io.js";

/** `hqai sessions rewind|compact`: the non-interactive twins of /rewind and
 * /compact. (`fork` already exists in `sessions`.) */
export async function sessionsRewindCompact(
	client: HitchQuillClient,
	action: "rewind" | "compact",
	args: string[],
	io: CommandIo,
): Promise<number> {
	const sessionId = requireArg(args[0], "session id");
	if (action === "compact") {
		const result = await client.compactSession(sessionId);
		io.emit(
			result,
			`compacted: ${result.beforeTokens} → ${result.afterTokens} tokens`,
		);
		return 0;
	}
	const raw = io.flags.to;
	if (typeof raw !== "string") {
		const turns = userTurns(
			(await client.getSession(sessionId))?.messages ?? [],
		);
		io.emit(
			{ turns },
			turns.length
				? `${describeTurns(turns).join("\n")}\nrewind with: hqai sessions rewind ${sessionId} --to N [--code]`
				: "nothing to rewind",
		);
		return 0;
	}
	const turn = Number(raw);
	if (!Number.isInteger(turn) || turn < 1)
		throw new CommandUsageError("--to must be a message number from the list");
	const result = await rewindToTurn(
		client,
		sessionId,
		turn,
		io.flags.code === true,
	);
	io.emit(
		result,
		`rewound ${result.removedMessages} message${result.removedMessages === 1 ? "" : "s"}${result.restoredFiles.length ? ` and restored ${result.restoredFiles.length} file${result.restoredFiles.length === 1 ? "" : "s"}` : ""}`,
	);
	return 0;
}
