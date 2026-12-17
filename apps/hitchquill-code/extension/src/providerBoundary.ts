import * as vscode from "vscode";
import { showModalInformation } from "./dialogs";

export type ProviderBoundary = {
	label: string;
	destination: string;
	observes: string;
	localStorage: string;
	operationalTelemetry: string;
	warning?: string;
};

type ProviderBoundaryInput = {
	kind: "local" | "openai-compatible" | "databricks";
	baseUrl?: string;
	databricksHost?: string;
	allowExternal?: boolean;
};

/**
 * This is intentionally a pure projection of configuration. Keeping the
 * disclosure independent of extension activation makes it testable and keeps
 * provider-boundary wording consistent anywhere it is surfaced.
 */
export function describeProviderBoundary(
	input: ProviderBoundaryInput,
): ProviderBoundary {
	if (input.kind === "databricks") {
		const destination =
			safeHost(input.databricksHost) ?? "configured workspace";
		return {
			label: "Databricks workspace",
			destination,
			observes:
				"The configured Databricks workspace can receive prompts, selected source/context, model parameters, tool schemas, and tool results sent for inference.",
			localStorage:
				"HitchQuill keeps conversation history encrypted on this device unless a separately configured enterprise service stores operational records.",
			operationalTelemetry:
				"Optional HitchQuill operational telemetry excludes prompts, source, secrets, file paths, transcripts, and artifact contents.",
		};
	}

	const host = safeHost(input.baseUrl);
	const loopback =
		host !== undefined && ["localhost", "127.0.0.1", "::1"].includes(host);
	if (input.kind === "local" && loopback && !input.allowExternal) {
		return {
			label: "Local model server",
			destination: host,
			observes:
				"Only the configured process on this device receives prompts, selected source/context, tool schemas, and tool results sent for inference.",
			localStorage:
				"Conversation history and run state remain encrypted on this device.",
			operationalTelemetry:
				"Optional HitchQuill operational telemetry excludes prompts, source, secrets, file paths, transcripts, and artifact contents.",
		};
	}

	return {
		label:
			input.kind === "local"
				? "External local-compatible endpoint"
				: "OpenAI-compatible provider",
		destination: host ?? "configured endpoint",
		observes:
			"The endpoint operator and its network can receive prompts, selected source/context, model parameters, tool schemas, and tool results sent for inference. Its own retention and training terms apply.",
		localStorage:
			"HitchQuill keeps conversation history encrypted on this device; this does not control copies retained by the provider.",
		operationalTelemetry:
			"Optional HitchQuill operational telemetry excludes prompts, source, secrets, file paths, transcripts, and artifact contents.",
		warning:
			"Confirm the endpoint, residency, retention, and training policy before sending sensitive code.",
	};
}

export function configuredProviderBoundary(): ProviderBoundary {
	const configuration = vscode.workspace.getConfiguration(
		"hitchquill.provider",
	);
	return describeProviderBoundary({
		kind: configuration.get<ProviderBoundaryInput["kind"]>("kind", "local"),
		baseUrl: configuration.get<string>("baseUrl", ""),
		databricksHost: configuration.get<string>("databricksHost", ""),
		allowExternal: configuration.get<boolean>("allowExternal", false),
	});
}

export async function showProviderBoundary(): Promise<void> {
	const boundary = configuredProviderBoundary();
	const detail = [
		`${boundary.label} (${boundary.destination})`,
		boundary.observes,
		boundary.localStorage,
		boundary.operationalTelemetry,
		boundary.warning,
	]
		.filter(Boolean)
		.join("\n\n");
	const choice = await showModalInformation(
		"HitchQuill provider data boundary",
		{ modal: true, detail },
		"Provider Settings",
		"Privacy Documentation",
	);
	if (choice === "Provider Settings") {
		await vscode.commands.executeCommand(
			"workbench.action.openSettings",
			"@ext:hitchquill-dev.hitchquill hitchquill.provider",
		);
	} else if (choice === "Privacy Documentation") {
		await vscode.commands.executeCommand(
			"markdown.showPreview",
			vscode.Uri.joinPath(
				vscode.extensions.getExtension("hitchquill-dev.hitchquill")
					?.extensionUri ?? vscode.Uri.file("."),
				"README.md",
			),
		);
	}
}

function safeHost(value?: string): string | undefined {
	if (!value) return undefined;
	try {
		return new URL(value).hostname.replace(/^\[|\]$/g, "").toLowerCase();
	} catch {
		return undefined;
	}
}
