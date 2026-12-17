/** Text kept in a compact subagent list entry. The full report is `subagent/get`. */
export const COMPACT_OBJECTIVE_CHARS = 600;
export const COMPACT_RESULT_CHARS = 400;

function clip(value: string | undefined, max: number): string | undefined {
	if (value === undefined) return undefined;
	return value.length > max ? `${value.slice(0, max)}…` : value;
}

/**
 * A subagent run as a status view needs it: who, what, how it ended, without
 * the report. Every entry of the full list carries its whole objective and
 * final report, so a workspace with a few hundred finished runs is a couple of
 * megabytes, and the Agents view asked for all of it every two seconds (about
 * 70 MB a minute), which is what got a window disconnected for falling behind.
 */
export function compactSubagentForList<
	T extends {
		objective?: string;
		result?: string;
		error?: string;
		evidence?: unknown[];
		tools?: string[];
	},
>(run: T): T {
	return {
		...run,
		objective: clip(run.objective, COMPACT_OBJECTIVE_CHARS) ?? "",
		result: clip(run.result, COMPACT_RESULT_CHARS),
		error: clip(run.error, COMPACT_RESULT_CHARS),
		evidence: [],
		tools: [],
	};
}
