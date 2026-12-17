import type { OrchestrationStage } from "./orchestrationOffer";

/** An orchestration's plan, kept to start another one like it. */
export interface OrchestrationTemplate {
	name: string;
	objective: string;
	stages: OrchestrationStage[];
	savedAt: string;
}

export const TEMPLATES_KEY = "hitchquill.orchestrationTemplates";
const MAX_TEMPLATES = 20;

/**
 * The plan to keep: the stages it was started with, or, for an orchestration
 * started without named stages, the steps the orchestrator made (each with the
 * steps it waited for).
 */
export function templateFrom(input: {
	name: string;
	objective: string;
	plannedSteps?: ReadonlyArray<{ title: string; after?: string[] }>;
	children: ReadonlyArray<{
		title: string;
		after?: ReadonlyArray<{ title: string }>;
	}>;
	now?: Date;
}): OrchestrationTemplate {
	const stages: OrchestrationStage[] = input.plannedSteps?.length
		? input.plannedSteps.map((step) => ({
				title: step.title,
				...(step.after?.length ? { after: [...step.after] } : {}),
			}))
		: input.children.map((child) => ({
				title: child.title,
				...(child.after?.length
					? { after: child.after.map((step) => step.title) }
					: {}),
			}));
	return {
		name: input.name.trim() || "Orchestration",
		objective: input.objective,
		stages: stages.slice(0, 8),
		savedAt: (input.now ?? new Date()).toISOString(),
	};
}

/** The list with this template first; one of the same name is replaced. */
export function withTemplate(
	list: readonly OrchestrationTemplate[] | undefined,
	template: OrchestrationTemplate,
): OrchestrationTemplate[] {
	return [
		template,
		...(list ?? []).filter((item) => item.name !== template.name),
	].slice(0, MAX_TEMPLATES);
}
