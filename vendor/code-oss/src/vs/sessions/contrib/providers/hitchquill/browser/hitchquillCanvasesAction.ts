/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Codicon } from '../../../../../base/common/codicons.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { localize } from '../../../../../nls.js';
import { Action2, registerAction2 } from '../../../../../platform/actions/common/actions.js';
import { IActionViewItemService } from '../../../../../platform/actions/browser/actionViewItemService.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { IInstantiationService, ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { IQuickInputService, IQuickPickSeparator } from '../../../../../platform/quickinput/common/quickInput.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../../../workbench/common/contributions.js';
import { ChatContextKeys } from '../../../../../workbench/contrib/chat/common/actions/chatContextKeys.js';
import { CustomizationLinkViewItem, ICustomizationItemConfig } from '../../../sessions/browser/customizationsToolbar.contribution.js';
import { Menus } from '../../../../browser/menus.js';
import { ISessionsProvidersService } from '../../../../services/sessions/browser/sessionsProvidersService.js';
import { HitchQuillSessionsBridgeExtensionCommand } from '../common/hitchquillSessionsBridge.js';
import { HITCHQUILL_PROVIDER_ID, HitchQuillSessionsProvider } from './hitchquillSessionsProvider.js';

const CUSTOMIZATION_CANVASES_ITEM: ICustomizationItemConfig = {
	id: 'sessions.customization.canvases',
	label: localize('canvases', "Canvases"),
	icon: Codicon.dashboard,
};

const USAGE_ITEM: ICustomizationItemConfig = {
	id: 'sessions.hitchquill.usage',
	label: localize('hitchquillUsage.sidebar', "Usage & Spend"),
	icon: Codicon.graph,
};

interface ICanvasQuickPickItem {
	readonly label: string;
	readonly repoRoot: string;
	readonly path: string;
}

/**
 * Registers a "Canvases" item in the sidebar Customizations toolbar,
 * alongside Skills/Instructions/etc. (see `customizationsToolbar.contribution.ts`),
 * listing every `*.canvas.tsx` file across every repo this window has seen a
 * HitchQuill session for, grouped by repo, so a canvas created several sessions
 * ago is still reachable without hunting back through chat transcripts for
 * its "Open Canvas" button.
 *
 * Deliberately its own standalone registration rather than an entry in
 * `CUSTOMIZATION_ITEMS`: every item in that array is tied to an
 * `AICustomizationManagementSection` rendered by the shared
 * `AICustomizationManagementEditor` (agents/skills/instructions/etc. all
 * share one page-with-sections editor) -- canvases aren't a customization
 * concept that editor's data model (`IAICustomizationItemsModel`) knows
 * about, and their content (arbitrary generated TSX, rendered through the
 * sandboxed webview `CanvasManager` already owns -- see `canvas.ts`) doesn't
 * fit that editor's list-of-named-things shape anyway. A quick pick grouped
 * by repo is the simplest correct fit for "browse then open".
 */
class HitchQuillCanvasesActionContribution extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'sessions.hitchquillCanvasesAction';

	constructor(
		@IActionViewItemService actionViewItemService: IActionViewItemService,
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super();

		this._register(actionViewItemService.register(Menus.SidebarCustomizations, CUSTOMIZATION_CANVASES_ITEM.id, (action, options) => {
			return instantiationService.createInstance(CustomizationLinkViewItem, action, options, CUSTOMIZATION_CANVASES_ITEM);
		}, undefined));
		this._register(actionViewItemService.register(Menus.SidebarCustomizations, USAGE_ITEM.id, (action, options) => {
			return instantiationService.createInstance(CustomizationLinkViewItem, action, options, USAGE_ITEM);
		}, undefined));
		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({
					id: USAGE_ITEM.id,
					title: USAGE_ITEM.label,
					menu: { id: Menus.SidebarCustomizations, group: 'navigation', order: 10, when: ChatContextKeys.enabled },
				});
			}
			override async run(accessor: ServicesAccessor): Promise<void> {
				await accessor.get(ICommandService).executeCommand('hitchquill.openUsage');
			}
		}));

		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({
					id: CUSTOMIZATION_CANVASES_ITEM.id,
					title: CUSTOMIZATION_CANVASES_ITEM.label,
					menu: {
						id: Menus.SidebarCustomizations,
						group: 'navigation',
						// After Tools (the last entry in `CUSTOMIZATION_ITEMS`, order = index + 1 up to 8).
						order: 9,
						when: ChatContextKeys.enabled,
					}
				});
			}
			async run(accessor: ServicesAccessor): Promise<void> {
				await showCanvasesQuickPick(
					accessor.get(ISessionsProvidersService),
					accessor.get(ICommandService),
					accessor.get(IQuickInputService),
				);
			}
		}));
	}
}

async function showCanvasesQuickPick(
	sessionsProvidersService: ISessionsProvidersService,
	commandService: ICommandService,
	quickInputService: IQuickInputService,
): Promise<void> {
	const provider = sessionsProvidersService.getProvider<HitchQuillSessionsProvider>(HITCHQUILL_PROVIDER_ID);
	let discovered: { repoRoot: string }[] = [];
	try {
		discovered = await commandService.executeCommand<{ repoRoot: string }[]>(HitchQuillSessionsBridgeExtensionCommand.DiscoverRepos) ?? [];
	} catch {
		// The provider cache remains a useful fallback during extension startup.
	}
	const repoRoots = [...new Set([
		...(provider?.knownRepoRoots() ?? []),
		...discovered.map(repo => repo.repoRoot),
	])];
	if (repoRoots.length === 0) {
		await quickInputService.pick([], { placeHolder: localize('canvases.none', "No canvases found -- create one by asking HitchQuill to build a canvas in a session.") });
		return;
	}

	const quickPick = quickInputService.createQuickPick<ICanvasQuickPickItem>({ useSeparators: true });
	quickPick.placeholder = localize('canvases.placeholder', "Search canvases across all repos...");
	quickPick.busy = true;
	quickPick.show();

	const byRepo = await Promise.all(repoRoots.map(async (repoRoot): Promise<{ repoRoot: string; canvases: { path: string }[] }> => {
		try {
			const canvases = await commandService.executeCommand<{ path: string }[]>(HitchQuillSessionsBridgeExtensionCommand.ListCanvases, repoRoot);
			return { repoRoot, canvases: canvases ?? [] };
		} catch {
			return { repoRoot, canvases: [] };
		}
	}));

	const items: (ICanvasQuickPickItem | IQuickPickSeparator)[] = [];
	for (const { repoRoot, canvases } of byRepo) {
		if (canvases.length === 0) {
			continue;
		}
		items.push({ type: 'separator', label: repoRoot.split(/[/\\]/).pop() || repoRoot });
		for (const canvas of canvases) {
			items.push({ label: canvas.path, repoRoot, path: canvas.path });
		}
	}

	quickPick.busy = false;
	if (items.length === 0) {
		quickPick.items = [];
		quickPick.placeholder = localize('canvases.noneAcrossRepos', "No canvases found in any known repo.");
		return;
	}
	quickPick.items = items;

	await new Promise<void>(resolve => {
		quickPick.onDidAccept(() => {
			const picked = quickPick.selectedItems[0];
			quickPick.hide();
			if (picked && 'path' in picked) {
				void commandService.executeCommand('hitchquill.openCanvas', picked.path, picked.repoRoot);
			}
			resolve();
		});
		quickPick.onDidHide(() => resolve());
	});
}

registerWorkbenchContribution2(HitchQuillCanvasesActionContribution.ID, HitchQuillCanvasesActionContribution, WorkbenchPhase.AfterRestored);
