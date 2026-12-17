import { AUTO_CATEGORY_LIMIT, AutoCategory } from "@hitchquill/protocol";
import * as vscode from "vscode";

/** The user's own kinds of work. */
export function configuredAutoCategories(): AutoCategory[] {
	const parsed = AutoCategory.array()
		.max(AUTO_CATEGORY_LIMIT)
		.safeParse(
			vscode.workspace
				.getConfiguration("hitchquill.autoModel")
				.get<unknown>("categories", []),
		);
	return parsed.success ? parsed.data : [];
}

/** The user's wording of what each default category means. */
export function configuredAutoDescriptions(): Record<string, string> {
	const value = vscode.workspace
		.getConfiguration("hitchquill.autoModel")
		.get<unknown>("descriptions", {});
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return {};
	return Object.fromEntries(
		Object.entries(value).filter(
			(entry): entry is [string, string] => typeof entry[1] === "string",
		),
	);
}
