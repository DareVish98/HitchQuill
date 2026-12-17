import * as vscode from "vscode";
import { showModalInformation, showModalWarning } from "./dialogs";
import type { FilesUi } from "./taskFiles";

/** The editor's way of asking: one question about whether files are needed, a
 * file picker that takes files and folders, a dialog that lists exactly what
 * would be sent, and a plain refusal. */
export function editorFilesUi(): FilesUi {
	return {
		async ask({ hasRepository }) {
			const none = hasRepository
				? "Just the repository"
				: "No files, just run it";
			const choose = hasRepository ? "Also send files…" : "Choose files…";
			const answer = await showModalInformation(
				"Does this task need any files?",
				{
					modal: true,
					detail: hasRepository
						? "The task starts from this repository. You can also send reference documents or instruction files; they go beside the clone and are never committed."
						: "A task starts empty unless you add files. Nothing is sent until you have seen the list.",
				},
				none,
				choose,
			);
			return answer === none ? "none" : answer === choose ? "choose" : "cancel";
		},
		async pick(startAt) {
			const chosen = await vscode.window.showOpenDialog({
				canSelectMany: true,
				canSelectFiles: true,
				canSelectFolders: true,
				...(startAt ? { defaultUri: vscode.Uri.file(startAt) } : {}),
				openLabel: "Choose for the task",
				title: "Choose the files and folders the cloud task needs",
			});
			return chosen?.map((uri) => uri.fsPath);
		},
		async confirm(review) {
			const items = [
				review.send,
				...(review.add ? [review.add.label] : []),
				...(review.skill ? [review.skill.label] : []),
				review.choose,
			];
			const answer = await showModalInformation(
				review.message,
				{ modal: true, detail: review.detail },
				...items,
			);
			if (answer === review.send) return "send";
			if (answer === review.choose) return "choose";
			if (review.add && answer === review.add.label)
				return { add: review.add.path };
			if (review.skill && answer === review.skill.label)
				return { skill: review.skill.name };
			return "cancel";
		},
		async refuse(message) {
			const answer = await showModalWarning(
				message,
				{ modal: true },
				"Choose again",
			);
			return answer === "Choose again";
		},
	};
}
