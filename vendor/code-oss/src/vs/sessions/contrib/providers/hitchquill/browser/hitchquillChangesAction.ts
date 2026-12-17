/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Codicon } from '../../../../../base/common/codicons.js';
import { URI } from '../../../../../base/common/uri.js';
import { localize2 } from '../../../../../nls.js';
import { Action2, MenuId, registerAction2 } from '../../../../../platform/actions/common/actions.js';
import { ContextKeyExpr } from '../../../../../platform/contextkey/common/contextkey.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { SessionProviderIdContext } from '../../../../common/contextkeys.js';
import { ISessionsProvidersService } from '../../../../services/sessions/browser/sessionsProvidersService.js';
import { ISessionContext } from '../../../../services/sessions/browser/sessionContext.js';
import { HITCHQUILL_PROVIDER_ID, HitchQuillSessionsProvider } from './hitchquillSessionsProvider.js';

const IsActiveSessionHitchQuill = ContextKeyExpr.equals(SessionProviderIdContext.key, HITCHQUILL_PROVIDER_ID);

/**
 * A composer button next to the mode/effort/permission chips that opens the
 * same multi-file diff editor the Source Control view's own "Open Changes"
 * context-menu item uses (`_workbench.openScmMultiDiffEditor`, registered
 * by `scmMultiDiffSourceResolver.ts`'s `OpenScmGroupAction` -- `f1: false`
 * so it doesn't show in the command palette, but is still callable exactly
 * like this), scoped to the session's repo's `workingTree` resource group.
 *
 * Deliberately the whole working tree, not just this session's own edits:
 * several sessions (this one, a sub-agent, another window on the same
 * repo) can all be changing the same checkout at once, so scoping to only
 * this session's edits would hide a sibling's -- the working tree as a
 * whole is the meaningful, shared unit here, same reasoning as the
 * equivalent button in the regular window's webview (`chat.ts`'s
 * `openWorkingTreeChanges`).
 */
class OpenHitchQuillWorkingTreeChangesAction extends Action2 {
	constructor() {
		super({
			id: 'hitchquill.openWorkingTreeChanges',
			title: localize2('hitchquillChanges.title', "Changes"),
			icon: Codicon.diffMultiple,
			menu: [{
				id: MenuId.ChatInputChips,
				group: 'navigation',
				order: 10,
				when: IsActiveSessionHitchQuill,
			}],
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		const sessionContext = accessor.get(ISessionContext);
		const sessionsProvidersService = accessor.get(ISessionsProvidersService);
		const commandService = accessor.get(ICommandService);
		const notificationService = accessor.get(INotificationService);

		const session = sessionContext.session.get();
		const provider = sessionsProvidersService.getProvider<HitchQuillSessionsProvider>(HITCHQUILL_PROVIDER_ID);
		const repoRoot = session ? provider?.getRepoRoot(session.sessionId) : undefined;
		if (!repoRoot) {
			notificationService.warn(localize2('hitchquillChanges.noRepo', "No repository found for this session.").value);
			return;
		}

		await commandService.executeCommand('_workbench.openScmMultiDiffEditor', {
			title: localize2('hitchquillChanges.editorTitle', "Changes").value,
			repositoryUri: URI.file(repoRoot),
			resourceGroupId: 'workingTree',
		});
	}
}

registerAction2(OpenHitchQuillWorkingTreeChangesAction);
