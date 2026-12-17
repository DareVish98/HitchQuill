/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../../base/browser/dom.js';
import { BaseActionViewItem, IActionViewItemOptions } from '../../../../../base/browser/ui/actionbar/actionViewItems.js';
import { IAction } from '../../../../../base/common/actions.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { Disposable, DisposableStore } from '../../../../../base/common/lifecycle.js';
import { autorun } from '../../../../../base/common/observable.js';
import { localize } from '../../../../../nls.js';
import { IActionViewItemService } from '../../../../../platform/actions/browser/actionViewItemService.js';
import { Action2, MenuId, registerAction2 } from '../../../../../platform/actions/common/actions.js';
import { ContextKeyExpr } from '../../../../../platform/contextkey/common/contextkey.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { IInstantiationService, ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../../../workbench/common/contributions.js';
import { IsSessionsWindowContext } from '../../../../../workbench/common/contextkeys.js';
import { SessionProviderIdContext } from '../../../../common/contextkeys.js';
import { ISessionsProvidersService } from '../../../../services/sessions/browser/sessionsProvidersService.js';
import { ISessionContext } from '../../../../services/sessions/browser/sessionContext.js';
import { HITCHQUILL_PROVIDER_ID, HitchQuillSessionsProvider } from './hitchquillSessionsProvider.js';
import { HitchQuillSessionsBridgeExtensionCommand } from '../common/hitchquillSessionsBridge.js';

const IsActiveSessionHitchQuill = ContextKeyExpr.equals(SessionProviderIdContext.key, HITCHQUILL_PROVIDER_ID);

/** Opt-in parallel follow-ups for the active HitchQuill session. */
class HitchQuillMultitaskWidget extends Disposable {
	constructor(
		@ISessionContext private readonly sessionContext: ISessionContext,
		@ISessionsProvidersService private readonly providers: ISessionsProvidersService,
		@ICommandService private readonly commandService: ICommandService,
	) {
		super();
	}

	render(container: HTMLElement): void {
		const slot = dom.append(container, dom.$('.sessions-chat-picker-slot'));
		const trigger = dom.append(slot, dom.$('a.action-label.hitchquill-multitask-picker'));
		trigger.tabIndex = 0;
		trigger.role = 'button';
		const openFullChat = (event: Event): void => {
			dom.EventHelper.stop(event, true);
			const session = this.sessionContext.session.get();
			const provider = this.providers.getProvider<HitchQuillSessionsProvider>(HITCHQUILL_PROVIDER_ID);
			const repoRoot = session && provider?.getRepoRoot(session.sessionId);
			const daemonSessionId = session && provider?.getDaemonSessionId(session.sessionId);
			if (repoRoot && daemonSessionId) {
				void this.commandService.executeCommand(HitchQuillSessionsBridgeExtensionCommand.OpenFullChat, repoRoot, daemonSessionId);
			}
		};
		this._register(dom.addDisposableListener(trigger, dom.EventType.CLICK, openFullChat));
		this._register(dom.addDisposableListener(trigger, dom.EventType.KEY_DOWN, event => {
			if (event.key === 'Enter' || event.key === ' ') {
				openFullChat(event);
			}
		}));
		this._register(autorun(reader => {
			const session = this.sessionContext.session.read(reader);
			const provider = this.providers.getProvider<HitchQuillSessionsProvider>(HITCHQUILL_PROVIDER_ID);
			trigger.textContent = localize('hitchquillMultitask.fullChat', "Queue & Multitask ↗");
			trigger.ariaLabel = localize('hitchquillMultitask.openFullChat', "Open this chat's full HitchQuill composer for queueing, send now, and parallel follow-ups");
			trigger.title = trigger.ariaLabel;
			slot.style.display = session && provider ? '' : 'none';
		}));
	}
}

class HitchQuillMultitaskActionViewItem extends BaseActionViewItem {
	constructor(private readonly widget: HitchQuillMultitaskWidget) {
		super(undefined, { id: '', label: '', enabled: true, class: undefined, tooltip: '', run: () => { } });
		this._register(widget);
	}

	override render(container: HTMLElement): void {
		container.classList.add('chat-input-picker-item', 'hitchquill-multitask-picker-item');
		this.widget.render(container);
	}
}

class HitchQuillMultitaskContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'sessions.hitchquillMultitaskPicker';

	constructor(
		@IActionViewItemService actionViewItemService: IActionViewItemService,
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super();
		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({
					id: 'sessions.hitchquill.multitaskPicker',
					title: localize('hitchquillMultitask.title', "Multitask"),
					f1: false,
					menu: {
						id: MenuId.ChatInputChips,
						group: 'navigation',
						order: 2,
						when: ContextKeyExpr.and(IsActiveSessionHitchQuill, IsSessionsWindowContext),
					},
				});
			}
			override async run(): Promise<void> { }
		}));
		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({
					id: 'sessions.hitchquill.openFullChat',
					title: localize('hitchquillFullChat.title', "Open Full HitchQuill Chat"),
					icon: Codicon.openPreview,
					f1: false,
					menu: {
						id: MenuId.ChatInput,
						group: 'navigation',
						order: 4.5,
						when: ContextKeyExpr.and(IsActiveSessionHitchQuill, IsSessionsWindowContext),
					},
				});
			}
			override async run(accessor: ServicesAccessor): Promise<void> {
				const session = accessor.get(ISessionContext).session.get();
				const provider = accessor.get(ISessionsProvidersService).getProvider<HitchQuillSessionsProvider>(HITCHQUILL_PROVIDER_ID);
				const repoRoot = session && provider?.getRepoRoot(session.sessionId);
				const daemonSessionId = session && provider?.getDaemonSessionId(session.sessionId);
				if (repoRoot && daemonSessionId) {
					await accessor.get(ICommandService).executeCommand(HitchQuillSessionsBridgeExtensionCommand.OpenFullChat, repoRoot, daemonSessionId);
				}
			}
		}));
		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({
					id: 'sessions.hitchquill.openUsage',
					title: localize('hitchquillUsage.title', "Usage & Spend"),
					icon: Codicon.graph,
					f1: false,
					menu: {
						id: MenuId.ChatInput,
						group: 'navigation',
						order: 5,
						when: ContextKeyExpr.and(IsActiveSessionHitchQuill, IsSessionsWindowContext),
					},
				});
			}
			override async run(accessor: ServicesAccessor): Promise<void> {
				await accessor.get(ICommandService).executeCommand('hitchquill.openUsage');
			}
		}));
		const factory = (_action: IAction, _options: IActionViewItemOptions, scopedInstantiationService: IInstantiationService) => {
			const disposables = new DisposableStore();
			const widget = disposables.add(scopedInstantiationService.createInstance(HitchQuillMultitaskWidget));
			const item = scopedInstantiationService.createInstance(HitchQuillMultitaskActionViewItem, widget);
			disposables.add(item);
			return item;
		};
		this._register(actionViewItemService.register(MenuId.ChatInputChips, 'sessions.hitchquill.multitaskPicker', factory));
	}
}

registerWorkbenchContribution2(HitchQuillMultitaskContribution.ID, HitchQuillMultitaskContribution, WorkbenchPhase.AfterRestored);
