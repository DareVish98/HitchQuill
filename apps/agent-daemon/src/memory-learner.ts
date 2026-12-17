import { readFile } from "node:fs/promises";
import {
	addSuggestions,
	claimSession,
	LEARNER_INSTRUCTION,
	learnedMemoryPath,
	learnerPrompt,
	learningActive,
	parseLearnedCandidates,
	pruneLearned,
	readLearnedMemory,
	releaseClaim,
	updateLearnedMemory,
} from "@hitchquill/core/learned-memory";

export interface MemoryLearnerDeps {
	/** Where the learned-memory file lives; defaults to `~/.hitchquill`. */
	learnedPath?: string;
	/** The hand-written memory, so its rules are not suggested again. */
	handwrittenPath: string;
	workspace: string;
	/** Chats that are running now, which are never read. */
	busy: ReadonlySet<string>;
	idleMs: number;
	/** Chats older than this are not read; defaults to two weeks. */
	maxAgeMs?: number;
	/** Model calls in one sweep, so turning learning on does not read a whole
	 * history at once; defaults to 3. */
	maxCalls?: number;
	now?: () => number;
	list(): Promise<
		Array<{
			id: string;
			updatedAt: string;
			parentSessionId?: string;
			sideChat?: boolean;
		}>
	>;
	load(id: string): Promise<
		| {
				messages: Array<{ role: string; content: string }>;
				lastRunId?: string;
		  }
		| undefined
	>;
	/** One cheap, tool-free completion; undefined when there is no model. */
	generate(
		instruction: string,
		prompt: string,
	): Promise<{ text: string; usage?: unknown } | undefined>;
	recordUsage?(sessionId: string, runId: string, usage: unknown): Promise<void>;
}

/**
 * One sweep of the memory learner. Reads chats that have been idle, once each,
 * and adds what the person seems to want remembered as `pending` suggestions.
 * Nothing it writes reaches a prompt until the person accepts it. Does nothing
 * unless the person turned learning on. Returns how many suggestions are new.
 */
export async function learnFromIdleSessions(
	deps: MemoryLearnerDeps,
): Promise<number> {
	const path = deps.learnedPath ?? learnedMemoryPath();
	const initial = await readLearnedMemory(path);
	if (!learningActive(initial)) return 0;
	const handwritten = await readFile(deps.handwrittenPath, "utf8").catch(
		() => "",
	);
	const now = deps.now?.() ?? Date.now();
	let created = 0;
	let calls = 0;
	const maxCalls = deps.maxCalls ?? 3;
	const maxAgeMs = deps.maxAgeMs ?? 14 * 86_400_000;
	for (const entry of await deps.list()) {
		if (deps.busy.has(entry.id)) continue;
		// Sub-agent and side chats are not the person talking to HitchQuill.
		if (entry.parentSessionId || entry.sideChat) continue;
		const age = now - Date.parse(entry.updatedAt);
		if (age < deps.idleMs || age > maxAgeMs) continue;
		const current = await readLearnedMemory(path);
		// Turned off meanwhile: stop at once.
		if (!learningActive(current)) return created;
		if (current.processed[entry.id] === entry.updatedAt) continue;
		if (calls >= maxCalls) break;
		// Take the chat before the slow part, so another window sweeping the same
		// chat does not read it too.
		if (!(await claimSession(entry.id, entry.updatedAt, path))) continue;
		let done = false;
		try {
			const session = await deps.load(entry.id);
			const prompt = session
				? learnerPrompt(
						session.messages,
						current.entries.map((item) => item.text),
					)
				: undefined;
			let candidates: ReturnType<typeof parseLearnedCandidates> = [];
			if (prompt) {
				calls++;
				const generated = await deps.generate(LEARNER_INSTRUCTION, prompt);
				// No model right now: the claim is given back below.
				if (!generated) continue;
				candidates = parseLearnedCandidates(generated.text);
				if (generated.usage && session?.lastRunId && deps.recordUsage)
					await deps
						.recordUsage(entry.id, session.lastRunId, generated.usage)
						.catch(() => undefined);
			}
			created += await updateLearnedMemory((file) => {
				if (!learningActive(file)) return 0;
				const added = addSuggestions(file, candidates, {
					sessionId: entry.id,
					workspace: deps.workspace,
					handwritten,
					now: new Date(now),
				});
				pruneLearned(file, new Date(now));
				return added.length;
			}, path);
			done = true;
		} catch {
			// A failed call is tried again at the next sweep.
		} finally {
			if (!done)
				await releaseClaim(entry.id, entry.updatedAt, path).catch(
					() => undefined,
				);
		}
	}
	return created;
}
