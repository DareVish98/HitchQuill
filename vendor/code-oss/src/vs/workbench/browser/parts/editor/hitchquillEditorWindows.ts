/*---------------------------------------------------------------------------------------------
 *  HitchQuill: internal commands for dedicated editor windows.
 *
 *  The HitchQuill extension calls these to show a webview editor (the Grid, the
 *  Library, a popped-out chat) in an auxiliary window of its own. The window
 *  bookkeeping (one window per key, fixed title, no tab strip, remembered
 *  bounds, session restore) is in `workbench/common/hitchquillWindows.ts` and
 *  `auxiliaryEditorPart.ts`; this file only exposes it as commands.
 *
 *  `_hitchquill.openEditorInWindow` { key, title, persist?, small?, pinned?, bounds?, viewType?, match?, preserveFocus? }
 *    `small` allows a companion window below the usual minimum size (Mini
 *    HQ); `pinned` opens a new window always on top.
 *    Opens (or focuses) the window for `key`. When `viewType` is given, the
 *    webview editor of that extension view type is moved into the window if
 *    it is anywhere else; with several candidates (chats) the one whose
 *    title equals `match`, else the active one, wins. Without `viewType` a
 *    newly created window's group is made active, so an extension can then
 *    create its panel with `ViewColumn.Active` straight into it (a webview
 *    created in place never has to be re-parented across documents).
 *    Returns { windowId, created, placed }.
 *
 *  `_hitchquill.focusWindow` { key }   key `main` is the main window.
 *  `_hitchquill.editorWindows`         [{ key, title, windowId, editors }] for tests.
 *--------------------------------------------------------------------------------------------*/

import { getWindowById } from '../../../../base/browser/dom.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { CommandsRegistry } from '../../../../platform/commands/common/commands.js';
import { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { FocusMode } from '../../../../platform/native/common/native.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { hitchquillWindows, toHitchQuillWindowDescriptor } from '../../../common/hitchquillWindows.js';
import { GroupsOrder, IEditorGroup, IEditorGroupsService, IEditorPart } from '../../../services/editor/common/editorGroupsService.js';
import { IHostService } from '../../../services/host/browser/host.js';

/** `WebviewInput.typeId`; matched by value so this layer needs no contrib import. */
const WEBVIEW_INPUT_TYPE_ID = 'workbench.editors.webviewInput';
/** Extension webview panels are registered under this prefix (mainThreadWebviewPanels). */
const EXTENSION_WEBVIEW_PREFIX = 'mainThreadWebview-';

interface IOpenEditorInWindowArgs {
	readonly key?: unknown;
	readonly title?: unknown;
	readonly persist?: unknown;
	readonly bounds?: { readonly width?: unknown; readonly height?: unknown };
	readonly viewType?: unknown;
	readonly match?: unknown;
	readonly preserveFocus?: unknown;
	readonly small?: unknown;
	readonly pinned?: unknown;
}

export interface IOpenEditorInWindowResult {
	readonly windowId: number;
	readonly created: boolean;
	readonly placed: boolean;
}

function partForWindow(editorGroupsService: IEditorGroupsService, windowId: number | undefined): IEditorPart | undefined {
	return windowId === undefined ? undefined : editorGroupsService.parts.find(part => part.windowId === windowId && part !== editorGroupsService.mainPart);
}

function isWebviewOfType(editor: EditorInput, viewType: string): boolean {
	return editor.typeId === WEBVIEW_INPUT_TYPE_ID && editor.editorId === `${EXTENSION_WEBVIEW_PREFIX}${viewType}`;
}

function findWebview(editorGroupsService: IEditorGroupsService, viewType: string, match: string | undefined): { editor: EditorInput; group: IEditorGroup } | undefined {
	const candidates: { editor: EditorInput; group: IEditorGroup }[] = [];
	for (const group of editorGroupsService.getGroups(GroupsOrder.MOST_RECENTLY_ACTIVE)) {
		for (const editor of group.editors) {
			if (isWebviewOfType(editor, viewType)) {
				candidates.push({ editor, group });
			}
		}
	}
	if (candidates.length <= 1) {
		return candidates[0];
	}
	return candidates.find(candidate => match && candidate.editor.getName() === match)
		?? candidates.find(candidate => candidate.group === editorGroupsService.activeGroup && candidate.group.activeEditor === candidate.editor)
		?? candidates.find(candidate => candidate.group.activeEditor === candidate.editor)
		?? candidates[0];
}

CommandsRegistry.registerCommand('_hitchquill.openEditorInWindow', async (accessor: ServicesAccessor, rawArgs?: IOpenEditorInWindowArgs): Promise<IOpenEditorInWindowResult> => {
	const editorGroupsService = accessor.get(IEditorGroupsService);
	const hostService = accessor.get(IHostService);
	const args = rawArgs ?? {};
	const descriptor = toHitchQuillWindowDescriptor(args);
	if (!descriptor) {
		throw new Error('_hitchquill.openEditorInWindow needs a key such as "grid", "library" or "chat:<id>".');
	}
	const viewType = typeof args.viewType === 'string' && args.viewType ? args.viewType : undefined;
	const match = typeof args.match === 'string' && args.match ? args.match : undefined;
	const preserveFocus = args.preserveFocus === true;

	// One window per key: reuse the live one.
	let part = partForWindow(editorGroupsService, hitchquillWindows.windowFor(descriptor.key));
	let created = false;
	if (part) {
		hitchquillWindows.retitle(descriptor.key, descriptor.title);
	} else {
		const width = typeof args.bounds?.width === 'number' ? args.bounds.width : undefined;
		const height = typeof args.bounds?.height === 'number' ? args.bounds.height : undefined;
		part = await editorGroupsService.createAuxiliaryEditorPart({
			hitchquill: descriptor,
			compact: true,
			small: descriptor.small,
			alwaysOnTop: args.pinned === true,
			bounds: width && height ? { width, height } : undefined,
		});
		created = true;
	}

	// Bring the editor in when it lives anywhere else (e.g. restored as a
	// tab by an older build, or a chat being popped out).
	let placed = false;
	const target = part.activeGroup;
	if (viewType) {
		const found = findWebview(editorGroupsService, viewType, match);
		if (found && found.group.id === target.id) {
			placed = true;
		} else if (found) {
			placed = found.group.moveEditor(found.editor, target, { preserveFocus: true });
		}
	}

	if (!viewType && created) {
		// The caller will create its panel next with `ViewColumn.Active`.
		editorGroupsService.activateGroup(target);
	}

	if (!preserveFocus) {
		target.focus();
		await hostService.focus(getWindowById(part.windowId, true).window, { mode: FocusMode.Force });
	}

	return { windowId: part.windowId, created, placed };
});

CommandsRegistry.registerCommand('_hitchquill.focusWindow', async (accessor: ServicesAccessor, args?: { key?: unknown }): Promise<boolean> => {
	const key = typeof args?.key === 'string' ? args.key : 'main';
	const editorGroupsService = accessor.get(IEditorGroupsService);
	const hostService = accessor.get(IHostService);
	const part = key === 'main' ? editorGroupsService.mainPart : partForWindow(editorGroupsService, hitchquillWindows.windowFor(key));
	if (!part) {
		return false;
	}
	part.activeGroup.focus();
	await hostService.focus(key === 'main' ? mainWindow : getWindowById(part.windowId, true).window, { mode: FocusMode.Force });
	return true;
});

CommandsRegistry.registerCommand('_hitchquill.editorWindows', (accessor: ServicesAccessor) => {
	const editorGroupsService = accessor.get(IEditorGroupsService);
	return hitchquillWindows.keys().map(key => {
		const windowId = hitchquillWindows.windowFor(key)!;
		const part = partForWindow(editorGroupsService, windowId);
		return {
			key,
			title: hitchquillWindows.descriptorFor(windowId)?.title,
			windowId,
			editors: part ? part.groups.flatMap(group => group.editors.map(editor => editor.editorId ?? editor.typeId)) : [],
		};
	});
});
