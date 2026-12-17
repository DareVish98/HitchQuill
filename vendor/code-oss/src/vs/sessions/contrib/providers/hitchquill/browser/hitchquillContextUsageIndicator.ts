/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../../base/browser/dom.js';
import { renderIcon } from '../../../../../base/browser/ui/iconLabel/iconLabels.js';
import { BaseActionViewItem, IActionViewItemOptions } from '../../../../../base/browser/ui/actionbar/actionViewItems.js';
import { IAction } from '../../../../../base/common/actions.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { Disposable, DisposableStore } from '../../../../../base/common/lifecycle.js';
import { formatTokenCount } from '../../../../../base/common/numbers.js';
import { autorun } from '../../../../../base/common/observable.js';
import { localize } from '../../../../../nls.js';
import { IHoverService } from '../../../../../platform/hover/browser/hover.js';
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
 * Read-only composer indicator showing the daemon's own context-usage
 * percentage for the active HitchQuill session (`context/limits/get` --
 * `apps/agent-daemon/src/context-limits.ts`'s `resolveContextLimits`/
 * `contextUsage`, the exact figure the regular window's own context-usage
 * meter reads and that compaction itself is driven by). The daemon already
 * runs compaction transparently for every surface once this threshold is
 * hit (`session-store.ts`) -- there was previously no visibility into that
 * in the Agents window at all, so a turn's context could silently near (or
 * trigger) compaction with no indication. Deliberately just a label, not a
 * dropdown: there's nothing to *pick* here, only something to *see*.
 */
class HitchQuillContextUsageWidget extends Disposable {

	private _element: HTMLElement | undefined;
	private _labelElement: HTMLElement | undefined;

	constructor(
		@ISessionContext private readonly _session: ISessionContext,
		@ISessionsProvidersService private readonly _sessionsProvidersService: ISessionsProvidersService,
		@IHoverService private readonly _hoverService: IHoverService,
	) {
		super();
	}

	render(container: HTMLElement): void {
		const slot = dom.append(container, dom.$('.sessions-chat-picker-slot'));
		const el = dom.append(slot, dom.$('span.action-label.hitchquill-context-usage-indicator'));
		el.style.cursor = 'default';
		this._element = el;
		this._labelElement = dom.append(el, dom.$('span.sessions-chat-dropdown-label'));

		this._register(this._hoverService.setupDelayedHover(el, () => ({
			content: localize('hitchquillContextUsageIndicator.hover', "Estimated context window used by this session. The daemon compacts older history automatically as this approaches 100%."),
		})));

		this._register(autorun(reader => {
			const session = this._session.session.read(reader);
			const provider = this._sessionsProvidersService.getProvider<HitchQuillSessionsProvider>(HITCHQUILL_PROVIDER_ID);
			if (!session || !provider) {
				this._setVisible(false);
				return;
			}
			const usage = provider.getContextUsage(session.sessionId);
			if (!usage) {
				this._setVisible(false);
				provider.requestContextUsageRefresh(session.sessionId);
				return;
			}
			this._setVisible(true);
			this._render(usage.percent, usage.willCompact, provider.getLastTurnUsage(session.sessionId));
		}));

		const provider = this._sessionsProvidersService.getProvider<HitchQuillSessionsProvider>(HITCHQUILL_PROVIDER_ID);
		if (provider) {
			this._register(provider.onDidChangeContextUsage(changedSessionId => {
				const session = this._session.session.get();
				if (session?.sessionId !== changedSessionId) {
					return;
				}
				const usage = provider.getContextUsage(changedSessionId);
				if (usage) {
					this._setVisible(true);
					this._render(usage.percent, usage.willCompact, provider.getLastTurnUsage(changedSessionId));
				}
			}));
		}
	}

	private _setVisible(visible: boolean): void {
		if (this._element) {
			this._element.style.display = visible ? '' : 'none';
		}
	}

	private _render(percent: number, willCompact: boolean, lastTurnUsage: { readonly inputTokens: number; readonly outputTokens: number } | undefined): void {
		if (!this._labelElement || !this._element) {
			return;
		}
		dom.clearNode(this._element);
		dom.append(this._element, renderIcon(willCompact ? Codicon.warning : Codicon.circleLargeFilled));
		this._labelElement = dom.append(this._element, dom.$('span.sessions-chat-dropdown-label'));
		// `lastTurnUsage` is the daemon's own token count for the turn that
		// most recently completed (`AgentEvent`'s `done.usage` --
		// `packages/protocol/src/index.ts`), not a running session total --
		// same distinction the regular window's own per-response usage line
		// draws (`chat.js`). Not always present (e.g. an instant/cached
		// response), so the label degrades gracefully to just the percent.
		this._labelElement.textContent = lastTurnUsage
			? localize('hitchquillContextUsageIndicator.labelWithTurn', "{0}% context (↑{1} ↓{2})", percent, formatTokenCount(lastTurnUsage.inputTokens), formatTokenCount(lastTurnUsage.outputTokens))
			: localize('hitchquillContextUsageIndicator.label', "{0}% context", percent);
	}
}

class HitchQuillContextUsageActionViewItem extends BaseActionViewItem {
	constructor(private readonly _widget: HitchQuillContextUsageWidget) {
		super(undefined, { id: '', label: '', enabled: true, class: undefined, tooltip: '', run: () => { } });
		this._register(_widget);
	}

	override render(container: HTMLElement): void {
		container.classList.add('chat-input-picker-item', 'hitchquill-context-usage-item');
		this._widget.render(container);
	}
}

class HitchQuillContextUsageIndicatorContribution extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'sessions.hitchquillContextUsageIndicator';

	constructor(
		@IActionViewItemService actionViewItemService: IActionViewItemService,
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super();

		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({
					id: 'sessions.hitchquill.contextUsageIndicator',
					title: localize('hitchquillContextUsageIndicator.actionTitle', "Context Usage"),
					f1: false,
					menu: {
						id: MenuId.ChatInput,
						group: 'navigation',
						// A high order pushes this to the far right of the
						// toolbar (past every picker chip), matching where
						// the regular window's own context meter sits.
						order: 1000,
						when: ContextKeyExpr.and(IsActiveSessionHitchQuill, IsSessionsWindowContext),
					},
				});
			}
			override async run(): Promise<void> { /* informational only */ }
		}));

		const factory = (_action: IAction, _options: IActionViewItemOptions, scopedInstantiationService: IInstantiationService) => {
			const disposables = new DisposableStore();
			const widget = disposables.add(scopedInstantiationService.createInstance(HitchQuillContextUsageWidget));
			const item = scopedInstantiationService.createInstance(HitchQuillContextUsageActionViewItem, widget);
			disposables.add(item);
			return item;
		};
		this._register(actionViewItemService.register(MenuId.ChatInput, 'sessions.hitchquill.contextUsageIndicator', factory));
	}
}

registerWorkbenchContribution2(HitchQuillContextUsageIndicatorContribution.ID, HitchQuillContextUsageIndicatorContribution, WorkbenchPhase.AfterRestored);
