import type {
	SubagentModelPolicy,
	SubagentModelPreference,
	WeightedModelFamily,
} from "@hitchquill/protocol";
import { defaultSubagentModelPolicy } from "@hitchquill/protocol";
import * as vscode from "vscode";
import {
	showModalInformation,
	showQuickPick,
	showWeightsDialog,
} from "./dialogs";
import { modelLabel } from "./modelNames";
import type { DaemonClient } from "./rpc";

function subagentsConfig() {
	return vscode.workspace.getConfiguration("hitchquill.subagents");
}

function currentPolicy(): SubagentModelPolicy {
	return (
		subagentsConfig().inspect<SubagentModelPolicy>("modelPolicy")
			?.globalValue ?? structuredClone(defaultSubagentModelPolicy)
	);
}

async function writePolicy(policy: SubagentModelPolicy): Promise<void> {
	await subagentsConfig().update(
		"modelPolicy",
		policy,
		vscode.ConfigurationTarget.Global,
	);
}

/** "HitchQuill: Select Sub-agent Model" -- the common case (one model for every
 * sub-agent), a thin QuickPick over the same discovered-model list the chat
 * model picker (hitchquill.selectModel) uses. Writes hitchquill.subagents.model, the
 * simple global override for every sub-agent. The advanced policy applies
 * only when this setting is empty. */
export async function selectSubagentModel(daemon: DaemonClient): Promise<void> {
	const config = subagentsConfig();
	const target = vscode.ConfigurationTarget.Global;
	let models: Awaited<ReturnType<typeof daemon.listModels>>;
	try {
		models = await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: "Discovering HitchQuill models",
			},
			() => daemon.listModels(),
		);
	} catch (error) {
		void vscode.window.showErrorMessage(
			`Failed to discover HitchQuill models: ${(error as Error).message}`,
		);
		return;
	}
	const inheritLabel = "Inherit parent session's model";
	const current = config.inspect<string>("model")?.globalValue?.trim() ?? "";
	const selected = await showQuickPick(
		[
			{
				label: inheritLabel,
				description: current ? undefined : "Current",
				detail:
					"Clears the hitchquill.subagents.model override; falls back to hitchquill.subagents.modelPolicy's default preference.",
			},
			...models.map((model) => ({
				label: modelLabel(model),
				description: [model.id, model.id === current ? "Current" : undefined]
					.filter(Boolean)
					.join(" · "),
				detail: [
					model.ownedBy,
					model.supportsStreaming === false ? "no streaming" : undefined,
					model.supportsTools === false ? "no tools" : undefined,
				]
					.filter(Boolean)
					.join(" · "),
				model,
			})),
		],
		{
			title:
				"Select the model sub-agents (background tasks, the Task tool) use",
			matchOnDescription: true,
			matchOnDetail: true,
		},
	);
	if (!selected) return;
	if (selected.label === inheritLabel) {
		await config.update("model", "", target);
		void vscode.window.showInformationMessage(
			"Sub-agents will inherit the parent session's model.",
		);
		return;
	}
	const model = (selected as { model: { id: string } }).model;
	await config.update("model", model.id, target);
	void vscode.window.showInformationMessage(
		`Sub-agent model set to ${model.id}.`,
	);
}

/** "HitchQuill: Configure Sub-agent Model Weights" -- builds the
 * `{type:"auto", preferences:[{family, weight}, ...]}` shape of
 * SubagentModelPreference in a form (that shape is otherwise only reachable
 * by hand-editing hitchquill.subagents.modelPolicy's JSON), scoped to the
 * policy's top-level `default`. Per-role/per-task-category weighting still
 * needs a direct settings.json edit -- this covers the common "route every
 * sub-agent across a weighted set of model families" case. */
export async function configureSubagentModelWeights(): Promise<void> {
	const policy = currentPolicy();
	let rows: WeightedModelFamily[];
	if (policy.default.type === "auto") {
		rows = policy.default.preferences.map((preference) => ({ ...preference }));
	} else {
		const proceed = await showModalInformation(
			`The current default sub-agent model preference is "${policy.default.type}". Switch it to weighted auto-routing across model families?`,
			{ modal: true },
			"Switch to Weighted Routing",
		);
		if (proceed !== "Switch to Weighted Routing") return;
		rows = [{ family: "sonnet", weight: 1 }];
	}

	const preferences = await showWeightsDialog(rows);
	if (!preferences) return;
	const updated: SubagentModelPolicy = {
		...policy,
		default: {
			type: "auto",
			preferences,
		} satisfies SubagentModelPreference,
	};
	try {
		await writePolicy(updated);
		void vscode.window.showInformationMessage(
			`Sub-agent default routing updated: ${preferences
				.map((preference) => `${preference.family} (${preference.weight})`)
				.join(", ")}.`,
		);
	} catch (error) {
		void vscode.window.showErrorMessage(
			`Couldn't save sub-agent model weights: ${(error as Error).message}`,
		);
	}
}
