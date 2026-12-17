/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../../base/browser/dom.js';
import { IAction } from '../../../../../base/common/actions.js';
import { BaseActionViewItem, IActionViewItemOptions } from '../../../../../base/browser/ui/actionbar/actionViewItems.js';
import { renderIcon } from '../../../../../base/browser/ui/iconLabel/iconLabels.js';
import { Gesture, EventType as TouchEventType } from '../../../../../base/browser/touch.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { Disposable, DisposableStore } from '../../../../../base/common/lifecycle.js';
import { autorun } from '../../../../../base/common/observable.js';
import { ThemeIcon } from '../../../../../base/common/themables.js';
import { localize } from '../../../../../nls.js';
import { ActionListItemKind, IActionListDelegate, IActionListItem } from '../../../../../platform/actionWidget/browser/actionList.js';
import { IActionWidgetService } from '../../../../../platform/actionWidget/browser/actionWidget.js';
import { IActionViewItemService } from '../../../../../platform/actions/browser/actionViewItemService.js';
import { Action2, MenuId, registerAction2 } from '../../../../../platform/actions/common/actions.js';
import { ContextKeyExpr } from '../../../../../platform/contextkey/common/contextkey.js';
import { IInstantiationService } from '../../../../../platform/instantiation/common/instantiation.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../../../workbench/common/contributions.js';
import { IsSessionsWindowContext } from '../../../../../workbench/common/contextkeys.js';
import { SessionProviderIdContext } from '../../../../common/contextkeys.js';
import { ISessionsProvidersService } from '../../../../services/sessions/browser/sessionsProvidersService.js';
import { ISessionContext } from '../../../../services/sessions/browser/sessionContext.js';
import { HITCHQUILL_PROVIDER_ID, HitchQuillSessionsProvider } from './hitchquillSessionsProvider.js';

const IsActiveSessionHitchQuill = ContextKeyExpr.equals(SessionProviderIdContext.key, HITCHQUILL_PROVIDER_ID);

/**
 * The three approval levels this picker offers, deliberately worded and
 * ordered to match core's own generic permission picker
 * (`ChatPermissionLevel`/`PermissionPickerActionItem`, `workbench/contrib/
 * chat/common/constants.ts`) -- that picker is hidden for HitchQuill sessions
 * (see `chatExecuteActions.ts`'s `OpenPermissionPickerAction` `when`
 * clause) specifically so this one can occupy its slot
 * (`MenuId.ChatInputSecondary`, below the input box) with real values
 * instead of a second, no-op-for-HitchQuill control.
 *
 * `allowAll` and `autopilot` both resolve to the daemon's `bypass`
 * permission mode (see `toDaemonPermissionMode` in
 * `apps/hitchquill-code/extension/src/nativeChat.ts`) -- "no approvals at
 * all" is the entire behavioral difference `permissionMode` gates
 * server-side (`apps/agent-daemon/src/server.ts`'s `runtimePolicy`/
 * `commandDecision` handling), and the daemon has no separate
 * auto-continue-until-done loop for `autopilot` to enable beyond that.
 * Kept as distinct ids/labels anyway, matching core's own wording, rather
 * than collapsing them into one option.
 */
const HITCHQUILL_PERMISSION_MODES: ReadonlyArray<{ readonly id: string; readonly label: string; readonly description: string; readonly icon: ThemeIcon }> = [
	{ id: 'review', label: localize('hitchquillPermissionPicker.mode.review', "Review each action"), description: localize('hitchquillPermissionPicker.mode.review.description', "Ask before every effect that changes state"), icon: Codicon.shield },
	{ id: 'sandbox', label: localize('hitchquillPermissionPicker.mode.sandbox', "Auto-review / sandbox"), description: localize('hitchquillPermissionPicker.mode.sandbox.description', "Run commands only inside the enforced sandbox; review other effects"), icon: Codicon.vm },
	{ id: 'allowlist', label: localize('hitchquillPermissionPicker.mode.allowlist', "Allowlist"), description: localize('hitchquillPermissionPicker.mode.allowlist.description', "Allow matching scoped grants and review everything else"), icon: Codicon.pass },
	{ id: 'unrestricted', label: localize('hitchquillPermissionPicker.mode.unrestricted', "Unrestricted"), description: localize('hitchquillPermissionPicker.mode.unrestricted.description', "Run brokered effects without asking where policy permits"), icon: Codicon.warning },
];

/**
 * Composer control for a HitchQuill session's permission mode, positioned
 * below the input box (`MenuId.ChatInputSecondary`) rather than as a
 * toolbar icon, mirroring core's own permission picker's slot and wording
 * exactly -- see `HITCHQUILL_PERMISSION_MODES`'s doc. Same shape as
 * `hitchquillEffortPicker.ts`, and for the same reason routes through
 * `HitchQuillSessionsProvider#setPermissionLevel` -- the
 * `ISessionsProvider.setPermissionLevel?` hook already exists on the
 * generic interface, this is simply the first HitchQuill-side implementation
 * and UI for it.
 */
class HitchQuillPermissionPickerWidget extends Disposable {

	private _triggerElement: HTMLElement | undefined;
	private _sessionId: string | undefined;

	constructor(
		@ISessionContext private readonly _session: ISessionContext,
		@IActionWidgetService private readonly _actionWidgetService: IActionWidgetService,
		@ISessionsProvidersService private readonly _sessionsProvidersService: ISessionsProvidersService,
	) {
		super();
	}

	render(container: HTMLElement): void {
		const slot = dom.append(container, dom.$('.sessions-chat-picker-slot'));
		const trigger = dom.append(slot, dom.$('a.action-label.hitchquill-permission-picker'));
		trigger.tabIndex = 0;
		trigger.role = 'button';
		this._triggerElement = trigger;

		this._register(Gesture.addTarget(trigger));
		for (const eventType of [dom.EventType.CLICK, TouchEventType.Tap]) {
			this._register(dom.addDisposableListener(trigger, eventType, e => {
				dom.EventHelper.stop(e, true);
				this._showPicker();
			}));
		}
		this._register(dom.addDisposableListener(trigger, dom.EventType.KEY_DOWN, e => {
			if (e.key === 'Enter' || e.key === ' ') {
				dom.EventHelper.stop(e, true);
				this._showPicker();
			}
		}));

		this._register(autorun(reader => {
			const session = this._session.session.read(reader);
			this._sessionId = session?.sessionId;
			const provider = this._sessionsProvidersService.getProvider<HitchQuillSessionsProvider>(HITCHQUILL_PROVIDER_ID);
			const modeId = session ? provider?.getPermissionMode(session.sessionId) : undefined;
			this._updateTrigger(modeId ?? 'review');
		}));
	}

	private _updateTrigger(modeId: string): void {
		if (!this._triggerElement) {
			return;
		}
		const mode = HITCHQUILL_PERMISSION_MODES.find(m => m.id === modeId) ?? HITCHQUILL_PERMISSION_MODES[0];
		dom.clearNode(this._triggerElement);
		dom.append(this._triggerElement, renderIcon(mode.icon));
		const labelSpan = dom.append(this._triggerElement, dom.$('span.sessions-chat-dropdown-label'));
		labelSpan.textContent = mode.label;
		this._triggerElement.ariaLabel = localize('hitchquillPermissionPicker.triggerAriaLabel', "Pick approval mode, {0}", mode.label);
	}

	private _showPicker(): void {
		const anchor = this._triggerElement;
		if (!anchor || this._actionWidgetService.isVisible || !this._sessionId) {
			return;
		}
		const sessionId = this._sessionId;
		const provider = this._sessionsProvidersService.getProvider<HitchQuillSessionsProvider>(HITCHQUILL_PROVIDER_ID);
		if (!provider) {
			return;
		}
		const currentModeId = provider.getPermissionMode(sessionId) ?? 'review';

		const actionItems: IActionListItem<{ readonly id: string }>[] = HITCHQUILL_PERMISSION_MODES.map(mode => ({
			kind: ActionListItemKind.Action,
			label: mode.label,
			detail: mode.description,
			group: { title: '', icon: mode.icon },
			item: { id: mode.id },
		}));

		const delegate: IActionListDelegate<{ readonly id: string }> = {
			onSelect: item => {
				this._actionWidgetService.hide();
				if (item.id === currentModeId) {
					return;
				}
				provider.setPermissionLevel(sessionId, item.id);
				this._updateTrigger(item.id);
			},
			onHide: () => {
				anchor.focus();
			},
		};

		this._actionWidgetService.show<{ readonly id: string }>(
			'hitchquillPermissionPicker',
			false,
			actionItems,
			delegate,
			anchor,
			undefined,
			[],
			{
				getAriaLabel: i => i.label ?? '',
				getWidgetAriaLabel: () => localize('hitchquillPermissionPicker.ariaLabel', "Approval Mode Picker"),
			},
		);
	}
}

class HitchQuillPermissionPickerActionViewItem extends BaseActionViewItem {
	constructor(private readonly _widget: HitchQuillPermissionPickerWidget) {
		super(undefined, { id: '', label: '', enabled: true, class: undefined, tooltip: '', run: () => { } });
		this._register(_widget);
	}

	override render(container: HTMLElement): void {
		container.classList.add('chat-input-picker-item', 'hitchquill-permission-picker-item');
		this._widget.render(container);
	}
}

class HitchQuillPermissionPickerContribution extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'sessions.hitchquillPermissionPicker';

	constructor(
		@IActionViewItemService actionViewItemService: IActionViewItemService,
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super();

		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({
					id: 'sessions.hitchquill.permissionPicker',
					title: localize('hitchquillPermissionPicker.actionTitle', "Approvals"),
					f1: false,
					menu: {
						// Below the input box, same slot core's own permission
						// picker uses for every other session type -- see
						// `HITCHQUILL_PERMISSION_MODES`'s doc.
						id: MenuId.ChatInputSecondary,
						group: 'navigation',
						order: 1,
						when: ContextKeyExpr.and(IsActiveSessionHitchQuill, IsSessionsWindowContext),
					},
				});
			}
			override async run(): Promise<void> { /* handled by action view item */ }
		}));

		const factory = (_action: IAction, _options: IActionViewItemOptions, scopedInstantiationService: IInstantiationService) => {
			const disposables = new DisposableStore();
			const widget = disposables.add(scopedInstantiationService.createInstance(HitchQuillPermissionPickerWidget));
			const item = scopedInstantiationService.createInstance(HitchQuillPermissionPickerActionViewItem, widget);
			disposables.add(item);
			return item;
		};
		this._register(actionViewItemService.register(MenuId.ChatInputSecondary, 'sessions.hitchquill.permissionPicker', factory));
	}
}

registerWorkbenchContribution2(HitchQuillPermissionPickerContribution.ID, HitchQuillPermissionPickerContribution, WorkbenchPhase.AfterRestored);
