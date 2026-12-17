/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../../base/browser/dom.js';
import { BaseActionViewItem, IActionViewItemOptions } from '../../../../../base/browser/ui/actionbar/actionViewItems.js';
import { renderIcon } from '../../../../../base/browser/ui/iconLabel/iconLabels.js';
import { Gesture, EventType as TouchEventType } from '../../../../../base/browser/touch.js';
import { IAction } from '../../../../../base/common/actions.js';
import { Disposable, DisposableStore } from '../../../../../base/common/lifecycle.js';
import { autorun } from '../../../../../base/common/observable.js';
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
import { HITCHQUILL_MODES, HITCHQUILL_PROVIDER_ID, HitchQuillSessionsProvider } from './hitchquillSessionsProvider.js';

const IsActiveSessionHitchQuill = ContextKeyExpr.equals(SessionProviderIdContext.key, HITCHQUILL_PROVIDER_ID);

interface IHitchQuillModePickerItem extends IActionListItem<{ readonly id: string }> {
	readonly item: { readonly id: string };
}

/**
 * Composer chip for switching a HitchQuill session's mode (Ask/Plan/Agent/Debug).
 * Deliberately its own small widget rather than reusing `ModePicker`/
 * `ModePickerModel` (`copilotChatSessions/browser/modePicker.ts`), which is
 * built around Copilot's custom-agent registry (`IChatModeService`) --
 * HitchQuill's modes are a fixed, protocol-level set of four strings (see
 * `HITCHQUILL_MODES`'s doc), not discoverable custom agents, so this talks
 * directly to `ISessionsProvider.setMode`/`ISession.mode` instead, the same
 * plain hook `HitchQuillModelPicker`-equivalent model switching already uses.
 */
class HitchQuillModePickerWidget extends Disposable {

	private _triggerElement: HTMLElement | undefined;

	constructor(
		@ISessionContext private readonly _session: ISessionContext,
		@IActionWidgetService private readonly _actionWidgetService: IActionWidgetService,
		@ISessionsProvidersService private readonly _sessionsProvidersService: ISessionsProvidersService,
	) {
		super();
	}

	render(container: HTMLElement): void {
		// `.sessions-chat-picker-slot` is what gives the trigger the same
		// chip look (padding, rounded corners, hover background) as the
		// sibling model/permission pickers in this same toolbar
		// (`chatWidget.css`) -- appending the `a.action-label` straight onto
		// `container` without it renders as unstyled plain text.
		const slot = dom.append(container, dom.$('.sessions-chat-picker-slot'));
		const trigger = dom.append(slot, dom.$('a.action-label.hitchquill-mode-picker'));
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
			const modeId = session?.mode.read(reader)?.id;
			this._updateTrigger(modeId);
		}));
	}

	private _updateTrigger(modeId: string | undefined): void {
		if (!this._triggerElement) {
			return;
		}
		const mode = HITCHQUILL_MODES.find(m => m.id === modeId) ?? HITCHQUILL_MODES.find(m => m.id === 'Agent')!;
		dom.clearNode(this._triggerElement);
		dom.append(this._triggerElement, renderIcon(mode.icon));
		const labelSpan = dom.append(this._triggerElement, dom.$('span.sessions-chat-dropdown-label'));
		labelSpan.textContent = mode.label;
		this._triggerElement.ariaLabel = localize('hitchquillModePicker.triggerAriaLabel', "Pick HitchQuill mode, {0}", mode.label);
		// Colored per mode, matching the regular window's own webview chip
		// (`chat.css`'s `.mode-chip[data-mode=…]`) -- see the sessions-scoped
		// pill override in `chatWidget.css` keyed off this same attribute.
		this._triggerElement.dataset.mode = mode.id;
	}

	private _showPicker(): void {
		const anchor = this._triggerElement;
		if (!anchor || this._actionWidgetService.isVisible) {
			return;
		}
		const session = this._session.session.get();
		if (!session) {
			return;
		}
		const provider = this._sessionsProvidersService.getProvider<HitchQuillSessionsProvider>(HITCHQUILL_PROVIDER_ID);
		if (!provider) {
			return;
		}
		const currentModeId = session.mode.get()?.id ?? 'Agent';

		const actionItems: IHitchQuillModePickerItem[] = HITCHQUILL_MODES.map(mode => ({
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
				provider.setMode(session.sessionId, item.id);
			},
			onHide: () => {
				anchor.focus();
			},
		};

		this._actionWidgetService.show<{ readonly id: string }>(
			'hitchquillModePicker',
			false,
			actionItems,
			delegate,
			anchor,
			undefined,
			[],
			{
				getAriaLabel: i => i.label ?? '',
				getWidgetAriaLabel: () => localize('hitchquillModePicker.ariaLabel', "HitchQuill Mode Picker"),
			},
		);
	}
}

class HitchQuillModePickerActionViewItem extends BaseActionViewItem {
	constructor(private readonly _widget: HitchQuillModePickerWidget) {
		super(undefined, { id: '', label: '', enabled: true, class: undefined, tooltip: '', run: () => { } });
		this._register(_widget);
	}

	override render(container: HTMLElement): void {
		container.classList.add('chat-input-picker-item', 'hitchquill-mode-picker-item');
		this._widget.render(container);
	}
}

class HitchQuillModePickerContribution extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'sessions.hitchquillModePicker';

	constructor(
		@IActionViewItemService actionViewItemService: IActionViewItemService,
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super();

		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({
					id: 'sessions.hitchquill.modePicker',
					title: localize('hitchquillModePicker.actionTitle', "Mode"),
					f1: false,
					menu: {
						// In-textbox chip (`inputChipRow`), not the icon toolbar
						// Copilot also contributes to -- see `MenuId.ChatInputChips`'s
						// own doc for why this is a separate menu.
						id: MenuId.ChatInputChips,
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
			const widget = disposables.add(scopedInstantiationService.createInstance(HitchQuillModePickerWidget));
			const item = scopedInstantiationService.createInstance(HitchQuillModePickerActionViewItem, widget);
			disposables.add(item);
			return item;
		};
		this._register(actionViewItemService.register(MenuId.ChatInputChips, 'sessions.hitchquill.modePicker', factory));
	}
}

registerWorkbenchContribution2(HitchQuillModePickerContribution.ID, HitchQuillModePickerContribution, WorkbenchPhase.AfterRestored);
