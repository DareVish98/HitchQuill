/*---------------------------------------------------------------------------------------------
 *  Copyright (c) HitchQuill contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/hitchquillShell.css';
import { $, addDisposableListener, append, EventType, getActiveWindow, reset } from '../../../../base/browser/dom.js';
import { closeHitchQuillMenu, type HitchQuillAttachOp, type IHitchQuillAttachArgs, type IHitchQuillAttachment, type IHitchQuillFormRequest, type IHitchQuillMenuRequest, type IHitchQuillProfile, type IHitchQuillPromptRequest, openHitchQuillProfile, showHitchQuillForm, showHitchQuillMenu, showHitchQuillPrompt } from './hitchquillMenuView.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { type IRenderedMarkdown, renderMarkdown } from '../../../../base/browser/markdownRenderer.js';
import { MarkdownString } from '../../../../base/common/htmlContent.js';
import { isMacintosh } from '../../../../base/common/platform.js';
import { localize } from '../../../../nls.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService, ConfigurationTarget } from '../../../../platform/configuration/common/configuration.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { ColorScheme } from '../../../../platform/theme/common/theme.js';
import { NotificationService } from '../../../services/notification/common/notificationService.js';
import { NotificationChangeType } from '../../../common/notifications.js';
import { NotificationsCenterVisibleContext } from '../../../common/contextkeys.js';

/**
 * HitchQuill's app shell: the business view's top bar. It names the screens
 * (Headquarters, Workspace, Library and, for admins, Admin), and carries search,
 * the theme switch, notifications and the account menu.
 *
 * The bar draws; the extension decides. A screen button runs
 * `hitchquill.shell.navigate` with the screen's id, and the extension says which
 * screen is showing (and whether the person is an admin) through context keys,
 * so the core never needs to know how a screen is built.
 */

export const HITCHQUILL_SHELL_HEIGHT = 64;

/** Context keys the extension sets. */
export const enum HitchQuillShellContext {
	/** The screen now showing: headquarters, workspace, orchestrations, scheduled, library or admin. */
	Route = 'hitchquill.shell.route',
	/** Whether the person is an admin (the Admin screen is shown only then). */
	Admin = 'hitchquill.shell.admin',
	/** How many things are waiting on the person (drawn on Headquarters). */
	Attention = 'hitchquill.shell.attention',
	/** The person's initials, for the account button. */
	Initials = 'hitchquill.shell.initials',
	/** Whether there is a screen or chat to go back, or forward, to. */
	CanBack = 'hitchquill.shell.canBack',
	CanForward = 'hitchquill.shell.canForward',
}

export const HITCHQUILL_SHELL_NAVIGATE = 'hitchquill.shell.navigate';
const HITCHQUILL_SHELL_ACCOUNT = 'hitchquill.shell.account';
/** What the profile menu shows, and running one of its rows (the extension's list). */
const HITCHQUILL_SHELL_ACCOUNT_MENU = 'hitchquill.shell.accountMenu';
const HITCHQUILL_SHELL_ACCOUNT_RUN = 'hitchquill.shell.accountRun';

/**
 * Every "pick one" question the extension asks (dialogs.ts showQuickPick)
 * opens as a menu over the window, never a form with Filter and Select. It
 * resolves with the row chosen, the rows ticked, or undefined.
 */
CommandsRegistry.registerCommand('_hitchquill.menu.show', (_accessor, request: IHitchQuillMenuRequest) => {
	if (!request || !Array.isArray(request.items)) {
		return undefined;
	}
	const doc = getActiveWindow().document;
	const host = (doc.querySelector('.monaco-workbench') as HTMLElement | null) ?? doc.body;
	return showHitchQuillMenu(host, request);
});
CommandsRegistry.registerCommand('_hitchquill.menu.close', () => closeHitchQuillMenu());
/** A question that asks for a word or a button press, over the window too. */
CommandsRegistry.registerCommand('_hitchquill.prompt.show', (_accessor, request: IHitchQuillPromptRequest) => {
	if (!request || (request.kind !== 'input' && request.kind !== 'choice') || typeof request.title !== 'string') {
		return undefined;
	}
	const doc = getActiveWindow().document;
	const host = (doc.querySelector('.monaco-workbench') as HTMLElement | null) ?? doc.body;
	return showHitchQuillPrompt(host, request);
});

/** The extension's command that answers a form's attachment changes (dialogs.ts). */
const HITCHQUILL_FORM_ATTACH = 'hitchquill._formAttach';

CommandsRegistry.registerCommand('_hitchquill.form.show', (accessor, request: IHitchQuillFormRequest) => {
	if (!request || typeof request.title !== 'string' || !Array.isArray(request.fields)) {
		return undefined;
	}
	const commands = accessor.get(ICommandService);
	const doc = getActiveWindow().document;
	const host = (doc.querySelector('.monaco-workbench') as HTMLElement | null) ?? doc.body;
	const formId = request.formId;
	// Each preview replaces the last, so a render no longer on screen is let go.
	let rendered: IRenderedMarkdown[] = [];
	const release = (all: boolean) => {
		rendered = rendered.filter(view => {
			if (all || !view.element.isConnected) {
				view.dispose();
				return false;
			}
			return true;
		});
	};
	return showHitchQuillForm(host, request, {
		// The workbench's own renderer: sanitised, and no script or link runs.
		renderMarkdown: (text, target) => {
			// Once this pass is on screen, the one it replaced is not.
			queueMicrotask(() => release(false));
			const view = renderMarkdown(new MarkdownString(text, { supportThemeIcons: false, supportHtml: false }), {
				// A preview: links do nothing, and no picture is fetched (only
				// ones written into the text, as data, are drawn).
				actionHandler: () => undefined,
				transformUri: (href, kind) => kind === 'image' && !href.startsWith('data:') ? '' : href,
				sanitizerConfig: { remoteImageIsAllowed: () => false },
			});
			rendered.push(view);
			target.replaceChildren(view.element);
		},
		...(formId ? {
			attach: (op: HitchQuillAttachOp, args?: IHitchQuillAttachArgs) =>
				commands.executeCommand<readonly IHitchQuillAttachment[]>(HITCHQUILL_FORM_ATTACH, { formId, op, ...args }),
		} : {}),
	}).finally(() => release(true));
});

/** ⌘K: screens, chats, Library sections, then files and commands (the extension's list). */
const HITCHQUILL_SHELL_SEARCH = 'hitchquill.shell.search';

interface IShellTab {
	readonly id: string;
	readonly label: string;
	readonly icon: string;
	readonly adminOnly?: boolean;
}

const TABS: readonly IShellTab[] = [
	{ id: 'headquarters', label: localize('hq.headquarters', "Headquarters"), icon: 'home' },
	{ id: 'workspace', label: localize('hq.workspace', "Workspace"), icon: 'chat' },
	{ id: 'orchestrations', label: localize('hq.orchestrations', "Orchestrations"), icon: 'orchestration' },
	{ id: 'scheduled', label: localize('hq.scheduled', "Scheduled"), icon: 'clock' },
	{ id: 'library', label: localize('hq.library', "Library"), icon: 'library' },
	{ id: 'admin', label: localize('hq.admin', "Admin"), icon: 'sliders', adminOnly: true },
];

const KEYS = new Set<string>([
	HitchQuillShellContext.Route,
	HitchQuillShellContext.Admin,
	HitchQuillShellContext.Attention,
	HitchQuillShellContext.Initials,
	HitchQuillShellContext.CanBack,
	HitchQuillShellContext.CanForward,
	NotificationsCenterVisibleContext.key,
]);

const SVG = 'http://www.w3.org/2000/svg';

/** The HitchQuill wordmark: the house, the quill-eyed Q (two ember eyes) and the name. */
const WORDMARK: ReadonlyArray<{ d: string; at?: string; accent?: boolean }> = [
	{ d: 'M8 75L69 31V91H113V31L174 75V175H120V128H62V175H8Z' },
	{ d: 'M264 168A81 81 0 1 1 295 144L311 184Z M235 140A45 45 0 1 0 235 50A45 45 0 1 0 235 140Z' },
	{ d: 'M212 86a7 7 0 0 1 14 0v16a7 7 0 0 1-14 0Z M244 86a7 7 0 0 1 14 0v16a7 7 0 0 1-14 0Z', accent: true },
	{ at: '384 49', d: 'M0 0H24V38H61V0H85V100H61V60H24V100H0Z' },
	{ at: '482 49', d: 'M0 0H23V19H0Z M0 27H23V100H0Z' },
	{ at: '513 49', d: 'M11 8H34V27H51V46H34V73Q34 81 43 81H51V100H38Q11 100 11 75V46H0V27H11Z' },
	{ at: '569 49', d: 'M75 55H52C50 48 45 45 38 45C28 45 22 53 22 63.5S28 82 38 82C45 82 50 79 52 72H75C72 90 58 102 38 102C16 102 0 86 0 63.5S16 25 38 25C58 25 72 37 75 55Z' },
	{ at: '654 49', d: 'M0 0H23V36C28 29 36 25 45 25C62 25 72 37 72 56V100H49V60C49 50 45 45 37 45C28 45 23 51 23 61V100H0Z' },
	{ at: '735 49', d: 'M53 -2C83 -2 106 20 106 50C106 64 101 75 93 84L112 104H81L74 98C68 101 61 102 53 102C23 102 0 80 0 50S23 -2 53 -2Z M53 20C36 20 24 33 24 50S36 80 53 80Q56 80 59 79L44 63H73L77 67Q82 60 82 50C82 33 70 20 53 20Z' },
	{ at: '853 49', d: 'M0 27H23V67C23 77 27 82 35 82C44 82 49 76 49 66V27H72V100H49V91C44 98 36 102 27 102C10 102 0 90 0 71Z' },
	{ at: '938 49', d: 'M0 0H23V19H0Z M0 27H23V100H0Z' },
	{ at: '974 49', d: 'M0 0H23V100H0Z' },
	{ at: '1010 49', d: 'M0 0H23V100H0Z' },
];

/** 16px line icons, drawn with the current text colour. */
const ICONS: Record<string, readonly string[]> = {
	back: ['M10 3 5 8l5 5'],
	forward: ['M6 3l5 5-5 5'],
	search: ['M7 12.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11Z', 'M11 11l3.5 3.5'],
	sun: ['M8 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z', 'M8 1v1.5M8 13.5V15M1 8h1.5M13.5 8H15M3 3l1 1M12 12l1 1M3 13l1-1M12 4l1-1'],
	moon: ['M13.5 9.5A5.5 5.5 0 0 1 6.5 2.5a5.5 5.5 0 1 0 7 7Z'],
	bell: ['M4 11V7a4 4 0 0 1 8 0v4l1.5 1.5h-11Z', 'M6.5 14a1.5 1.5 0 0 0 3 0'],
	home: ['M2.5 7.5 8 3l5.5 4.5', 'M4 6.5V13h8V6.5', 'M6.75 13v-3.5h2.5V13'],
	chat: ['M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2Z'],
	orchestration: ['M6.5 3.5a1.5 1.5 0 1 0 3.0 0a1.5 1.5 0 1 0 -3.0 0', 'M2.0 12a1.5 1.5 0 1 0 3.0 0a1.5 1.5 0 1 0 -3.0 0', 'M6.5 12a1.5 1.5 0 1 0 3.0 0a1.5 1.5 0 1 0 -3.0 0', 'M11.0 12a1.5 1.5 0 1 0 3.0 0a1.5 1.5 0 1 0 -3.0 0', 'M8 5v5.5M8 7.5 3.5 10.5M8 7.5l4.5 3'],
	clock: ['M2.5 8a5.5 5.5 0 1 0 11.0 0a5.5 5.5 0 1 0 -11.0 0', 'M8 5v3.2l2 1.3'],
	library: ['M3 2.5v11M6 2.5v11M9 3l3.5 10'],
	sliders: ['M2.5 4h11M2.5 8h11M2.5 12h11', 'M4.5 4a1.5 1.5 0 1 0 3.0 0a1.5 1.5 0 1 0 -3.0 0', 'M8.5 8a1.5 1.5 0 1 0 3.0 0a1.5 1.5 0 1 0 -3.0 0', 'M3.5 12a1.5 1.5 0 1 0 3.0 0a1.5 1.5 0 1 0 -3.0 0'],
};

function svg(tag: string, attributes: Record<string, string>): SVGElement {
	const element = document.createElementNS(SVG, tag);
	for (const [name, value] of Object.entries(attributes)) {
		element.setAttribute(name, value);
	}
	return element;
}

function icon(name: string): SVGElement {
	const root = svg('svg', { viewBox: '0 0 16 16', class: 'hq-shell-icon', 'aria-hidden': 'true' });
	for (const d of ICONS[name] ?? []) {
		root.appendChild(svg('path', { d }));
	}
	return root;
}

function wordmark(): SVGElement {
	const root = svg('svg', { viewBox: '0 0 1042 198', class: 'hq-shell-wordmark', 'aria-hidden': 'true' });
	for (const part of WORDMARK) {
		const path = svg('path', { d: part.d, 'fill-rule': 'evenodd', class: part.accent ? 'hq-shell-wordmark-accent' : '' });
		if (part.at) {
			path.setAttribute('transform', `translate(${part.at})`);
		}
		root.appendChild(path);
	}
	return root;
}

export class HitchQuillShellBar extends Disposable {

	readonly element: HTMLElement;

	private readonly tabsElement: HTMLElement;
	private readonly backButton: HTMLButtonElement;
	private readonly forwardButton: HTMLButtonElement;
	private readonly themeButton: HTMLButtonElement;
	private readonly bellButton: HTMLButtonElement;
	private readonly accountButton: HTMLButtonElement;
	private unread = 0;
	/** Closes the open profile menu. */
	private profileClose: (() => void) | undefined;

	constructor(
		@ICommandService private readonly commandService: ICommandService,
		@IContextKeyService private readonly contextKeyService: IContextKeyService,
		@INotificationService notificationService: INotificationService,
		@IThemeService private readonly themeService: IThemeService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
	) {
		super();

		this.element = $('div.hq-shell');

		const brand = append(this.element, $('button.hq-shell-brand', { type: 'button', title: localize('hq.home', "Headquarters") })) as HTMLButtonElement;
		brand.setAttribute('aria-label', localize('hq.homeLabel', "HitchQuill: go to Headquarters"));
		brand.appendChild(wordmark());
		this.onClick(brand, () => this.navigate('headquarters'));

		// Back and forward between the screens and chats, like a browser.
		const history = append(this.element, $('div.hq-shell-history'));
		this.backButton = append(history, $('button.hq-shell-icon-button.hq-shell-nav', { type: 'button' })) as HTMLButtonElement;
		this.backButton.appendChild(icon('back'));
		this.backButton.title = localize('hq.back', "Back ({0})", isMacintosh ? '\u2318[' : 'Alt+Left');
		this.backButton.setAttribute('aria-label', localize('hq.backLabel', "Back"));
		this.onClick(this.backButton, () => this.commandService.executeCommand('hitchquill.shell.back'));
		this.forwardButton = append(history, $('button.hq-shell-icon-button.hq-shell-nav', { type: 'button' })) as HTMLButtonElement;
		this.forwardButton.appendChild(icon('forward'));
		this.forwardButton.title = localize('hq.forward', "Forward ({0})", isMacintosh ? '\u2318]' : 'Alt+Right');
		this.forwardButton.setAttribute('aria-label', localize('hq.forwardLabel', "Forward"));
		this.onClick(this.forwardButton, () => this.commandService.executeCommand('hitchquill.shell.forward'));

		this.tabsElement = append(this.element, $('nav.hq-shell-tabs'));
		this.tabsElement.setAttribute('aria-label', localize('hq.screens', "Screens"));

		append(this.element, $('div.hq-shell-spacer'));

		const search = append(this.element, $('button.hq-shell-search', { type: 'button' })) as HTMLButtonElement;
		search.setAttribute('aria-label', localize('hq.searchLabel', "Search chats, screens, Library and commands"));
		search.appendChild(icon('search'));
		append(search, $('span.hq-shell-search-label')).textContent = localize('hq.search', "Search");
		append(search, $('kbd')).textContent = isMacintosh ? '\u2318 K' : 'Ctrl K';
		this.onClick(search, () => this.commandService.executeCommand(HITCHQUILL_SHELL_SEARCH));

		this.themeButton = append(this.element, $('button.hq-shell-icon-button', { type: 'button' })) as HTMLButtonElement;
		this.onClick(this.themeButton, () => this.commandService.executeCommand('workbench.action.toggleLightDarkThemes'));

		this.bellButton = append(this.element, $('button.hq-shell-icon-button', { type: 'button' })) as HTMLButtonElement;
		this.bellButton.appendChild(icon('bell'));
		this.onClick(this.bellButton, () => this.commandService.executeCommand('notifications.toggleList'));

		this.accountButton = append(this.element, $('button.hq-shell-account', { type: 'button' })) as HTMLButtonElement;
		this.accountButton.title = localize('hq.account', "Account, preferences and the developer view");
		this.accountButton.setAttribute('aria-haspopup', 'menu');
		this.accountButton.setAttribute('aria-expanded', 'false');
		this.onClick(this.accountButton, () => this.toggleProfileMenu());

		// A dot on the bell for notifications that arrived since the list was last opened.
		if (notificationService instanceof NotificationService) {
			this._register(notificationService.model.onDidChangeNotification(e => {
				if (e.kind === NotificationChangeType.ADD && !this.contextKeyService.getContextKeyValue<boolean>(NotificationsCenterVisibleContext.key)) {
					this.unread++;
					this.renderBell();
				}
			}));
		}

		this._register(this.contextKeyService.onDidChangeContext(e => {
			if (e.affectsSome(KEYS)) {
				if (this.contextKeyService.getContextKeyValue<boolean>(NotificationsCenterVisibleContext.key)) {
					this.unread = 0;
				}
				this.render();
			}
		}));
		this._register(this.themeService.onDidColorThemeChange(() => this.renderTheme()));

		this.render();
	}

	private async toggleProfileMenu(): Promise<void> {
		if (this.profileClose) {
			this.closeProfileMenu();
			return;
		}
		let menu: IHitchQuillProfile | undefined;
		try {
			menu = await this.commandService.executeCommand<IHitchQuillProfile>(HITCHQUILL_SHELL_ACCOUNT_MENU);
		} catch {
			menu = undefined;
		}
		if (!menu || !Array.isArray(menu.items)) {
			// The extension is not ready yet: its own list, as before.
			this.commandService.executeCommand(HITCHQUILL_SHELL_ACCOUNT);
			return;
		}
		this.openProfileMenu(menu);
	}

	/** The dropdown under the account button (hitchquillMenuView.ts). */
	private openProfileMenu(model: IHitchQuillProfile): void {
		this.profileClose = openHitchQuillProfile(
			this.accountButton,
			model,
			id => this.commandService.executeCommand(HITCHQUILL_SHELL_ACCOUNT_RUN, id),
			refocus => {
				this.profileClose = undefined;
				this.accountButton.setAttribute('aria-expanded', 'false');
				this.accountButton.classList.remove('open');
				if (refocus) {
					this.accountButton.focus();
				}
			},
		);
		this.accountButton.setAttribute('aria-expanded', 'true');
		this.accountButton.classList.add('open');
	}

	private closeProfileMenu(): void {
		this.profileClose?.();
	}

	override dispose(): void {
		this.closeProfileMenu();
		super.dispose();
	}

	private onClick(element: HTMLElement, run: () => unknown): void {
		this._register(addDisposableListener(element, EventType.CLICK, () => run()));
	}

	private navigate(route: string): void {
		this.commandService.executeCommand(HITCHQUILL_SHELL_NAVIGATE, route);
	}

	private render(): void {
		this.backButton.disabled = this.contextKeyService.getContextKeyValue<boolean>(HitchQuillShellContext.CanBack) !== true;
		this.forwardButton.disabled = this.contextKeyService.getContextKeyValue<boolean>(HitchQuillShellContext.CanForward) !== true;
		this.renderTabs();
		this.renderTheme();
		this.renderBell();
		const initials = this.contextKeyService.getContextKeyValue<string>(HitchQuillShellContext.Initials);
		const letters = typeof initials === 'string' ? initials.trim().slice(0, 2).toUpperCase() : '';
		// No name to show yet: a person, not a stray dot.
		if (letters) {
			this.accountButton.textContent = letters;
		} else {
			reset(this.accountButton, $('span.codicon.codicon-account'));
		}
		this.accountButton.setAttribute('aria-label', this.accountButton.title);
	}

	private tabsRoute: string | undefined;
	/** The Workspace keeps a tab per open chat (and browser); every other
	 * screen is a full page with no tab strip. Held in memory only, so no
	 * settings file is written on every switch. */
	private editorTabsFor(route: string): void {
		if (route === this.tabsRoute) {
			return;
		}
		this.tabsRoute = route;
		const showTabs = route === 'workspace' ? 'multiple' : 'none';
		if (this.configurationService.getValue('workbench.editor.showTabs') === showTabs) {
			return;
		}
		void this.configurationService.updateValue('workbench.editor.showTabs', showTabs, ConfigurationTarget.MEMORY);
	}

	private renderTabs(): void {
		const route = this.contextKeyService.getContextKeyValue<string>(HitchQuillShellContext.Route) ?? 'workspace';
		this.editorTabsFor(route);
		const admin = this.contextKeyService.getContextKeyValue<boolean>(HitchQuillShellContext.Admin) === true;
		const attention = Number(this.contextKeyService.getContextKeyValue<number>(HitchQuillShellContext.Attention)) || 0;
		const buttons: HTMLElement[] = [];
		for (const tab of TABS) {
			if (tab.adminOnly && !admin) {
				continue;
			}
			const button = $('button.hq-shell-tab', { type: 'button' }) as HTMLButtonElement;
			const active = tab.id === route;
			button.classList.toggle('active', active);
			if (active) {
				button.setAttribute('aria-current', 'page');
			}
			button.title = tab.label;
			button.setAttribute('aria-label', tab.label);
			button.appendChild(icon(tab.icon));
			append(button, $('span.hq-shell-tab-label')).textContent = tab.label;
			if (tab.id === 'headquarters' && attention > 0) {
				const badge = append(button, $('span.hq-shell-badge'));
				badge.textContent = attention > 99 ? '99+' : String(attention);
				button.setAttribute('aria-label', localize('hq.attention', "{0}, {1} waiting on you", tab.label, attention));
			}
			button.addEventListener('click', () => this.navigate(tab.id));
			buttons.push(button);
		}
		reset(this.tabsElement, ...buttons);
	}

	private renderTheme(): void {
		const dark = this.themeService.getColorTheme().type === ColorScheme.DARK || this.themeService.getColorTheme().type === ColorScheme.HIGH_CONTRAST_DARK;
		reset(this.themeButton, icon(dark ? 'sun' : 'moon'));
		const label = dark ? localize('hq.light', "Switch to the light theme") : localize('hq.dark', "Switch to the dark theme");
		this.themeButton.title = label;
		this.themeButton.setAttribute('aria-label', label);
	}

	private renderBell(): void {
		this.bellButton.classList.toggle('unread', this.unread > 0);
		const label = this.unread > 0 ? localize('hq.notificationsUnread', "Notifications, {0} new", this.unread) : localize('hq.notifications', "Notifications");
		this.bellButton.title = label;
		this.bellButton.setAttribute('aria-label', label);
	}
}
