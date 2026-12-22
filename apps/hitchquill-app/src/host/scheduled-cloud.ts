/**
 * Cloud scheduled tasks in the app: HitchQuill Code's client
 * (scheduledCloudCore.ts) with the app's sign-in, server, settings, browser
 * and macOS file dialogs. Tasks a team server holds show in Scheduled as they
 * do in HitchQuill Code.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { HitchQuillAgent } from "@hitchquill/sdk";
import { createCloudScheduleCore } from "@shell/scheduledCloudCore";
import {
	type ConfirmAnswer,
	type FilesReview,
	type FilesUi,
	summarizeChoice,
} from "@shell/taskFiles";
import { accountService } from "./account.js";
import { serverToken } from "./library-server.js";
import { refuseOnComputer } from "./remote.js";
import type { ScheduledCloud } from "./scheduled.js";
import { createCloudRun } from "./scheduled-cloud-run.js";
import type { HostContext } from "./types.js";

type Electron = {
	dialog: {
		showMessageBox(options: {
			type?: "none" | "info" | "warning" | "question";
			message: string;
			detail?: string;
			buttons: string[];
			defaultId?: number;
			cancelId?: number;
		}): Promise<{ response: number }>;
		showOpenDialog(options: {
			title?: string;
			defaultPath?: string;
			properties: string[];
		}): Promise<{ canceled: boolean; filePaths: string[] }>;
	};
};

async function electron(): Promise<Electron | undefined> {
	try {
		const module = (await import("electron")) as unknown as Electron & {
			default?: Electron;
		};
		return module.dialog ? module : module.default;
	} catch {
		return undefined;
	}
}

/** The files questions as macOS dialogs: nothing is sent without a yes. */
export function dialogFilesUi(): FilesUi {
	return {
		async ask({ hasRepository }) {
			// Never a dialog on the computer for a browser's request.
			refuseOnComputer("Choosing files for a cloud task");
			const ui = await electron();
			if (!ui) return "cancel";
			const { response } = await ui.dialog.showMessageBox({
				type: "question",
				message: hasRepository
					? "Does this task need files from this computer too?"
					: "This task has no repository. Does it need files from this computer?",
				buttons: ["No files", "Choose files…", "Cancel"],
				defaultId: 0,
				cancelId: 2,
			});
			return response === 0 ? "none" : response === 1 ? "choose" : "cancel";
		},
		async pick(startAt) {
			// Never a dialog on the computer for a browser's request.
			refuseOnComputer("Choosing files for a cloud task");
			const ui = await electron();
			if (!ui) return undefined;
			const result = await ui.dialog.showOpenDialog({
				title: "Files the task needs",
				...(startAt ? { defaultPath: startAt } : {}),
				properties: ["openFile", "openDirectory", "multiSelections"],
			});
			return result.canceled ? undefined : result.filePaths;
		},
		async confirm(review: FilesReview): Promise<ConfirmAnswer> {
			// Never a dialog on the computer for a browser's request.
			refuseOnComputer("Choosing files for a cloud task");
			const ui = await electron();
			if (!ui) return "cancel";
			const extras = [
				...(review.add
					? [{ add: review.add.path, label: review.add.label }]
					: []),
				...(review.skill
					? [{ skill: review.skill.name, label: review.skill.label }]
					: []),
			];
			const buttons = [
				review.send,
				review.choose,
				...extras.map((extra) => extra.label),
				"Cancel",
			];
			const { response } = await ui.dialog.showMessageBox({
				type: "question",
				message: review.message,
				detail: review.detail,
				buttons,
				defaultId: 0,
				cancelId: buttons.length - 1,
			});
			if (response === 0) return "send";
			if (response === 1) return "choose";
			const extra = extras[response - 2];
			if (extra && "add" in extra && extra.add) return { add: extra.add };
			if (extra && "skill" in extra && extra.skill)
				return { skill: extra.skill };
			return "cancel";
		},
		async refuse(message) {
			// Never a dialog on the computer for a browser's request.
			refuseOnComputer("Choosing files for a cloud task");
			const ui = await electron();
			if (!ui) return false;
			const { response } = await ui.dialog.showMessageBox({
				type: "warning",
				message,
				buttons: ["Choose again", "Cancel"],
				defaultId: 0,
				cancelId: 1,
			});
			return response === 0;
		},
	};
}

const clients = new WeakMap<HostContext, ScheduledCloud>();

/** The app's cloud schedules for this window, made once. */
export function appScheduledCloud(context: HostContext): ScheduledCloud {
	const known = clients.get(context);
	if (known) return known;
	let server = "";
	let databricks = "";
	let projects: string[] = [];
	const refresh = async () => {
		const config = (await accountService(context)).config();
		server = config.serverUrl || "";
		databricks = config.provider.databricksHost || "";
		projects = (await context.folders())
			.filter((folder) => !folder.home)
			.map((folder) => folder.path);
	};
	const token = async () => {
		await refresh().catch(() => undefined);
		return server ? await serverToken(context) : undefined;
	};
	const core = createCloudScheduleCore({
		token,
		baseUrl: () => server,
		state: {
			get: <T>(key: string, fallback: T) =>
				context.settings.get<T>(key) ?? fallback,
			update: (key, value) => context.settings.set(key, value),
		},
		filesUi: dialogFilesUi,
		openFolders: () => projects,
		isBusiness: () => false,
		databricksHost: () => databricks,
		openBrowser: async (url) => {
			await context.openExternal(url);
			return true;
		},
	});
	const run = createCloudRun({
		agent: async () => {
			const signedIn = await token();
			if (!signedIn) return undefined;
			try {
				return HitchQuillAgent.create({ baseUrl: server, token: signedIn });
			} catch {
				return undefined;
			}
		},
		resultsFolder: (taskId) =>
			join(
				context.dataDir ?? join(homedir(), "Downloads", "HitchQuill"),
				"cloud-results",
				taskId.replace(/[^\w-]/g, "_"),
			),
		open: async (path, isFolder) => {
			if (!isFolder && context.openPath) {
				const failed = await context.openPath(path);
				if (!failed) return;
			}
			await context.openExternal(isFolder ? path : join(path, ".."));
		},
	});
	// The class's own methods stay on it: added to, never copied.
	const made: ScheduledCloud = Object.assign(core, run, {
		pickFiles: (startAt?: string) => dialogFilesUi().pick(startAt),
		describeFiles: (paths: string[]) => summarizeChoice(paths),
	});
	clients.set(context, made);
	return made;
}
