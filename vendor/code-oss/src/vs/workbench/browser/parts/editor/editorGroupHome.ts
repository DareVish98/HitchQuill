/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// HitchQuill: the editor area's default screen.
//
// When no editor is open in any group, HitchQuill shows its menu here instead of the stock
// watermark: search, a New chat row, grouped actions, and (business view) a first-run
// introduction. It is the screen, not a tab: it disappears as soon as anything opens and
// comes back when the last editor closes. The list mirrors the extension's
// (apps/hitchquill-code/extension/src/businessHomeLogic.ts); a test keeps the two in step.

import { $, append, clearNode } from '../../../../base/browser/dom.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';

interface HomeItem {
	readonly id: string;
	readonly label: string;
	readonly description: string;
	readonly icon: string;
	readonly command: string;
	readonly arg?: string;
	readonly keywords?: string;
}

interface HomeSection {
	readonly title: string;
	readonly style: 'tiles' | 'links';
	readonly items: readonly HomeItem[];
}

interface HomeModel {
	readonly primary: HomeItem;
	readonly sections: readonly HomeSection[];
	readonly switchView: HomeItem;
}

function item(id: string, label: string, description: string, icon: string, command: string, arg?: string, keywords?: string): HomeItem {
	return { id, label, description, icon, command, arg, keywords };
}

// The business list.
const BUSINESS_HOME: HomeModel = {
	primary: item('new-chat', 'New chat', 'Ask for something to get done', 'plus', 'hitchquill.newChat', undefined, 'start conversation ask'),
	sections: [
		{
			title: 'Your work', style: 'tiles', items: [
				item('made-for-you', 'Made for you', 'Things HitchQuill prepared', 'sparkle', 'hitchquill.openReview', undefined, 'review results files'),
				item('chats', 'Chats', 'All your conversations', 'chat', 'workbench.view.extension.hitchquill', undefined, 'conversations history'),
				item('canvases', 'Canvases', 'Pages and decks you made', 'canvas', 'hitchquill.openLibrary', 'canvases', 'pages decks slides documents'),
			]
		},
		{
			title: 'Make it yours', style: 'tiles', items: [
				item('connectors', 'Connectors', 'Your team\'s tools, on or off', 'plug', 'hitchquill.openLibrary', 'connectors', 'jira slack drive integrations mcp'),
				item('skills', 'Skills', 'Reusable ways of working', 'skill', 'hitchquill.openLibrary', 'skills'),
				item('memory', 'Memory', 'What HitchQuill remembers about you', 'memory', 'hitchquill.openLibrary', 'memory', 'remember rules preferences suggestions learned'),
				item('usage', 'Usage', 'What you\'ve used so far', 'chart', 'hitchquill.openLibrary', 'usage', 'cost spend limits'),
			]
		},
		{
			title: 'Help and account', style: 'links', items: [
				item('settings', 'Settings', 'Change how HitchQuill works', 'gear', 'hitchquill.openSettings', undefined, 'preferences options'),
				item('theme-colours', 'Theme colours', 'Pick the accent colour and the grey', 'sparkle', 'hitchquill.chooseThemeColours', undefined, 'appearance colour color accent grey gray dark light theme'),
				item('dashboard', 'Dashboard', 'Opens in your browser', 'external', 'hitchquill.openDashboard', undefined, 'web usage'),
				item('feedback', 'Send feedback', 'Tell us what to improve', 'edit', 'hitchquill.sendFeedback', undefined, 'bug problem idea'),
				item('support', 'Copy details for support', 'Copies what support needs', 'copy', 'hitchquill.copySupportDetails', undefined, 'help diagnostics'),
				item('reconcile', 'Check my usage', 'Compare with the dashboard', 'swap', 'hitchquill.reconcileUsage', undefined, 'dashboard numbers reconcile'),
			]
		},
	],
	switchView: item('developer-view', 'Switch to the developer view', 'Editor, terminal and source control', 'terminal', 'hitchquill.switchToDeveloperView', undefined, 'developer code editor'),
};

// The developer list.
const DEVELOPER_HOME: HomeModel = {
	primary: item('new-chat', 'New chat', 'Ask HitchQuill to change, explain or investigate', 'plus', 'hitchquill.newChat', undefined, 'start conversation ask agent'),
	sections: [
		{
			title: 'Your work', style: 'tiles', items: [
				item('chats', 'Chats', 'All your conversations', 'chat', 'workbench.view.extension.hitchquill', undefined, 'conversations history'),
				item('review', 'Review', 'Changes, files and merge requests', 'sparkle', 'hitchquill.openReview', undefined, 'diff changes files terminal made for you'),
				item('open-folder', 'Open folder', 'Work in another repository', 'folder', 'workbench.action.files.openFolder', undefined, 'repo project workspace'),
				item('open-recent', 'Open recent', 'Jump back into a project', 'clock', 'hitchquill.shell.openRecent', undefined, 'repo project workspace'),
			]
		},
		{
			title: 'Library', style: 'tiles', items: [
				item('agents', 'Agents', 'Custom and running agents', 'agent', 'hitchquill.openLibrary', 'agents'),
				item('skills', 'Skills', 'Reusable ways of working', 'skill', 'hitchquill.openLibrary', 'skills'),
				item('memory', 'Memory', 'What HitchQuill remembers about you', 'memory', 'hitchquill.openLibrary', 'memory', 'remember rules preferences suggestions learned'),
				item('connectors', 'Connectors', 'MCP servers and tools HitchQuill can use', 'plug', 'hitchquill.openLibrary', 'connectors', 'mcp connectors integrations servers'),
				item('canvases', 'Canvases', 'Pages and artifacts you made', 'canvas', 'hitchquill.openLibrary', 'canvases', 'artifacts pages decks'),
				item('usage', 'Usage', 'Cost, cache and tokens', 'chart', 'hitchquill.openLibrary', 'usage', 'spend limits'),
				item('activity', 'Activity', 'Approvals, tasks and chat health', 'library', 'hitchquill.openLibrary', 'activity', 'processes tasks health restart'),
				item('history', 'History', 'Past conversations', 'clock', 'hitchquill.openLibrary', 'history'),
			]
		},
		{
			title: 'Help and settings', style: 'links', items: [
				item('settings', 'Settings', 'Change how HitchQuill works', 'gear', 'hitchquill.openSettings', undefined, 'preferences options'),
				item('theme-colours', 'Theme colours', 'Pick the accent colour and the grey', 'sparkle', 'hitchquill.chooseThemeColours', undefined, 'appearance colour color accent grey gray dark light theme'),
				item('commands', 'Show all commands', 'The command palette', 'terminal', 'workbench.action.showCommands', undefined, 'palette'),
				item('feedback', 'Send feedback', 'Tell us what to improve', 'edit', 'hitchquill.sendFeedback', undefined, 'bug problem idea'),
				item('support', 'Copy details for support', 'Copies what support needs', 'copy', 'hitchquill.copySupportDetails', undefined, 'help diagnostics'),
			]
		},
	],
	switchView: item('business-view', 'Switch to the business view', 'Chat-first, without the editor', 'chat', 'hitchquill.switchToBusinessView', undefined, 'business simple chat'),
};

const INTRO_ABOUT = 'HitchQuill is an assistant that works on your computer. Ask it to read and summarise documents, draft and edit writing, analyse spreadsheets and data, or look things up, and it shows you each step as it goes.';
const INTRO_CONNECTORS = 'Connectors give it access to your team\'s tools. You can switch each one on or off at any time.';
const INTRO_MODEL = 'HitchQuill picks the best model for each request automatically, so there is nothing to choose.';

const ICONS: { [icon: string]: string } = {
	plus: 'add', sparkle: 'sparkle', chat: 'comment-discussion', canvas: 'layout', plug: 'plug', skill: 'lightbulb',
	chart: 'graph', gear: 'gear', external: 'link-external', edit: 'edit', question: 'question', copy: 'copy',
	swap: 'arrow-swap', terminal: 'terminal', folder: 'folder', agent: 'robot', clock: 'history', library: 'library', memory: 'bookmark',
};

const CONTEXT_KEYS = new Set(['hitchquill.edition', 'hitchquill.homeIntro', 'hitchquill.homeIntroConnectors', 'hitchquill.canSwitchView', 'hitchquill.memoryPending']);

/** Whether an item matches every word typed into the search box. */
function matches(entry: HomeItem, query: string): boolean {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	const text = `${entry.label} ${entry.description} ${entry.keywords ?? ''}`.toLowerCase();
	return words.every(word => text.includes(word));
}

/**
 * Draws HitchQuill's Home into an editor group while the extension has declared an
 * edition (`hitchquill.edition`). Returns through `onDidChangeActive` whether it is
 * drawing, so the stock watermark can step aside.
 */
export class EditorGroupHome extends Disposable {

	private readonly root: HTMLElement;
	private readonly rendered = this._register(new DisposableStore());
	private query = '';
	private active = false;
	private search: HTMLInputElement | undefined;
	/** What the page was last drawn from: the same answer needs no new page. */
	private drawn: string | undefined;

	constructor(
		container: HTMLElement,
		private readonly onActiveChanged: (active: boolean) => void,
		@ICommandService private readonly commandService: ICommandService,
		@IContextKeyService private readonly contextKeyService: IContextKeyService,
		@INotificationService private readonly notificationService: INotificationService,
	) {
		super();

		this.root = append(container, $('.hitchquill-home-screen'));
		this.root.setAttribute('role', 'region');
		this.root.setAttribute('aria-label', 'HitchQuill home');

		this._register(this.contextKeyService.onDidChangeContext(event => {
			if (event.affectsSome(CONTEXT_KEYS)) {
				this.render();
			}
		}));

		this.render();
	}

	private edition(): 'business' | 'developer' | undefined {
		const value = this.contextKeyService.getContextKeyValue<string>('hitchquill.edition');
		return value === 'business' || value === 'developer' ? value : undefined;
	}

	/** Runs a command; one that fails says so instead of doing nothing. */
	private execute(command: string, ...args: unknown[]): void {
		this.commandService.executeCommand(command, ...args).catch(error => {
			this.notificationService.warn(`HitchQuill could not do that: ${error instanceof Error ? error.message : String(error)}`);
		});
	}

	private run(entry: HomeItem): void {
		this.execute(entry.command, ...(entry.arg ? [entry.arg] : []));
	}

	private render(): void {
		const edition = this.edition();
		const canSwitchNow = this.contextKeyService.getContextKeyValue<boolean>('hitchquill.canSwitchView') === true;
		const introNow = this.contextKeyService.getContextKeyValue<boolean>('hitchquill.homeIntro') === true;
		const connectorsNow = this.contextKeyService.getContextKeyValue<boolean>('hitchquill.homeIntroConnectors') === true;
		// The keys are set again whenever the view is applied, usually to what
		// they already were: do not rebuild the page (and lose what is being
		// typed) for an answer that has not changed.
		const memoryPending = this.contextKeyService.getContextKeyValue<number>('hitchquill.memoryPending') ?? 0;
		const signature = `${edition}|${canSwitchNow}|${introNow}|${connectorsNow}|${memoryPending}`;
		if (signature === this.drawn) {
			return;
		}
		this.drawn = signature;

		// Typing in the search box while the page is rebuilt (the connector list
		// arrives a moment after sign-in): keep the focus and the caret.
		const previous = this.search;
		const hadFocus = !!previous && previous.ownerDocument.activeElement === previous;
		const selection: [number | null, number | null] = [previous?.selectionStart ?? null, previous?.selectionEnd ?? null];

		this.rendered.clear();
		clearNode(this.root);

		const active = edition !== undefined;
		if (active !== this.active) {
			this.active = active;
			this.root.classList.toggle('hitchquill-home-active', active);
			this.onActiveChanged(active);
		}
		if (!edition) {
			return;
		}

		const model = edition === 'business' ? BUSINESS_HOME : DEVELOPER_HOME;
		const canSwitch = this.contextKeyService.getContextKeyValue<boolean>('hitchquill.canSwitchView') === true;
		const showIntro = edition === 'business' && this.contextKeyService.getContextKeyValue<boolean>('hitchquill.homeIntro') === true;
		const hasConnectors = this.contextKeyService.getContextKeyValue<boolean>('hitchquill.homeIntroConnectors') === true;

		const page = append(this.root, $('.hitchquill-home-page'));

		const search = append(page, $('input.hitchquill-home-search')) as HTMLInputElement;
		search.type = 'search';
		search.placeholder = 'Search for an action';
		search.setAttribute('aria-label', 'Search for an action');
		search.value = this.query;
		this.search = search;
		if (hadFocus) {
			search.focus();
			if (selection[0] !== null && selection[1] !== null) {
				search.setSelectionRange(selection[0], selection[1]);
			}
		}

		if (showIntro) {
			this.renderIntro(page, hasConnectors);
		}

		const results = append(page, $('.hitchquill-home-results'));
		const status = append(page, $('.hitchquill-home-status'));
		status.setAttribute('role', 'status');
		status.setAttribute('aria-live', 'polite');

		const drawResults = () => {
			clearNode(results);
			let count = 0;
			const buttons: HTMLButtonElement[] = [];
			const add = (parent: HTMLElement, entry: HomeItem, className: string) => {
				const button = append(parent, $('button.hitchquill-home-item.' + className)) as HTMLButtonElement;
				button.type = 'button';
				const badge = entry.id === 'memory' && memoryPending > 0 ? memoryPending : 0;
				button.setAttribute('aria-label', `${entry.label}${badge ? `, ${badge} waiting` : ''}. ${entry.description}`);
				append(button, $(`span.codicon.codicon-${ICONS[entry.icon] ?? 'circle-small'}`)).setAttribute('aria-hidden', 'true');
				const text = append(button, $('span.hitchquill-home-text'));
				const labelNode = append(text, $('span.hitchquill-home-label'));
				labelNode.textContent = entry.label;
				if (badge) {
					append(labelNode, $('span.hitchquill-home-badge')).textContent = String(badge);
				}
				if (className !== 'hitchquill-home-link') {
					append(text, $('span.hitchquill-home-desc')).textContent = entry.description;
				}
				button.addEventListener('click', () => this.run(entry));
				buttons.push(button);
				count++;
			};

			if (matches(model.primary, this.query)) {
				add(results, model.primary, 'hitchquill-home-primary');
			}
			for (const section of model.sections) {
				const entries = section.items.filter(entry => matches(entry, this.query));
				if (!entries.length) {
					continue;
				}
				const block = append(results, $('section.hitchquill-home-section'));
				block.setAttribute('aria-label', section.title);
				append(block, $('h2.hitchquill-home-heading')).textContent = section.title;
				const group = append(block, $(section.style === 'tiles' ? '.hitchquill-home-tiles' : '.hitchquill-home-links'));
				for (const entry of entries) {
					add(group, entry, section.style === 'tiles' ? 'hitchquill-home-tile' : 'hitchquill-home-link');
				}
			}
			if (canSwitch && matches(model.switchView, this.query)) {
				const footer = append(results, $('.hitchquill-home-footer'));
				append(footer, $('span.hitchquill-home-brand')).textContent = 'HitchQuill';
				add(footer, model.switchView, 'hitchquill-home-link');
			}
			if (count === 0) {
				append(results, $('p.hitchquill-home-empty')).textContent = 'Nothing matches that. Try another word.';
			}
			status.textContent = this.query ? `${count} ${count === 1 ? 'match' : 'matches'}` : '';
			return buttons;
		};

		let buttons = drawResults();

		const onSearchInput = () => {
			this.query = search.value;
			buttons = drawResults();
		};
		const onSearchKey = (event: KeyboardEvent) => {
			if (event.key === 'Enter') {
				buttons[0]?.click();
			} else if (event.key === 'ArrowDown') {
				event.preventDefault();
				buttons[0]?.focus();
			} else if (event.key === 'Escape' && search.value) {
				search.value = '';
				onSearchInput();
			}
		};
		search.addEventListener('input', onSearchInput);
		search.addEventListener('keydown', onSearchKey);

		// Arrow keys move between the items, in the order they appear.
		const onItemKey = (event: KeyboardEvent) => {
			const target = event.target as HTMLElement;
			if (!target.classList?.contains('hitchquill-home-item')) {
				return;
			}
			const index = buttons.indexOf(target as HTMLButtonElement);
			if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
				event.preventDefault();
				buttons[Math.min(buttons.length - 1, index + 1)]?.focus();
			} else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
				event.preventDefault();
				(index <= 0 ? search : buttons[index - 1])?.focus();
			} else if (event.key === 'Escape') {
				search.focus();
			}
		};
		results.addEventListener('keydown', onItemKey);
	}

	private renderIntro(page: HTMLElement, hasConnectors: boolean): void {
		const card = append(page, $('section.hitchquill-home-intro'));
		card.setAttribute('aria-label', 'Welcome to HitchQuill');
		append(card, $('h2.hitchquill-home-intro-title')).textContent = 'Welcome to HitchQuill';
		for (const text of [INTRO_ABOUT, ...(hasConnectors ? [INTRO_CONNECTORS] : []), INTRO_MODEL]) {
			append(card, $('p.hitchquill-home-intro-text')).textContent = text;
		}
		const actions = append(card, $('.hitchquill-home-intro-actions'));
		const add = (label: string, command: string, primary: boolean) => {
			const button = append(actions, $(`button.hitchquill-home-intro-${primary ? 'primary' : 'btn'}`)) as HTMLButtonElement;
			button.type = 'button';
			button.textContent = label;
			button.addEventListener('click', () => this.execute(command));
		};
		if (hasConnectors) {
			add('Choose connectors', 'hitchquill.homeIntro.connectors', true);
		}
		add('Try a sample prompt', 'hitchquill.homeIntro.sample', !hasConnectors);
		add('Got it', 'hitchquill.homeIntro.dismiss', false);
	}
}
