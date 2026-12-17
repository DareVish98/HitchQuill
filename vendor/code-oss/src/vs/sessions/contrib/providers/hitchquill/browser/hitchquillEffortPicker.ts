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
import { Disposable, DisposableStore, MutableDisposable } from '../../../../../base/common/lifecycle.js';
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
import { IChatWidgetService } from '../../../../../workbench/contrib/chat/browser/chat.js';
import { SessionProviderIdContext } from '../../../../common/contextkeys.js';
import { ISessionsProvidersService } from '../../../../services/sessions/browser/sessionsProvidersService.js';
import { ISessionContext } from '../../../../services/sessions/browser/sessionContext.js';
import { HITCHQUILL_PROVIDER_ID, HitchQuillSessionsProvider } from './hitchquillSessionsProvider.js';

const IsActiveSessionHitchQuill = ContextKeyExpr.equals(SessionProviderIdContext.key, HITCHQUILL_PROVIDER_ID);

/** The vendor id `languageModelProvider.ts` (extension host) registers HitchQuill's models under -- duplicated here since core can't import that extension source. */
const HITCHQUILL_MODEL_VENDOR_ID = 'hitchquill';

const HITCHQUILL_EFFORTS: ReadonlyArray<{ readonly id: string; readonly label: string }> = [
	{ id: 'none', label: localize('hitchquillEffortPicker.effort.default', "Default") },
	{ id: 'low', label: localize('hitchquillEffortPicker.effort.low', "Low") },
	{ id: 'medium', label: localize('hitchquillEffortPicker.effort.medium', "Medium") },
	{ id: 'high', label: localize('hitchquillEffortPicker.effort.high', "High") },
	{ id: 'xhigh', label: localize('hitchquillEffortPicker.effort.xhigh', "Extra High") },
	{ id: 'max', label: localize('hitchquillEffortPicker.effort.max', "Maximum") },
];

/**
 * Composer chip for a HitchQuill session's reasoning-effort level. Same shape as
 * `hitchquillModePicker.ts`'s mode chip, but effort isn't exposed as an
 * `ISession`-level observable (nothing outside this widget needs to read it)
 * -- it's plain per-session state on `HitchQuillSessionsProvider`
 * (`getEffort`/`setEffort`), so this widget owns its own display state
 * rather than `autorun`-ing against a shared observable. Deliberately
 * always shown rather than hidden for models that don't use it: the daemon
 * already ignores the value server-side for those models
 * (`modelSupportsReasoningEffort` in `apps/agent-daemon/src/provider.ts`),
 * so there's no correctness reason to gate visibility on the currently
 * selected model here too.
 */
class HitchQuillEffortPickerWidget extends Disposable {

	private _triggerElement: HTMLElement | undefined;
	private _sessionId: string | undefined;

	private _slotElement: HTMLElement | undefined;

	/**
	 * `getWidgetBySessionResource` is a plain imperative lookup, not an
	 * observable -- it returns `undefined` whenever this session's
	 * `ChatWidget` hasn't attached a matching view model yet (e.g. the
	 * common case where this picker renders before the session's own chat
	 * widget has finished loading). Nothing about that widget appearing
	 * later would otherwise re-run the `autorun` below (its dependency on
	 * `selectedLanguageModel` is only ever established once a widget is
	 * *already* found, since `widget?.input...read(reader)` short-circuits
	 * when `widget` is undefined) -- this chip stayed permanently hidden
	 * for a model that does support reasoning effort. Re-running `_refresh`
	 * on every new widget, and on the found widget's own view-model
	 * changes, closes that gap without needing the lookup itself to be
	 * observable.
	 */
	private readonly _widgetViewModelListener = this._register(new MutableDisposable());

	constructor(
		@ISessionContext private readonly _session: ISessionContext,
		@IActionWidgetService private readonly _actionWidgetService: IActionWidgetService,
		@ISessionsProvidersService private readonly _sessionsProvidersService: ISessionsProvidersService,
		@IChatWidgetService private readonly _chatWidgetService: IChatWidgetService,
	) {
		super();
	}

	render(container: HTMLElement): void {
		// `.sessions-chat-picker-slot` gives the trigger the same chip look
		// (padding, rounded corners, hover background) as the sibling
		// model/mode pickers in this toolbar -- see `hitchquillModePicker.ts`'s
		// identical comment.
		const slot = dom.append(container, dom.$('.sessions-chat-picker-slot'));
		this._slotElement = slot;
		const trigger = dom.append(slot, dom.$('a.action-label.hitchquill-effort-picker'));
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

		const provider = this._sessionsProvidersService.getProvider<HitchQuillSessionsProvider>(HITCHQUILL_PROVIDER_ID);
		if (provider) {
			this._register(provider.onDidChangeModels(() => this._refresh()));
		}

		// See `_widgetViewModelListener`'s doc: a widget for this session may
		// not exist (or may not have attached its view model) yet when this
		// first runs, and nothing else would prompt a retry once it does.
		this._register(this._chatWidgetService.onDidAddWidget(() => this._refresh()));

		this._register(autorun(reader => {
			const session = this._session.session.read(reader);
			this._sessionId = session?.sessionId;
			const chatResource = session && provider ? provider.getChatResource(session.sessionId) : undefined;
			const widget = chatResource ? this._chatWidgetService.getWidgetBySessionResource(chatResource) : undefined;
			this._widgetViewModelListener.value = widget?.onDidChangeViewModel(() => this._refresh());
			// `selectedLanguageModel` is itself observable -- read it inside
			// this same autorun so switching models re-runs this without a
			// separate listener.
			widget?.input.selectedLanguageModel.read(reader);
			this._refresh();
		}));
	}

	/**
	 * Only shown when the currently selected model is one of HitchQuill's own
	 * (vendor `hitchquill`) and the daemon reports it supports reasoning effort
	 * (`modelSupportsReasoningEffort` in `apps/agent-daemon/src/provider.ts`)
	 * -- e.g. hidden for Claude Opus, shown for a GPT-5 reasoning model.
	 * Previously always shown regardless of model; harmless server-side
	 * (the daemon already ignores the value for models that don't use it)
	 * but confusing UI for a control that visibly does nothing.
	 */
	private _refresh(): void {
		const session = this._session.session.get();
		const provider = this._sessionsProvidersService.getProvider<HitchQuillSessionsProvider>(HITCHQUILL_PROVIDER_ID);
		if (!session || !provider) {
			this._setVisible(false);
			return;
		}
		const chatResource = provider.getChatResource(session.sessionId);
		const widget = chatResource ? this._chatWidgetService.getWidgetBySessionResource(chatResource) : undefined;
		const model = widget?.input.selectedLanguageModel.get();
		const repoRoot = provider.getRepoRoot(session.sessionId);
		if (!model || model.metadata.vendor !== HITCHQUILL_MODEL_VENDOR_ID || !repoRoot) {
			this._setVisible(false);
			return;
		}
		const supported = provider.modelSupportsReasoningEffort(repoRoot, model.metadata.id);
		if (!supported) {
			this._setVisible(false);
			return;
		}
		this._setVisible(true);
		this._updateTrigger(provider.getEffort(session.sessionId) ?? 'none');
	}

	private _setVisible(visible: boolean): void {
		if (this._slotElement) {
			this._slotElement.style.display = visible ? '' : 'none';
		}
	}

	private _updateTrigger(effortId: string): void {
		if (!this._triggerElement) {
			return;
		}
		const effort = HITCHQUILL_EFFORTS.find(e => e.id === effortId) ?? HITCHQUILL_EFFORTS[0];
		dom.clearNode(this._triggerElement);
		dom.append(this._triggerElement, renderIcon(Codicon.pulse));
		const labelSpan = dom.append(this._triggerElement, dom.$('span.sessions-chat-dropdown-label'));
		labelSpan.textContent = effort.label;
		this._triggerElement.ariaLabel = localize('hitchquillEffortPicker.triggerAriaLabel', "Pick reasoning effort, {0}", effort.label);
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
		const currentEffortId = provider.getEffort(sessionId) ?? 'none';

		const chatResource = provider.getChatResource(sessionId);
		const widget = chatResource ? this._chatWidgetService.getWidgetBySessionResource(chatResource) : undefined;
		const modelId = widget?.input.selectedLanguageModel.get()?.metadata.id;
		const repoRoot = provider.getRepoRoot(sessionId);
		const supportedLevels = modelId && repoRoot ? provider.getModelReasoningEffortLevels(repoRoot, modelId) : [];
		const actionItems: IActionListItem<{ readonly id: string }>[] = HITCHQUILL_EFFORTS.filter(effort => effort.id === 'none' || supportedLevels.length === 0 || supportedLevels.includes(effort.id)).map(effort => ({
			kind: ActionListItemKind.Action,
			label: effort.label,
			group: { title: '', icon: Codicon.pulse },
			item: { id: effort.id },
		}));

		const delegate: IActionListDelegate<{ readonly id: string }> = {
			onSelect: item => {
				this._actionWidgetService.hide();
				if (item.id === currentEffortId) {
					return;
				}
				provider.setEffort(sessionId, item.id);
				this._updateTrigger(item.id);
			},
			onHide: () => {
				anchor.focus();
			},
		};

		this._actionWidgetService.show<{ readonly id: string }>(
			'hitchquillEffortPicker',
			false,
			actionItems,
			delegate,
			anchor,
			undefined,
			[],
			{
				getAriaLabel: i => i.label ?? '',
				getWidgetAriaLabel: () => localize('hitchquillEffortPicker.ariaLabel', "Reasoning Effort Picker"),
			},
		);
	}
}

class HitchQuillEffortPickerActionViewItem extends BaseActionViewItem {
	constructor(private readonly _widget: HitchQuillEffortPickerWidget) {
		super(undefined, { id: '', label: '', enabled: true, class: undefined, tooltip: '', run: () => { } });
		this._register(_widget);
	}

	override render(container: HTMLElement): void {
		container.classList.add('chat-input-picker-item', 'hitchquill-effort-picker-item');
		this._widget.render(container);
	}
}

class HitchQuillEffortPickerContribution extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'sessions.hitchquillEffortPicker';

	constructor(
		@IActionViewItemService actionViewItemService: IActionViewItemService,
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super();

		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({
					id: 'sessions.hitchquill.effortPicker',
					title: localize('hitchquillEffortPicker.actionTitle', "Reasoning Effort"),
					f1: false,
					menu: {
						id: MenuId.ChatInput,
						group: 'navigation',
						// Right after core's own model picker (`OpenModelPickerAction`,
						// order: 3, chatExecuteActions.ts) so effort reads as a
						// property of the selected model, not an unrelated toggle.
						order: 3.5,
						when: ContextKeyExpr.and(IsActiveSessionHitchQuill, IsSessionsWindowContext),
					},
				});
			}
			override async run(): Promise<void> { /* handled by action view item */ }
		}));

		const factory = (_action: IAction, _options: IActionViewItemOptions, scopedInstantiationService: IInstantiationService) => {
			const disposables = new DisposableStore();
			const widget = disposables.add(scopedInstantiationService.createInstance(HitchQuillEffortPickerWidget));
			const item = scopedInstantiationService.createInstance(HitchQuillEffortPickerActionViewItem, widget);
			disposables.add(item);
			return item;
		};
		this._register(actionViewItemService.register(MenuId.ChatInput, 'sessions.hitchquill.effortPicker', factory));
	}
}

registerWorkbenchContribution2(HitchQuillEffortPickerContribution.ID, HitchQuillEffortPickerContribution, WorkbenchPhase.AfterRestored);
