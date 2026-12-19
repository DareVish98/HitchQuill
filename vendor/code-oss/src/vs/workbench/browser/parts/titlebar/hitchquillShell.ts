/*---------------------------------------------------------------------------------------------
 *  Copyright (c) HitchQuill contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/hitchquillShell.css';
import { $, addDisposableListener, append, EventType, getWindow, reset } from '../../../../base/browser/dom.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { isMacintosh } from '../../../../base/common/platform.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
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
}

export const HITCHQUILL_SHELL_NAVIGATE = 'hitchquill.shell.navigate';
const HITCHQUILL_SHELL_ACCOUNT = 'hitchquill.shell.account';
/** What the profile menu shows, and running one of its rows (the extension's list). */
const HITCHQUILL_SHELL_ACCOUNT_MENU = 'hitchquill.shell.accountMenu';
const HITCHQUILL_SHELL_ACCOUNT_RUN = 'hitchquill.shell.accountRun';

/** The profile menu as the extension describes it (shellLogic.ts AccountMenu). */
interface IAccountMenu {
	readonly name?: string;
	readonly email?: string;
	readonly initials: string;
	readonly status: string;
	readonly view: 'business' | 'developer';
	readonly version?: string;
	readonly items: readonly {
		readonly id: string;
		readonly label: string;
		readonly description?: string;
		readonly section: string;
		readonly danger?: boolean;
	}[];
}

/** A codicon for each profile menu row. */
const ACCOUNT_ICONS: Record<string, string> = {
	settings: 'settings-gear',
	theme: 'symbol-color',
	keys: 'keyboard',
	provider: 'server-environment',
	signins: 'link',
	usage: 'graph',
	dashboard: 'dashboard',
	welcome: 'rocket',
	feedback: 'feedback',
	support: 'copy',
	updates: 'sync',
	business: 'arrow-swap',
	developer: 'arrow-swap',
	classic: 'layout',
	signout: 'sign-out',
};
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
	private readonly themeButton: HTMLButtonElement;
	private readonly bellButton: HTMLButtonElement;
	private readonly accountButton: HTMLButtonElement;
	private unread = 0;
	/** The open profile menu, and what closes it. */
	private profileMenu: HTMLElement | undefined;
	private readonly profileStore = this._register(new DisposableStore());

	constructor(
		@ICommandService private readonly commandService: ICommandService,
		@IContextKeyService private readonly contextKeyService: IContextKeyService,
		@INotificationService notificationService: INotificationService,
		@IThemeService private readonly themeService: IThemeService,
	) {
		super();

		this.element = $('div.hq-shell');

		const brand = append(this.element, $('button.hq-shell-brand', { type: 'button', title: localize('hq.home', "Headquarters") })) as HTMLButtonElement;
		brand.setAttribute('aria-label', localize('hq.homeLabel', "HitchQuill: go to Headquarters"));
		brand.appendChild(wordmark());
		this.onClick(brand, () => this.navigate('headquarters'));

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
		if (this.profileMenu) {
			this.closeProfileMenu(true);
			return;
		}
		let menu: IAccountMenu | undefined;
		try {
			menu = await this.commandService.executeCommand<IAccountMenu>(HITCHQUILL_SHELL_ACCOUNT_MENU);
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

	/**
	 * A dropdown under the account button: who is signed in, then settings,
	 * accounts, usage, help and the view, with Sign out last.
	 */
	private openProfileMenu(model: IAccountMenu): void {
		const doc = this.element.ownerDocument;
		const host = (this.element.closest('.monaco-workbench') as HTMLElement | null) ?? doc.body;
		const menu = append(host, $('div.hq-profile-menu'));
		menu.setAttribute('role', 'menu');
		menu.setAttribute('aria-label', localize('hq.profile', "Profile"));
		this.profileMenu = menu;

		const head = append(menu, $('div.hq-profile-head'));
		const avatar = append(head, $('span.hq-profile-avatar'));
		if (model.initials) {
			avatar.textContent = model.initials.slice(0, 2).toUpperCase();
		} else {
			append(avatar, $('span.codicon.codicon-account'));
		}
		const who = append(head, $('div.hq-profile-who'));
		append(who, $('div.hq-profile-name')).textContent = model.name ?? localize('hq.profileYou', "Your account");
		if (model.email) {
			append(who, $('div.hq-profile-email')).textContent = model.email;
		}
		const status = append(who, $('div.hq-profile-status'));
		append(status, $('span.hq-profile-dot'));
		append(status, $('span')).textContent = model.status;

		const rows: HTMLButtonElement[] = [];
		let section: string | undefined;
		let group: HTMLElement | undefined;
		for (const item of model.items) {
			if (item.section !== section || !group) {
				section = item.section;
				group = append(menu, $('div.hq-profile-section'));
			}
			const row = append(group, $('button.hq-profile-item', { type: 'button' })) as HTMLButtonElement;
			row.setAttribute('role', 'menuitem');
			row.tabIndex = -1;
			row.classList.toggle('danger', item.danger === true);
			append(row, $(`span.codicon.codicon-${ACCOUNT_ICONS[item.id] ?? 'circle-small'}`)).setAttribute('aria-hidden', 'true');
			const text = append(row, $('span.hq-profile-text'));
			append(text, $('span.hq-profile-label')).textContent = item.label;
			if (item.description) {
				append(text, $('span.hq-profile-desc')).textContent = item.description;
			}
			this.profileStore.add(addDisposableListener(row, EventType.CLICK, () => {
				this.closeProfileMenu(false);
				this.commandService.executeCommand(HITCHQUILL_SHELL_ACCOUNT_RUN, item.id);
			}));
			rows.push(row);
		}

		const foot = append(menu, $('div.hq-profile-foot'));
		foot.textContent = [
			model.version ? `HitchQuill ${model.version}` : 'HitchQuill',
			model.view === 'business' ? localize('hq.businessView', "Business view") : localize('hq.developerView', "Developer view"),
		].join(' \u00b7 ');

		// Under the button, its right edge lined up with the button's.
		const place = () => {
			const bounds = this.accountButton.getBoundingClientRect();
			const width = getWindow(this.element).innerWidth;
			menu.style.top = `${Math.round(bounds.bottom + 8)}px`;
			menu.style.right = `${Math.max(8, Math.round(width - bounds.right))}px`;
		};
		place();

		const focus = (index: number) => {
			const next = rows[(index + rows.length) % rows.length];
			next?.focus();
		};
		this.profileStore.add(addDisposableListener(menu, EventType.KEY_DOWN, (event: KeyboardEvent) => {
			const at = rows.indexOf(doc.activeElement as HTMLButtonElement);
			if (event.key === 'ArrowDown') {
				focus(at + 1);
			} else if (event.key === 'ArrowUp') {
				focus(at < 0 ? rows.length - 1 : at - 1);
			} else if (event.key === 'Home') {
				focus(0);
			} else if (event.key === 'End') {
				focus(rows.length - 1);
			} else if (event.key === 'Escape' || event.key === 'Tab') {
				this.closeProfileMenu(event.key === 'Escape');
			} else {
				return;
			}
			event.preventDefault();
			event.stopPropagation();
		}));
		// A click anywhere else, a click into a page (the window loses focus)
		// or a resize closes it.
		this.profileStore.add(addDisposableListener(doc, EventType.MOUSE_DOWN, (event: MouseEvent) => {
			const target = event.target as Node | null;
			if (target && (menu.contains(target) || this.accountButton.contains(target))) {
				return;
			}
			this.closeProfileMenu(false);
		}, true));
		this.profileStore.add(addDisposableListener(getWindow(this.element), EventType.BLUR, () => this.closeProfileMenu(false)));
		this.profileStore.add(addDisposableListener(getWindow(this.element), EventType.RESIZE, () => this.closeProfileMenu(false)));

		this.accountButton.setAttribute('aria-expanded', 'true');
		this.accountButton.classList.add('open');
		// The arrow keys move from here; a row is only lit once one is pressed.
		menu.tabIndex = -1;
		menu.focus();
	}

	private closeProfileMenu(refocus: boolean): void {
		this.profileStore.clear();
		this.profileMenu?.remove();
		this.profileMenu = undefined;
		this.accountButton.setAttribute('aria-expanded', 'false');
		this.accountButton.classList.remove('open');
		if (refocus) {
			this.accountButton.focus();
		}
	}

	override dispose(): void {
		this.closeProfileMenu(false);
		super.dispose();
	}

	private onClick(element: HTMLElement, run: () => unknown): void {
		this._register(addDisposableListener(element, EventType.CLICK, () => run()));
	}

	private navigate(route: string): void {
		this.commandService.executeCommand(HITCHQUILL_SHELL_NAVIGATE, route);
	}

	private render(): void {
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

	private renderTabs(): void {
		const route = this.contextKeyService.getContextKeyValue<string>(HitchQuillShellContext.Route) ?? 'workspace';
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
