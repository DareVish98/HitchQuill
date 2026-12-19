import * as vscode from "vscode";

/**
 * Dedicated windows for the Grid, the Library and popped-out chats.
 *
 * HitchQuill's editor (vendor/code-oss) adds `_hitchquill.openEditorInWindow`, which
 * shows one webview editor in an auxiliary window of its own: one window per
 * key, a fixed title, no tab strip, bounds remembered per key, and restored
 * in that window after a restart (never as a tab in the main window). See
 * vendor/code-oss/src/vs/workbench/browser/parts/editor/hitchquillEditorWindows.ts.
 *
 * Without that command (an editor build without the HitchQuill patch) the panel opens as a tab
 * and is moved with `workbench.action.moveEditorToNewWindow`; if that fails
 * too (no auxiliary windows, e.g. a popup-blocked web build) it stays a tab.
 */

export const OPEN_EDITOR_IN_WINDOW = "_hitchquill.openEditorInWindow";
export const FOCUS_WINDOW = "_hitchquill.focusWindow";
export const MOVE_EDITOR_TO_NEW_WINDOW =
	"workbench.action.moveEditorToNewWindow";

export type WindowPersistence = "workspace" | "global" | false;

export type WindowSpec = {
	/** One window per key: `grid`, `library`, `chat:<draftId>`. */
	key: string;
	title: string;
	/** Extension webview view type of the panel the window shows. */
	viewType: string;
	persist: WindowPersistence;
	/** Default size of a first-time window; later opens use the remembered size. */
	bounds?: { width: number; height: number };
	/** Picks one panel when several share the view type (chats): its title. */
	match?: string;
	/** A screen of the app shell: while the shell is on it is a tab of the main
	 * window (the top bar switches to it), not a window of its own. */
	screen?: boolean;
};

/** Whether the business view's app shell (the top bar with screens) is on. */
export function shellOn(): boolean {
	return (
		vscode.workspace
			?.getConfiguration("workbench.hitchquill")
			.get<boolean>("shell") === true
	);
}

export const GRID_WINDOW_SIZE = { width: 1180, height: 820 } as const;
export const LIBRARY_WINDOW_SIZE = { width: 900, height: 640 } as const;
export const CHAT_WINDOW_SIZE = { width: 820, height: 760 } as const;

export function gridWindowTitle(workspaceName?: string): string {
	const name = workspaceName?.trim();
	return name ? `HitchQuill Grid · ${name}` : "HitchQuill Grid";
}

export function gridWindow(
	viewType: string,
	workspaceName?: string,
): WindowSpec {
	return {
		key: "grid",
		title: gridWindowTitle(workspaceName),
		viewType,
		persist: "workspace",
		bounds: { ...GRID_WINDOW_SIZE },
	};
}

export function libraryWindow(viewType: string): WindowSpec {
	return {
		key: "library",
		title: "HitchQuill Library",
		viewType,
		persist: "global",
		bounds: { ...LIBRARY_WINDOW_SIZE },
		screen: true,
	};
}

/** Window keys allow letters, digits, `.`, `_` and `-` after the `chat:` prefix. */
export function chatWindowKey(draftId: string): string {
	const id = draftId.replace(/[^\w.-]/g, "").slice(0, 120);
	return `chat:${id || "chat"}`;
}

export function chatWindow(
	viewType: string,
	draftId: string,
	title: string,
): WindowSpec {
	return {
		key: chatWindowKey(draftId),
		title: title.trim() || "HitchQuill chat",
		viewType,
		persist: false,
		bounds: { ...CHAT_WINDOW_SIZE },
		match: title,
	};
}

/** The command arguments `_hitchquill.openEditorInWindow` takes. */
export function openArgs(
	spec: WindowSpec,
	options: { place: boolean; preserveFocus?: boolean },
): Record<string, unknown> {
	return {
		key: spec.key,
		title: spec.title,
		persist: spec.persist,
		bounds: spec.bounds,
		...(options.place ? { viewType: spec.viewType, match: spec.match } : {}),
		preserveFocus: options.preserveFocus === true,
	};
}

let supported: Promise<boolean> | undefined;

/** Whether this editor build has dedicated windows. Cached per session. */
export function dedicatedWindowsSupported(): Promise<boolean> {
	// `getCommands(true)` hides internal (`_`-prefixed) commands; ask for all.
	supported ??= Promise.resolve(vscode.commands.getCommands(false))
		.then((commands) => commands.includes(OPEN_EDITOR_IN_WINDOW))
		.catch(() => false);
	return supported;
}

export type ShowInWindowResult = {
	panel: vscode.WebviewPanel;
	/** True when the panel is (or was moved) in a window of its own. */
	windowed: boolean;
	created: boolean;
};

/**
 * Shows `existing` in the window for `spec.key`, or creates the panel with
 * `create(ViewColumn.Active)` straight into a new window. Reopening focuses
 * the window that is already there.
 */
export async function showInWindow(
	spec: WindowSpec,
	existing: vscode.WebviewPanel | undefined,
	create: (column: vscode.ViewColumn) => vscode.WebviewPanel,
	options: { preserveFocus?: boolean; log?: (line: string) => void } = {},
): Promise<ShowInWindowResult> {
	if (spec.screen && shellOn()) {
		if (existing) {
			existing.reveal(existing.viewColumn, options.preserveFocus);
			return { panel: existing, windowed: false, created: false };
		}
		const panel = create(vscode.ViewColumn.Active);
		panel.reveal(panel.viewColumn, options.preserveFocus);
		return { panel, windowed: false, created: true };
	}
	if (await dedicatedWindowsSupported()) {
		try {
			if (existing) {
				await vscode.commands.executeCommand(
					OPEN_EDITOR_IN_WINDOW,
					openArgs(spec, { place: true, preserveFocus: options.preserveFocus }),
				);
				return { panel: existing, windowed: true, created: false };
			}
			// Open the window first so the panel is created inside it (a webview
			// moved between windows reloads), then make sure it landed there.
			await vscode.commands.executeCommand(
				OPEN_EDITOR_IN_WINDOW,
				openArgs(spec, { place: false }),
			);
			const panel = create(vscode.ViewColumn.Active);
			await vscode.commands.executeCommand(
				OPEN_EDITOR_IN_WINDOW,
				openArgs(spec, { place: true, preserveFocus: options.preserveFocus }),
			);
			return { panel, windowed: true, created: true };
		} catch (error) {
			options.log?.(
				`[windows] ${spec.key}: dedicated window unavailable (${String(error)}); falling back to Move Editor into New Window`,
			);
		}
	}
	return fallback(existing, create, options);
}

async function fallback(
	existing: vscode.WebviewPanel | undefined,
	create: (column: vscode.ViewColumn) => vscode.WebviewPanel,
	options: { preserveFocus?: boolean; log?: (line: string) => void },
): Promise<ShowInWindowResult> {
	if (existing) {
		existing.reveal(existing.viewColumn, options.preserveFocus);
		return { panel: existing, windowed: false, created: false };
	}
	const panel = create(vscode.ViewColumn.Active);
	panel.reveal(panel.viewColumn, false);
	try {
		await vscode.commands.executeCommand(MOVE_EDITOR_TO_NEW_WINDOW);
		return { panel, windowed: true, created: true };
	} catch (error) {
		options.log?.(
			`[windows] Move Editor into New Window failed (${String(error)}); keeping the tab`,
		);
		return { panel, windowed: false, created: true };
	}
}

/** Raise and focus the main window (before and after opening a chat from
 * the Grid). False when this editor build has no dedicated windows. */
export async function focusMainWindow(): Promise<boolean> {
	if (!(await dedicatedWindowsSupported())) return false;
	return vscode.commands.executeCommand(FOCUS_WINDOW, { key: "main" }).then(
		() => true,
		() => false,
	);
}

/** Webview tabs restored for a view type that no longer opens as a tab. */
export function staleWebviewTabs(viewType: string): vscode.Tab[] {
	return vscode.window.tabGroups.all.flatMap((group) =>
		group.tabs.filter(
			(tab) =>
				tab.input instanceof vscode.TabInputWebview &&
				(tab.input.viewType === viewType ||
					tab.input.viewType.endsWith(`-${viewType}`)),
		),
	);
}
