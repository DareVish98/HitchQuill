/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '../../../../../nls.js';
import { $, addDisposableListener, EventType } from '../../../../../base/browser/dom.js';
import { renderIcon } from '../../../../../base/browser/ui/iconLabel/iconLabels.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { ThemeIcon } from '../../../../../base/common/themables.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { IBrowserViewModel } from '../../common/browserView.js';
import { BrowserEditorInput } from '../../common/browserEditorInput.js';
import {
	BrowserEditor,
	BrowserEditorContribution,
	BrowserWidgetLocation,
	IBrowserEditorWidget,
} from '../browserEditor.js';

const BROWSER_WELCOME_SHORTCUTS: readonly { readonly label: string; readonly url: string; readonly icon: ThemeIcon }[] = [
	{ label: 'Google', url: 'https://www.google.com', icon: Codicon.search },
	{ label: 'Google Maps', url: 'https://www.google.com/maps', icon: Codicon.location },
	{ label: 'Wikipedia', url: 'https://www.wikipedia.org', icon: Codicon.book },
	{ label: 'GitHub', url: 'https://github.com', icon: Codicon.repo },
];

/**
 * Welcome placeholder shown in the content area when no URL is loaded; hides
 * as soon as a URL appears and reappears when it's cleared.
 */
export class BrowserWelcomeFeature extends BrowserEditorContribution {

	private readonly _container: HTMLElement;
	private readonly _widget: IBrowserEditorWidget;

	constructor(
		editor: BrowserEditor,
	) {
		super(editor);

		this._container = $('.browser-welcome-container');
		const content = $('.browser-welcome-content');

		const iconContainer = $('.browser-welcome-icon');
		iconContainer.appendChild(renderIcon(Codicon.globe));
		content.appendChild(iconContainer);

		const title = $('.browser-welcome-title');
		title.textContent = localize('browser.welcomeTitle', "Browser");
		content.appendChild(title);

		// HitchQuill: shortcut tiles on the blank page, so a new tab starts somewhere
		// useful instead of an empty box. Each one just navigates this tab.
		const shortcuts = $('.browser-welcome-shortcuts');
		for (const shortcut of BROWSER_WELCOME_SHORTCUTS) {
			const tile = $('button.browser-welcome-shortcut') as HTMLButtonElement;
			tile.type = 'button';
			tile.title = shortcut.url;
			const icon = $('.browser-welcome-shortcut-icon');
			icon.appendChild(renderIcon(shortcut.icon));
			tile.appendChild(icon);
			const label = $('.browser-welcome-shortcut-label');
			label.textContent = shortcut.label;
			tile.appendChild(label);
			this._register(addDisposableListener(tile, EventType.CLICK, () => {
				const input = this.editor.input;
				if (input instanceof BrowserEditorInput) {
					input.navigate(shortcut.url);
				}
			}));
			shortcuts.appendChild(tile);
		}
		content.appendChild(shortcuts);

		this._container.appendChild(content);

		this._widget = { location: BrowserWidgetLocation.ContentArea, element: this._container, order: 50 };
	}

	override get widgets(): readonly IBrowserEditorWidget[] {
		return [this._widget];
	}

	override prerenderInput(input: BrowserEditorInput): void {
		this._setVisible(!input.url);
	}

	protected override onModelAttached(model: IBrowserViewModel, store: DisposableStore): void {
		this._setVisible(!model.url);
		store.add(model.onDidNavigate(event => this._setVisible(!event.url)));
	}

	override onModelDetached(): void {
		this._setVisible(true);
	}

	private _setVisible(visible: boolean): void {
		this._container.style.display = visible ? '' : 'none';
	}
}

BrowserEditor.registerContribution(BrowserWelcomeFeature);
