/*---------------------------------------------------------------------------------------------
 *  Copyright (c) HitchQuill contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * HitchQuill's menus, drawn in the window itself: the choice menu every
 * "pick one" question opens (in place of a form with a Filter box and
 * Cancel / Select), and the profile menu under the account button.
 *
 * Plain DOM, no imports: the shell preview (scripts/hitchquill-shell-preview.mjs)
 * serves this same file to its page, so the preview and the app draw the same
 * menus. Styles are in media/hitchquillShell.css.
 */

/** One row of a choice menu. */
export interface IHitchQuillMenuItem {
	readonly label: string;
	readonly description?: string;
	readonly detail?: string;
	/** A group heading (with a label) or a line (without). */
	readonly separator?: boolean;
	/** The current choice (one) or ticked at the start (several). */
	readonly picked?: boolean;
	/** A codicon name drawn before the label. */
	readonly icon?: string;
	/** CSS colours drawn as dots. */
	readonly swatches?: readonly string[];
	/** A small tag beside the label, such as "Current". */
	readonly badge?: string;
}

export interface IHitchQuillMenuRequest {
	readonly title?: string;
	/** The search box's hint; the box is shown for longer lists or when asked. */
	readonly placeholder?: string;
	readonly items: readonly IHitchQuillMenuItem[];
	/** Tick several, then Done. */
	readonly multi?: boolean;
	/** Always show the search box (⌘K). */
	readonly search?: boolean;
	/** The words on the Done button, for several. */
	readonly done?: string;
}

/** The row chosen, the rows ticked, or undefined when it was closed. */
export type HitchQuillMenuResult = number | number[] | undefined;

/** Lists longer than this get a search box. */
const SEARCH_FROM = 12;

let closeOpen: (() => void) | undefined;

/** Closes the open choice menu, as a cancel. */
export function closeHitchQuillMenu(): void {
	closeOpen?.();
}

function make<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
	const element = doc.createElement(tag);
	if (className) {
		element.className = className;
	}
	if (text !== undefined) {
		element.textContent = text;
	}
	return element;
}

function codicon(doc: Document, name: string): HTMLElement {
	const glyph = make(doc, 'span', `codicon codicon-${name}`);
	glyph.setAttribute('aria-hidden', 'true');
	return glyph;
}

/**
 * Opens a choice menu over the window, under the top bar, and resolves with
 * the choice. One at a time: a new one cancels the last.
 */
export function showHitchQuillMenu(host: HTMLElement, request: IHitchQuillMenuRequest): Promise<HitchQuillMenuResult> {
	closeOpen?.();
	const doc = host.ownerDocument;
	const view = doc.defaultView;
	return new Promise<HitchQuillMenuResult>(resolve => {
		const items = request.items;
		const ticked = new Set<number>();
		items.forEach((item, index) => {
			if (request.multi && item.picked && !item.separator) {
				ticked.add(index);
			}
		});

		const scrim = make(doc, 'div', 'hq-menu-scrim');
		const panel = make(doc, 'div', 'hq-menu');
		panel.setAttribute('role', 'dialog');
		panel.setAttribute('aria-label', request.title ?? request.placeholder ?? 'Choose');
		scrim.append(panel);

		if (request.title) {
			panel.append(make(doc, 'div', 'hq-menu-title', request.title));
			// With a title, the question's words are a line under it, never
			// the search box's hint.
			if (request.placeholder && request.placeholder !== request.title) {
				panel.append(make(doc, 'div', 'hq-menu-hint', request.placeholder));
			}
		}

		const choosable = items.filter(item => !item.separator).length;
		const searchable = request.search === true || choosable > SEARCH_FROM;
		let input: HTMLInputElement | undefined;
		if (searchable) {
			const field = make(doc, 'label', 'hq-menu-search');
			field.append(codicon(doc, 'search'));
			input = make(doc, 'input');
			input.type = 'text';
			input.placeholder = (!request.title && request.placeholder) || 'Search';
			input.setAttribute('aria-label', input.placeholder);
			input.spellcheck = false;
			input.autocomplete = 'off';
			field.append(input);
			panel.append(field);
		}

		const list = make(doc, 'div', 'hq-menu-list');
		list.setAttribute('role', request.multi ? 'listbox' : 'menu');
		if (request.multi) {
			list.setAttribute('aria-multiselectable', 'true');
		}
		panel.append(list);

		let footCount: HTMLElement | undefined;
		if (request.multi) {
			const foot = make(doc, 'div', 'hq-menu-foot');
			footCount = make(doc, 'span', 'hq-menu-count');
			const done = make(doc, 'button', 'hq-menu-done', request.done || 'Done');
			done.type = 'button';
			done.addEventListener('click', () => finish([...ticked].sort((a, b) => a - b)));
			foot.append(footCount, done);
			panel.append(foot);
		}

		let rows: { button: HTMLButtonElement; index: number }[] = [];
		let active = -1;

		const setActive = (next: number, scroll = true) => {
			if (!rows.length) {
				active = -1;
				return;
			}
			active = (next + rows.length) % rows.length;
			rows.forEach((row, at) => row.button.classList.toggle('active', at === active));
			const button = rows[active].button;
			if (input) {
				input.setAttribute('aria-activedescendant', button.id);
			} else {
				button.focus();
			}
			if (scroll) {
				button.scrollIntoView({ block: 'nearest' });
			}
		};

		const countTicked = () => {
			if (footCount) {
				footCount.textContent = ticked.size ? `${ticked.size} selected` : 'None selected';
			}
		};

		const choose = (index: number) => {
			if (request.multi) {
				if (ticked.has(index)) {
					ticked.delete(index);
				} else {
					ticked.add(index);
				}
				const row = rows.find(entry => entry.index === index);
				row?.button.classList.toggle('ticked', ticked.has(index));
				row?.button.setAttribute('aria-selected', String(ticked.has(index)));
				countTicked();
				return;
			}
			finish(index);
		};

		const draw = () => {
			const query = (input?.value ?? '').trim().toLowerCase();
			list.replaceChildren();
			rows = [];
			let heading: HTMLElement | undefined;
			let shownInGroup = 0;
			items.forEach((item, index) => {
				if (item.separator) {
					// A heading shows only when a row of its group does.
					if (heading && !shownInGroup) {
						heading.remove();
					}
					heading = item.label
						? make(doc, 'div', 'hq-menu-group', item.label)
						: make(doc, 'div', 'hq-menu-line');
					heading.setAttribute('role', 'separator');
					list.append(heading);
					shownInGroup = 0;
					return;
				}
				const haystack = `${item.label} ${item.description ?? ''} ${item.detail ?? ''}`.toLowerCase();
				if (query && !query.split(/\s+/).every(word => haystack.includes(word))) {
					return;
				}
				shownInGroup++;
				const button = make(doc, 'button', 'hq-menu-item');
				button.type = 'button';
				button.id = `hq-menu-row-${index}`;
				button.tabIndex = -1;
				button.setAttribute('role', request.multi ? 'option' : 'menuitem');
				if (request.multi) {
					button.append(make(doc, 'span', 'hq-menu-check'));
					button.classList.toggle('ticked', ticked.has(index));
					button.setAttribute('aria-selected', String(ticked.has(index)));
				} else if (item.icon) {
					button.append(codicon(doc, item.icon));
				}
				const text = make(doc, 'span', 'hq-menu-text');
				const line = make(doc, 'span', 'hq-menu-line1');
				line.append(make(doc, 'span', 'hq-menu-label', item.label));
				if (item.description) {
					line.append(make(doc, 'span', 'hq-menu-desc', item.description));
				}
				text.append(line);
				if (item.detail) {
					text.append(make(doc, 'span', 'hq-menu-detail', item.detail));
				}
				button.append(text);
				if (item.swatches?.length) {
					const dots = make(doc, 'span', 'hq-menu-swatches');
					for (const colour of item.swatches) {
						const dot = make(doc, 'span', 'hq-menu-swatch');
						dot.style.background = colour;
						dots.append(dot);
					}
					button.append(dots);
				}
				if (item.badge) {
					button.append(make(doc, 'span', 'hq-menu-badge', item.badge));
				}
				if (item.picked && !request.multi) {
					button.classList.add('current');
					button.append(codicon(doc, 'check'));
				}
				button.addEventListener('click', () => choose(index));
				button.addEventListener('mousemove', () => {
					const at = rows.findIndex(row => row.button === button);
					if (at !== active) {
						setActive(at, false);
					}
				});
				list.append(button);
				rows.push({ button, index });
			});
			if (heading && !shownInGroup) {
				heading.remove();
			}
			if (!rows.length) {
				list.append(make(doc, 'div', 'hq-menu-empty', query ? 'No matches' : 'Nothing to choose'));
			}
			// Start on the current choice, else the first row.
			const current = rows.findIndex(row => items[row.index].picked && !request.multi);
			setActive(query ? 0 : Math.max(0, current), false);
		};

		const onKey = (event: KeyboardEvent) => {
			if (event.key === 'ArrowDown') {
				setActive(active + 1);
			} else if (event.key === 'ArrowUp') {
				setActive(active - 1);
			} else if (event.key === 'Home' && !input) {
				setActive(0);
			} else if (event.key === 'End' && !input) {
				setActive(rows.length - 1);
			} else if (event.key === 'Enter') {
				if (request.multi && (event.metaKey || event.ctrlKey)) {
					finish([...ticked].sort((a, b) => a - b));
				} else if (rows[active]) {
					choose(rows[active].index);
				}
			} else if (event.key === ' ' && request.multi && !input && rows[active]) {
				choose(rows[active].index);
			} else if (event.key === 'Escape') {
				finish(undefined);
			} else {
				return;
			}
			event.preventDefault();
			event.stopPropagation();
		};

		const onDown = (event: MouseEvent) => {
			if (!panel.contains(event.target as Node)) {
				finish(undefined);
			}
		};

		let settled = false;
		const finish = (result: HitchQuillMenuResult) => {
			if (settled) {
				return;
			}
			settled = true;
			closeOpen = undefined;
			panel.removeEventListener('keydown', onKey, true);
			scrim.removeEventListener('mousedown', onDown);
			scrim.remove();
			resolve(result);
		};
		closeOpen = () => finish(undefined);

		panel.addEventListener('keydown', onKey, true);
		scrim.addEventListener('mousedown', onDown);
		input?.addEventListener('input', () => draw());

		host.append(scrim);
		draw();
		countTicked();
		if (input) {
			input.focus();
		} else {
			panel.tabIndex = -1;
			(rows[active]?.button ?? panel).focus();
		}
		view?.addEventListener('blur', () => {
			// A click into a page inside the window (a webview) moves the focus
			// out of this document: that is a click elsewhere.
			if (doc.activeElement?.tagName === 'IFRAME') {
				finish(undefined);
			}
		}, { once: true });
	});
}

/** The profile menu, as the extension describes it (shellLogic.ts AccountMenu). */
export interface IHitchQuillProfile {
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
const PROFILE_ICONS: Record<string, string> = {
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

/**
 * A dropdown under the account button: who is signed in, then settings,
 * accounts, usage, help and the view, with Sign out last. Returns a function
 * that closes it; `onClose` runs however it closes.
 */
export function openHitchQuillProfile(anchor: HTMLElement, model: IHitchQuillProfile, run: (id: string) => void, onClose: (refocus: boolean) => void): () => void {
	const doc = anchor.ownerDocument;
	const view = doc.defaultView;
	const host = (anchor.closest('.monaco-workbench') as HTMLElement | null) ?? doc.body;
	const menu = make(doc, 'div', 'hq-profile-menu');
	menu.setAttribute('role', 'menu');
	menu.setAttribute('aria-label', 'Profile');

	const head = make(doc, 'div', 'hq-profile-head');
	const avatar = make(doc, 'span', 'hq-profile-avatar');
	if (model.initials) {
		avatar.textContent = model.initials.slice(0, 2).toUpperCase();
	} else {
		avatar.append(codicon(doc, 'account'));
	}
	const who = make(doc, 'div', 'hq-profile-who');
	who.append(make(doc, 'div', 'hq-profile-name', model.name ?? 'Your account'));
	if (model.email) {
		who.append(make(doc, 'div', 'hq-profile-email', model.email));
	}
	const status = make(doc, 'div', 'hq-profile-status');
	status.append(make(doc, 'span', 'hq-profile-dot'), make(doc, 'span', undefined, model.status));
	who.append(status);
	head.append(avatar, who);
	menu.append(head);

	const rows: HTMLButtonElement[] = [];
	let section: string | undefined;
	let group: HTMLElement | undefined;
	for (const item of model.items) {
		if (item.section !== section || !group) {
			section = item.section;
			group = make(doc, 'div', 'hq-profile-section');
			menu.append(group);
		}
		const row = make(doc, 'button', 'hq-profile-item');
		row.type = 'button';
		row.tabIndex = -1;
		row.setAttribute('role', 'menuitem');
		row.classList.toggle('danger', item.danger === true);
		row.append(codicon(doc, PROFILE_ICONS[item.id] ?? 'circle-small'));
		const text = make(doc, 'span', 'hq-profile-text');
		text.append(make(doc, 'span', 'hq-profile-label', item.label));
		if (item.description) {
			text.append(make(doc, 'span', 'hq-profile-desc', item.description));
		}
		row.append(text);
		row.addEventListener('click', () => {
			close(false);
			run(item.id);
		});
		group.append(row);
		rows.push(row);
	}

	menu.append(make(doc, 'div', 'hq-profile-foot', [
		model.version ? `HitchQuill ${model.version}` : 'HitchQuill',
		model.view === 'business' ? 'Business view' : 'Developer view',
	].join(' \u00b7 ')));

	// Under the button, its right edge lined up with the button's.
	const bounds = anchor.getBoundingClientRect();
	menu.style.top = `${Math.round(bounds.bottom + 8)}px`;
	menu.style.right = `${Math.max(8, Math.round((view?.innerWidth ?? bounds.right) - bounds.right))}px`;
	host.append(menu);

	const focus = (index: number) => rows[(index + rows.length) % rows.length]?.focus();
	const onKey = (event: KeyboardEvent) => {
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
			close(event.key === 'Escape');
		} else {
			return;
		}
		event.preventDefault();
		event.stopPropagation();
	};
	const onDown = (event: MouseEvent) => {
		const target = event.target as Node | null;
		if (target && (menu.contains(target) || anchor.contains(target))) {
			return;
		}
		close(false);
	};
	const onAway = () => close(false);

	let closed = false;
	const close = (refocus: boolean) => {
		if (closed) {
			return;
		}
		closed = true;
		menu.removeEventListener('keydown', onKey);
		doc.removeEventListener('mousedown', onDown, true);
		view?.removeEventListener('blur', onAway);
		view?.removeEventListener('resize', onAway);
		menu.remove();
		onClose(refocus);
	};

	menu.addEventListener('keydown', onKey);
	doc.addEventListener('mousedown', onDown, true);
	view?.addEventListener('blur', onAway);
	view?.addEventListener('resize', onAway);

	// The arrow keys move from here; a row is only lit once one is pressed.
	menu.tabIndex = -1;
	menu.focus();
	return () => close(false);
}
