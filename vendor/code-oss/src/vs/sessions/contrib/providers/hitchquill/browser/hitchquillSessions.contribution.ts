/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Disposable } from '../../../../../base/common/lifecycle.js';
import { IInstantiationService } from '../../../../../platform/instantiation/common/instantiation.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../../../workbench/common/contributions.js';
import { ISessionsProvidersService } from '../../../../services/sessions/browser/sessionsProvidersService.js';
import { HitchQuillSessionsProvider } from './hitchquillSessionsProvider.js';

/**
 * Registers {@link HitchQuillSessionsProvider}, unconditionally — unlike
 * `LocalChatSessionsProvider`/`LocalAgentHostSessionsProvider`, this is the
 * product's own primary sessions backend, not an optional/experimental
 * extra, so there is no settings gate here (mirroring how
 * `localAgentHost.contribution.ts` now hides its own Copilot/Claude/Codex
 * session types for HitchQuill builds via `product.hideBuiltInAgentHostSessionTypes`
 * rather than the other way around).
 */
class HitchQuillSessionsProviderContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'sessions.hitchquillSessionsProvider';

	constructor(
		@IInstantiationService instantiationService: IInstantiationService,
		@ISessionsProvidersService sessionsProvidersService: ISessionsProvidersService,
	) {
		super();
		const provider = this._register(instantiationService.createInstance(HitchQuillSessionsProvider));
		this._register(sessionsProvidersService.registerProvider(provider));
	}
}

registerWorkbenchContribution2(HitchQuillSessionsProviderContribution.ID, HitchQuillSessionsProviderContribution, WorkbenchPhase.AfterRestored);
