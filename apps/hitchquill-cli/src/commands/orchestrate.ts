/**
 * `hqai orchestrate`: start an orchestration from an objective or a plan
 * file, attach to one, and watch it live. Everything goes through RPCs the
 * daemon already has (session/create, session/prompt, session/list,
 * orchestration/cost, session/cancel, session/resume): the orchestrator chat
 * does the ChatTask work, exactly as when the app starts it.
 */
import { readFile } from "node:fs/promises";
import { emitKeypressEvents } from "node:readline";
import { createInterface } from "node:readline/promises";
import type { HitchQuillClient } from "@hitchquill/client";
import type { Session } from "@hitchquill/protocol";
import {
	buildOrchestratorPrompt,
	buildSnapshot,
	cancelHeldStepPrompt,
	cancelRunPrompt,
	messageOrchestratorPrompt,
	messageStepPrompt,
	type OrchestrationSnapshot,
	type ParsedPlan,
	parsePlanFile,
	renderSnapshot,
	renderStepDetail,
	skipStepPrompt,
	snapshotFingerprint,
	titleFromObjective,
} from "./orchestrate-model.js";

export type OrchestrateClient = Pick<
	HitchQuillClient,
	| "createSession"
	| "getSession"
	| "listSessions"
	| "prompt"
	| "interruptNow"
	| "resumeSession"
	| "orchestrationCost"
	| "sessionActivity"
>;

export type OrchestrateDeps = {
	client: OrchestrateClient;
	args: string[];
	flags: Record<string, string | boolean | string[]>;
	env: NodeJS.ProcessEnv;
	json: boolean;
	jsonl: boolean;
	/** Structured output: the CLI's versioned envelope. */
	emit: (kind: "result" | "event", data: unknown) => void;
	signal: AbortSignal;
	input?: NodeJS.ReadStream;
	output?: NodeJS.WriteStream;
	now?: () => number;
	exit: {
		success: number;
		failure: number;
		usage: number;
		unavailable: number;
		timeout: number;
		cancelled: number;
	};
};

class OrchestrateUsageError extends Error {}

const ACTIVE = ["queued", "running", "waiting_approval", "waiting_input"];

export const ORCHESTRATE_HELP = `Usage:
  hqai orchestrate "<objective>" [options]      start and watch
  hqai orchestrate --plan-file FILE [options]   start from a plan (markdown, or JSON with "stages")
  hqai orchestrate attach ID                    watch one that is running
  hqai orchestrate status ID                    print it once
  hqai orchestrate list

Options: --detach (start, print the id, leave it running) --permission review|sandbox|allowlist|unrestricted
  --model ID (orchestrator) --child-model ID (every step) --budget USD
  --poll-ms N --on-interrupted stop|resume|skip|cancel (headless only)
With a terminal you get a live view; --json/--jsonl (or no terminal) print
snapshots and exit when the orchestration finishes or needs a person.
`;

export async function orchestrateCommand(
	deps: OrchestrateDeps,
): Promise<number> {
	const { args, flags, client } = deps;
	const sub = args[0];
	if (flags.help || sub === "help") {
		process.stdout.write(ORCHESTRATE_HELP);
		return deps.exit.success;
	}
	try {
		if (sub === "list") return await listOrchestrations(deps);
		if (sub === "attach" || sub === "status") {
			const parent = await resolveParent(client, args[1]);
			if (sub === "status") {
				const snapshot = await loadSnapshot(client, parent.id, deps.now);
				if (deps.json || deps.jsonl) deps.emit("result", snapshot);
				else
					process.stdout.write(
						`${renderSnapshot(snapshot, { color: false, columns: columnsOf(deps) }).join("\n")}\n`,
					);
				return snapshot.ok || !snapshot.finished
					? deps.exit.success
					: deps.exit.failure;
			}
			return await watch(deps, parent.id);
		}
		const plan = await readPlan(deps);
		const id = await startOrchestration(deps, plan);
		if (flags.detach) {
			if (deps.json || deps.jsonl)
				deps.emit("result", {
					id,
					title: plan.title,
					stages: plan.stages.length,
				});
			else
				process.stdout.write(
					`Started orchestration ${id}\nWatch it with: hqai orchestrate attach ${id}\n`,
				);
			return deps.exit.success;
		}
		return await watch(deps, id);
	} catch (error) {
		if (error instanceof OrchestrateUsageError) {
			process.stderr.write(`hqai: ${error.message}\n`);
			return deps.exit.usage;
		}
		throw error;
	}
}

function columnsOf(deps: OrchestrateDeps): number {
	return (deps.output ?? process.stdout).columns || 100;
}

async function readPlan(deps: OrchestrateDeps): Promise<ParsedPlan> {
	const file = deps.flags["plan-file"];
	if (typeof file === "string") {
		const text = await readFile(file, "utf8").catch((error) => {
			throw new OrchestrateUsageError(
				`cannot read plan file: ${String(error)}`,
			);
		});
		try {
			return parsePlanFile(text, file);
		} catch (error) {
			throw new OrchestrateUsageError(
				error instanceof Error ? error.message : String(error),
			);
		}
	}
	// The CLI's option parser lets a bare flag swallow the word after it
	// ("--detach fix the build"): give that word back to the objective.
	const swallowed =
		typeof deps.flags.detach === "string" && deps.flags.detach !== "true"
			? [deps.flags.detach]
			: [];
	const objective = [...swallowed, ...deps.args].join(" ").trim();
	if (!objective)
		throw new OrchestrateUsageError(
			'give an objective or --plan-file FILE (see "hqai orchestrate --help")',
		);
	return { objective, title: titleFromObjective(objective), stages: [] };
}

async function startOrchestration(
	deps: OrchestrateDeps,
	plan: ParsedPlan,
): Promise<string> {
	const { client, flags, env } = deps;
	const permission = String(flags.permission ?? "review");
	if (
		!["review", "sandbox", "allowlist", "unrestricted", "acceptEdits"].includes(
			permission,
		)
	)
		throw new OrchestrateUsageError(
			"--permission must be review, sandbox, allowlist or unrestricted",
		);
	const budget = flags.budget === undefined ? undefined : Number(flags.budget);
	if (budget !== undefined && !(budget > 0))
		throw new OrchestrateUsageError(
			"--budget must be a positive number of dollars",
		);
	const model =
		typeof flags.model === "string"
			? flags.model
			: (env.HITCHQUILL_MODEL ?? undefined);
	const childModel =
		typeof flags["child-model"] === "string" ? flags["child-model"] : undefined;
	const parent = await client.createSession({
		title: plan.title,
		model,
		mode: "agent",
		contextMetadata: {
			orchestrationParent: true,
			orchestrationChildModels: childModel
				? { mode: "fixed", model: childModel }
				: { mode: "same" },
			...(plan.stages.length
				? {
						orchestrationPlannedSteps: plan.stages.map((stage) => ({
							title: stage.title,
							...(stage.after?.length ? { after: stage.after } : {}),
						})),
					}
				: {}),
			...(budget ? { orchestrationBudgetUsd: budget } : {}),
			orchestrationPermissionMode: permission,
		},
	});
	const handle = await client.prompt({
		sessionId: parent.id,
		prompt: buildOrchestratorPrompt({
			objective: plan.objective,
			stages: plan.stages,
			budgetUsd: budget,
		}),
		mode: "agent",
		model,
		permissionMode: permission as never,
	} as never);
	drain(handle);
	return parent.id;
}

/** Nobody reads a relayed prompt's events here; the poll sees what happened. */
function drain(handle: { events: AsyncIterable<unknown> }): void {
	void (async () => {
		try {
			for await (const _ of handle.events) void _;
		} catch {
			// The run's outcome shows in the next snapshot.
		}
	})();
}

async function resolveParent(
	client: OrchestrateClient,
	id: string | undefined,
): Promise<Session> {
	if (!id) throw new OrchestrateUsageError("orchestration id required");
	let session = await client.getSession(id);
	if (!session)
		throw new OrchestrateUsageError(`orchestration not found: ${id}`);
	if (
		session.contextMetadata?.orchestrationChild === true &&
		session.parentSessionId
	)
		session = (await client.getSession(session.parentSessionId)) ?? session;
	if (session.contextMetadata?.orchestrationParent !== true)
		throw new OrchestrateUsageError(`${id} is not an orchestration`);
	return session;
}

async function listOrchestrations(deps: OrchestrateDeps): Promise<number> {
	const sessions = await deps.client.listSessions({
		rootOnly: true,
		limit: 500,
	});
	const rows = [];
	for (const parent of sessions.filter(
		(session) => session.contextMetadata?.orchestrationParent === true,
	)) {
		const snapshot = await loadSnapshot(deps.client, parent.id, deps.now).catch(
			() => undefined,
		);
		rows.push({
			id: parent.id,
			title: parent.title,
			updatedAt: parent.updatedAt,
			state: snapshot?.finished
				? snapshot.ok
					? "finished"
					: "finished with problems"
				: (snapshot?.orchestrator.state ?? "unknown"),
			steps: snapshot?.steps.length ?? 0,
			interrupted: snapshot?.interrupted.length ?? 0,
			costUsd: snapshot?.totalCostUsd,
		});
	}
	if (deps.json || deps.jsonl) deps.emit("result", rows);
	else if (rows.length === 0) process.stdout.write("No orchestrations.\n");
	else
		for (const row of rows)
			process.stdout.write(
				`${row.id}  ${row.state.padEnd(22)} ${String(row.steps).padStart(2)} steps${row.interrupted ? `  ${row.interrupted} INTERRUPTED` : ""}  ${row.title}\n`,
			);
	return deps.exit.success;
}

export async function loadSnapshot(
	client: OrchestrateClient,
	parentId: string,
	now: () => number = Date.now,
): Promise<OrchestrationSnapshot> {
	const parent = await client.getSession(parentId);
	if (!parent) throw new Error(`orchestration not found: ${parentId}`);
	const [children, cost] = await Promise.all([
		client.listSessions({
			parentSessionId: parentId,
			limit: 100,
			messageTail: 4,
		}),
		client.orchestrationCost({ sessionId: parentId }).catch(() => undefined),
	]);
	// Only a run a restart interrupted needs to ask whether anything drives it.
	const active = new Set<string>();
	await Promise.all(
		[parent, ...children]
			.filter((session) => session.runs.at(-1)?.status === "interrupted")
			.map(async (session) => {
				const activity = await client
					.sessionActivity(session.id)
					.catch(() => undefined);
				if (activity?.active) active.add(session.id);
			}),
	);
	return buildSnapshot({
		parent,
		children,
		activeIds: active,
		costs: cost
			? {
					total: cost.total.spentUsd,
					parent: cost.parent.spentUsd,
					checkIns: cost.checkIns,
					children: Object.fromEntries(
						cost.children.map((child) => [child.id, child.cost.spentUsd]),
					),
				}
			: undefined,
		now: now(),
	});
}

// --- actions ------------------------------------------------------------

/** Writes to the orchestrator: it runs the ChatTask calls in the step's worktree. */
async function tellOrchestrator(
	client: OrchestrateClient,
	parentId: string,
	text: string,
): Promise<void> {
	const parent = await client.getSession(parentId);
	const handle = await client.prompt({
		sessionId: parentId,
		prompt: text,
		mode: "agent",
		model: parent?.activeModel,
		delivery: "next_step",
	} as never);
	drain(handle);
}

export async function resumeSession(
	client: OrchestrateClient,
	sessionId: string,
): Promise<void> {
	const handle = await client.resumeSession({ sessionId, intent: "resume" });
	drain(handle);
}

export async function stopActiveSteps(
	client: OrchestrateClient,
	snapshot: OrchestrationSnapshot,
): Promise<number> {
	let stopped = 0;
	for (const step of snapshot.steps)
		if (step.runStatus && ACTIVE.includes(step.runStatus)) {
			await client.interruptNow(step.id).catch(() => undefined);
			stopped += 1;
		}
	return stopped;
}

export type ActionResult = { message: string };

/** The operations behind the keys and --on-interrupted. */
export function actions(client: OrchestrateClient, parentId: string) {
	return {
		async message(
			snapshot: OrchestrationSnapshot,
			row: number,
			text: string,
		): Promise<ActionResult> {
			const step = row > 0 ? snapshot.steps[row - 1] : undefined;
			await tellOrchestrator(
				client,
				parentId,
				step ? messageStepPrompt(step, text) : messageOrchestratorPrompt(text),
			);
			return {
				message: step
					? `Sent to the orchestrator for "${step.title}".`
					: "Sent to the orchestrator.",
			};
		},
		async cancelStep(
			snapshot: OrchestrationSnapshot,
			row: number,
		): Promise<ActionResult> {
			const step = snapshot.steps[row - 1];
			if (!step) return { message: "Select a step to cancel." };
			if (step.state === "waiting") {
				await tellOrchestrator(client, parentId, cancelHeldStepPrompt(step));
				return { message: `Asked the orchestrator to cancel "${step.title}".` };
			}
			if (step.runStatus && ACTIVE.includes(step.runStatus)) {
				await client.interruptNow(step.id);
				return { message: `Stopped "${step.title}".` };
			}
			if (step.state === "interrupted")
				return {
					message: `"${step.title}" was interrupted: resume it (r), skip it (s) or cancel the run (x).`,
				};
			return {
				message: `"${step.title}" is ${step.state}; nothing to cancel.`,
			};
		},
		async resume(
			snapshot: OrchestrationSnapshot,
			id: string,
		): Promise<ActionResult> {
			await resumeSession(client, id);
			const title =
				id === parentId
					? "the orchestrator"
					: (snapshot.steps.find((s) => s.id === id)?.title ?? id);
			return { message: `Resumed ${title}.` };
		},
		async skip(
			snapshot: OrchestrationSnapshot,
			id: string,
		): Promise<ActionResult> {
			const step = snapshot.steps.find((item) => item.id === id);
			if (!step)
				return {
					message:
						"Only a step can be skipped; resume the orchestrator or cancel the run.",
				};
			const held = (snapshot.heldBehind[id] ?? [])
				.map((heldId) => snapshot.steps.find((item) => item.id === heldId))
				.filter((item): item is NonNullable<typeof item> => Boolean(item));
			await tellOrchestrator(client, parentId, skipStepPrompt(step, held));
			return {
				message: `Told the orchestrator to skip "${step.title}" and release ${held.length} held step(s).`,
			};
		},
		async cancelRun(snapshot: OrchestrationSnapshot): Promise<ActionResult> {
			const stopped = await stopActiveSteps(client, snapshot);
			await tellOrchestrator(client, parentId, cancelRunPrompt());
			return {
				message: `Cancelling the run: stopped ${stopped} step(s) and told the orchestrator.`,
			};
		},
	};
}

// --- watching -----------------------------------------------------------

async function watch(deps: OrchestrateDeps, parentId: string): Promise<number> {
	const interactive =
		!deps.json &&
		!deps.jsonl &&
		Boolean((deps.input ?? process.stdin).isTTY) &&
		Boolean((deps.output ?? process.stdout).isTTY);
	return interactive
		? await liveView(deps, parentId)
		: await headless(deps, parentId);
}

const pollMs = (deps: OrchestrateDeps): number =>
	Math.max(200, Number(deps.flags["poll-ms"] ?? 2_000) || 2_000);

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) return resolve();
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		}
		signal.addEventListener("abort", done, { once: true });
	});
}

/** Machine output: a snapshot when something changed, one result at the end. */
async function headless(
	deps: OrchestrateDeps,
	parentId: string,
): Promise<number> {
	const structured = deps.json || deps.jsonl;
	const policy = String(deps.flags["on-interrupted"] ?? "stop");
	if (!["stop", "resume", "skip", "cancel"].includes(policy))
		throw new OrchestrateUsageError(
			"--on-interrupted must be stop, resume, skip or cancel",
		);
	const act = actions(deps.client, parentId);
	const deadline =
		typeof deps.flags.timeout === "string"
			? Date.now() + Number(deps.flags.timeout)
			: undefined;
	let last = "";
	let handled = new Set<string>();
	for (;;) {
		const snapshot = await loadSnapshot(deps.client, parentId, deps.now);
		const print = snapshotFingerprint(snapshot);
		if (print !== last) {
			last = print;
			if (structured) deps.emit("event", snapshot);
			else
				process.stdout.write(
					`${renderSnapshot(snapshot, { color: false, columns: columnsOf(deps) }).join("\n")}\n\n`,
				);
		}
		if (snapshot.finished) {
			if (structured) deps.emit("result", snapshot);
			return snapshot.ok ? deps.exit.success : deps.exit.failure;
		}
		const fresh = snapshot.interrupted.filter((item) => !handled.has(item.id));
		if (fresh.length > 0) {
			if (policy === "stop") {
				// Never wait silently on a step nothing will move.
				const message = `${fresh.map((item) => item.title).join(", ")} interrupted by a daemon restart. Re-run with: hqai orchestrate attach ${parentId} (or --on-interrupted resume|skip|cancel)`;
				if (structured)
					deps.emit("result", { ...snapshot, needsAttention: message });
				else process.stderr.write(`hqai: ${message}\n`);
				return deps.exit.unavailable;
			}
			handled = new Set([...handled, ...fresh.map((item) => item.id)]);
			for (const item of fresh) {
				if (policy === "resume") await act.resume(snapshot, item.id);
				else if (policy === "skip" && item.kind === "step")
					await act.skip(snapshot, item.id);
				else if (policy === "skip") await act.resume(snapshot, item.id);
				else {
					await act.cancelRun(snapshot);
					break;
				}
			}
		}
		if (deps.signal.aborted) return deps.exit.cancelled;
		if (deadline && Date.now() > deadline) return deps.exit.timeout;
		await sleep(pollMs(deps), deps.signal);
	}
}

async function liveView(
	deps: OrchestrateDeps,
	parentId: string,
): Promise<number> {
	const input = deps.input ?? process.stdin;
	const output = deps.output ?? process.stdout;
	const color = deps.flags.color !== false && !process.env.NO_COLOR;
	const act = actions(deps.client, parentId);
	let snapshot = await loadSnapshot(deps.client, parentId, deps.now);
	let selected = Math.max(
		0,
		snapshot.interrupted[0] ? indexOf(snapshot, snapshot.interrupted[0].id) : 0,
	);
	let notice = "";
	let mode: "list" | "detail" | "prompt" = "list";
	let busy = false;
	let detach = false;

	const draw = () => {
		if (mode === "prompt") return;
		const columns = output.columns || 100;
		const lines =
			mode === "detail"
				? renderStepDetail(
						selected > 0 ? snapshot.steps[selected - 1] : undefined,
						snapshot,
						{ color, columns },
					)
				: renderSnapshot(snapshot, { color, columns, selected, keys: true });
		if (notice && mode === "list") lines.push("", notice);
		if (snapshot.finished && mode === "list")
			lines.push(
				"",
				snapshot.ok
					? "All steps finished. Press d to leave."
					: "Finished, but not every step did its job. Press d to leave.",
			);
		output.write(`\x1b[H\x1b[2J${lines.join("\n")}\n`);
	};

	const ask = async (question: string): Promise<string> => {
		mode = "prompt";
		input.removeListener("keypress", onKey);
		input.setRawMode(false);
		output.write(`\n${question} `);
		const rl = createInterface({ input, output, terminal: true });
		const answer = await rl.question("").catch(() => "");
		rl.close();
		input.setRawMode(true);
		input.on("keypress", onKey);
		mode = "list";
		return answer.trim();
	};
	const confirm = async (question: string) =>
		/^y(es)?$/i.test(await ask(`${question} [y/N]`));

	/** The interrupted item a key acts on: the selected one, else the first. */
	const interruptedTarget = () =>
		snapshot.interrupted.find((item) => item.id === idAt(snapshot, selected)) ??
		snapshot.interrupted[0];

	const run = async (fn: () => Promise<ActionResult>) => {
		busy = true;
		try {
			notice = (await fn()).message;
		} catch (error) {
			notice = `Failed: ${error instanceof Error ? error.message : String(error)}`;
		}
		busy = false;
		await refresh();
	};

	const refresh = async () => {
		try {
			snapshot = await loadSnapshot(deps.client, parentId, deps.now);
			selected = Math.min(selected, snapshot.steps.length);
		} catch (error) {
			notice = `Lost the daemon: ${error instanceof Error ? error.message : String(error)}`;
		}
		draw();
	};

	const onKey = (
		text: string | undefined,
		key: { name?: string; ctrl?: boolean } | undefined,
	) => {
		if (busy) return;
		const name = key?.name ?? text ?? "";
		if (mode === "detail") {
			mode = "list";
			draw();
			return;
		}
		if ((key?.ctrl && name === "c") || name === "d" || name === "q") {
			detach = true;
			return;
		}
		void (async () => {
			if (name === "up" || name === "k") selected = Math.max(0, selected - 1);
			else if (name === "down" || name === "j")
				selected = Math.min(snapshot.steps.length, selected + 1);
			else if (name === "return" || name === "o") mode = "detail";
			else if (name === "m") {
				const row = selected;
				const text = await ask(
					row > 0
						? `Message for "${snapshot.steps[row - 1]?.title}":`
						: "Message for the orchestrator:",
				);
				if (text) await run(() => act.message(snapshot, row, text));
				else draw();
				return;
			} else if (name === "c") {
				const step = snapshot.steps[selected - 1];
				if (step && (await confirm(`Cancel "${step.title}"?`)))
					await run(() => act.cancelStep(snapshot, selected));
				else draw();
				return;
			} else if (name === "r") {
				const target = interruptedTarget();
				if (target) await run(() => act.resume(snapshot, target.id));
				else notice = "Nothing is interrupted.";
			} else if (name === "s") {
				const target = interruptedTarget();
				if (target) await run(() => act.skip(snapshot, target.id));
				else notice = "Nothing is interrupted.";
			} else if (name === "x") {
				if (await confirm("Cancel the whole run? Running steps are stopped."))
					await run(() => act.cancelRun(snapshot));
				else draw();
				return;
			}
			draw();
		})();
	};

	emitKeypressEvents(input);
	input.setRawMode(true);
	input.resume();
	input.on("keypress", onKey);
	output.write("\x1b[?25l");
	try {
		draw();
		while (!detach && !deps.signal.aborted) {
			await sleep(pollMs(deps), deps.signal).then(() => undefined);
			if (detach || (mode as string) === "prompt") continue;
			await refresh();
		}
	} finally {
		input.removeListener("keypress", onKey);
		input.setRawMode(false);
		input.pause();
		output.write("\x1b[?25h\n");
	}
	process.stdout.write(
		`Detached. The orchestration keeps running; come back with: hqai orchestrate attach ${parentId}\n`,
	);
	return snapshot.finished && !snapshot.ok
		? deps.exit.failure
		: deps.exit.success;
}

function indexOf(snapshot: OrchestrationSnapshot, id: string): number {
	if (id === snapshot.id) return 0;
	const index = snapshot.steps.findIndex((step) => step.id === id);
	return index < 0 ? 0 : index + 1;
}

function idAt(
	snapshot: OrchestrationSnapshot,
	row: number,
): string | undefined {
	return row === 0 ? snapshot.id : snapshot.steps[row - 1]?.id;
}
