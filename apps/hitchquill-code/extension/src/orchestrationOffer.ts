/**
 * Turning a proposed plan into an orchestration. A plan can offer to run as
 * stages (build, then test, then review): each stage is a chat of its own, and
 * a stage may wait for earlier ones. This module keeps the untrusted parts
 * (the model's offer, a command argument) in one checked place.
 */

export type OrchestrationStage = {
	title: string;
	goal?: string;
	/** The model the plan asked for this stage; used only when it is listed. */
	model?: string;
	after?: string[];
};

/** What the "New orchestration" form opens with. */
export type OrchestrationPrefill = {
	objective?: string;
	stages?: OrchestrationStage[];
	/** The chat that offered the plan: told when the orchestration finishes. */
	originSessionId?: string;
};

const MAX_STAGES = 8;
const MAX_OBJECTIVE = 20_000;

function text(value: unknown, max: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed ? trimmed.slice(0, max) : undefined;
}

/** The stages of an offer, or none when it names fewer than two. */
export function offeredStages(value: unknown): OrchestrationStage[] {
	const raw = (value as { stages?: unknown } | undefined)?.stages;
	if (!Array.isArray(raw)) return [];
	const stages: OrchestrationStage[] = [];
	for (const item of raw.slice(0, MAX_STAGES)) {
		const title = text((item as { title?: unknown })?.title, 120);
		if (!title) continue;
		const goal = text((item as { goal?: unknown }).goal, 600);
		const model = text((item as { model?: unknown }).model, 200);
		const after = Array.isArray((item as { after?: unknown }).after)
			? ((item as { after: unknown[] }).after
					.map((name) => text(name, 120))
					.filter(Boolean) as string[])
			: [];
		stages.push({
			title,
			...(goal ? { goal } : {}),
			...(model ? { model } : {}),
			...(after.length ? { after } : {}),
		});
	}
	return stages.length >= 2 ? stages : [];
}

/** The form's starting point for an approved-in-spirit plan. */
export function prefillFromPlan(
	plan: string | undefined,
	offer: unknown,
	originSessionId?: string,
): OrchestrationPrefill {
	const body = text(plan, MAX_OBJECTIVE);
	const stages = offeredStages(offer);
	const origin = text(originSessionId, 200);
	return {
		...(origin ? { originSessionId: origin } : {}),
		...(body ? { objective: `Carry out this plan:\n\n${body}` } : {}),
		...(stages.length ? { stages } : {}),
	};
}

/** A command argument is untrusted: keep only what the form understands. */
export function asPrefill(value: unknown): OrchestrationPrefill | undefined {
	if (!value || typeof value !== "object") return undefined;
	const objective = text(
		(value as { objective?: unknown }).objective,
		MAX_OBJECTIVE,
	);
	const stages = offeredStages(value);
	if (!objective && !stages.length) return undefined;
	const origin = text(
		(value as { originSessionId?: unknown }).originSessionId,
		200,
	);
	return {
		...(origin ? { originSessionId: origin } : {}),
		...(objective ? { objective } : {}),
		...(stages.length ? { stages } : {}),
	};
}

/** What the orchestrator is told about stages the plan already named. */
export function stagesGuidance(
	stages: OrchestrationStage[] | undefined,
	/** The models the orchestrator may pick from; a stage's model is passed on
	 * only when it is one of them. Left out when the person fixed the models. */
	listedModels?: string[],
): string {
	if (!stages?.length) return "";
	const known = new Set((listedModels ?? []).map((id) => id));
	const list = stages
		.map((stage, index) => {
			const waits = stage.after?.length
				? ` (after ${stage.after.join(", ")})`
				: "";
			const model =
				stage.model && known.has(stage.model) ? ` [model: ${stage.model}]` : "";
			return `${index + 1}. ${stage.title}${waits}${model}${stage.goal ? `: ${stage.goal}` : ""}`;
		})
		.join("; ");
	return ` The plan already splits into stages: ${list}. Follow that split unless you find a better one. Create every stage now: a stage that waits for others is created with the after option listing their chat ids (create the earlier stages first, to have their ids), and it starts by itself once they have finished. Put what it needs to know in its prompt as well. Pass stages (the stage numbers above, such as ["2"]) when you create each child, whatever you title it: a child that covers several stages lists them all, and the page uses it to show which stages have a chat.`;
}

/**
 * Orchestrations started before they were named from their plan all read
 * "Carry out this plan: # …" (the first 70 characters of the objective). The
 * ones still named that way, with the readable name from their own objective.
 */
export function legacyOrchestrationTitles(
	folders: Array<{
		id: string;
		name: string;
		kind?: string;
		objective?: string;
		parentSessionId?: string;
	}>,
): Array<{ id: string; from: string; to: string; parentSessionId?: string }> {
	const found: Array<{
		id: string;
		from: string;
		to: string;
		parentSessionId?: string;
	}> = [];
	for (const folder of folders) {
		if (folder.kind !== "orchestration" || !folder.objective) continue;
		if (!/^carry out this plan:/i.test(folder.name)) continue;
		const to = orchestrationFallbackTitle(folder.objective);
		if (to && to !== folder.name)
			found.push({
				id: folder.id,
				from: folder.name,
				to,
				...(folder.parentSessionId
					? { parentSessionId: folder.parentSessionId }
					: {}),
			});
	}
	return found;
}

/**
 * The stages the plan gave a model, by lowercase title, keeping only models the
 * orchestrator may actually pick from. The daemon runs those stages on them.
 */
export function pinnedStageModels(
	stages: OrchestrationStage[] | undefined,
	listedModels: string[],
): Record<string, string> {
	const known = new Set(listedModels);
	const pinned: Record<string, string> = {};
	for (const stage of stages ?? [])
		if (stage.model && known.has(stage.model))
			pinned[stage.title.trim().toLowerCase()] = stage.model;
	return pinned;
}

/** A spend limit typed in the form: dollars, above zero, or empty for none. */
export function parseSpendLimit(value: string | undefined): number | undefined {
	const text = (value ?? "").trim().replace(/^\$/, "");
	if (!text) return undefined;
	const amount = Number(text);
	return Number.isFinite(amount) && amount > 0 && amount <= 10_000
		? Math.round(amount * 100) / 100
		: undefined;
}

/** What is wrong with a typed spend limit, or nothing. */
export function spendLimitProblem(
	value: string | undefined,
): string | undefined {
	if ((value ?? "").trim() === "") return undefined;
	return parseSpendLimit(value)
		? undefined
		: "Enter an amount in dollars between 1 and 10,000, or leave it empty for no limit.";
}

/**
 * Children start in fresh worktrees: no installed dependencies, and not
 * necessarily the shell's tool versions. A review of seven children found each
 * one spending its first calls on nvm and corepack. The parent works it out
 * once and tells every child.
 */
export const TOOLCHAIN_GUIDANCE =
	" Each child works in a fresh worktree, which has no installed dependencies and may not use the shell's tool versions. Before creating the children, check once, yourself, how this repository builds and tests there (the Node and package manager versions that work, whether dependencies must be installed or linked, and the exact commands that run a build and a test), and put those commands in every child's prompt so none of them spends its calls rediscovering it. Several steps run at once on one computer, and a test runner starts a worker per core (each can hold gigabytes): tell every child to run tests with limited parallelism (for example `pytest -n 2`, `jest --maxWorkers=2`, `go test -p 2`), to run a narrow set of tests while it works, and never to run the repository's whole suite in more than one step at a time.";

/** The parent's instruction for splitting work. Stages that depend on earlier
 * ones (build, test, then review the result) are as welcome as independent
 * ones. */
export const SPLIT_GUIDANCE =
	"Break the goal into a small number of bounded child chats, in stages when later work depends on earlier work (for example build, then test, then review the result for bugs, issues and suggestions). Create the whole plan up front: independent children now, and a child that must follow others with the after option (their chat ids), so it waits and starts by itself when they have all finished, receiving their reports and worktree paths. Put what it needs to know in its prompt as well. Keep each step bounded: one step should be work you expect to finish in about a hundred tool calls, so split a big one by what it touches (one surface, one endpoint, one renderer) rather than giving it all. If the plan lists open questions or assumptions the person has to settle (how something is started, where a signal comes from, which branch), ask them all together, in one question with several parts, before you create any step that depends on the answer. Every step ends its report with a `Result:` line (done, partial or blocked). A step that reports blocked or partial has not done its job: read what it says it needs, then message it, create the missing earlier step, or tell the person; do not count it as finished, and what follows it will not start by itself.";

/**
 * A readable name for an orchestration from its objective, before a model has
 * written a better one. A plan handed over from a chat begins "Carry out this
 * plan:" and then the plan's markdown, so every orchestration read the same;
 * this takes the plan's own heading (or its first line) instead.
 */
export function orchestrationFallbackTitle(objective: string): string {
	const body = objective
		.trim()
		.replace(/^carry out this plan:\s*/i, "")
		.trim();
	const lines = body
		.split("\n")
		.map((line) =>
			line
				.replace(/^#+\s*/, "")
				.replace(/[`*_]/g, "")
				.trim(),
		)
		.filter(Boolean);
	const first = (lines[0] ?? "").replace(/\s+/g, " ").replace(/[,:;.!?]+$/, "");
	if (!first) return "Orchestration";
	return first.length > 70 ? `${first.slice(0, 69)}…` : first;
}

/** What a started orchestration is called and where it lives, for the chat
 * that handed it a plan to show a card for it. */
export type OrchestrationStarted = {
	folderId: string;
	title: string;
	/** Stages the plan named; 0 when the orchestrator decides. */
	steps: number;
};
