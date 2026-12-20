/*---------------------------------------------------------------------------------------------
 *  Copyright (c) HitchQuill contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * HitchQuill's menus, drawn in the window itself: the choice menu every
 * "pick one" question opens (in place of a form with a Filter box and
 * Cancel / Select), the questions that ask for a word or a yes, and the
 * profile menu under the account button.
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

/**
 * A question over the window: a field to fill in, or a few buttons. It never
 * takes the screen away from what it asks about, as a page of its own would.
 */
export interface IHitchQuillPromptRequest {
	readonly kind: 'input' | 'choice';
	readonly title: string;
	/** The line under the title. */
	readonly prompt?: string;
	/** The field's starting text, its hint and whether it hides what is typed. */
	readonly value?: string;
	readonly placeholder?: string;
	readonly password?: boolean;
	/** The OK button's words (input). */
	readonly accept?: string;
	/** The buttons (choice), first is the main one; Cancel is always there. */
	readonly buttons?: readonly string[];
	readonly tone?: 'info' | 'warning' | 'error';
	/** Why the last answer was refused, shown under the field. */
	readonly error?: string;
}

/** The text entered or the button pressed; undefined for Cancel. */
export type HitchQuillPromptResult = { value: string } | { index: number } | undefined;

/** Words that undo something: their button is drawn as a warning. */
const DESTRUCTIVE = /\b(delete|remove|revoke|discard|reject|reset|sign out|stop|archive|forget|clear)\b/i;

export function showHitchQuillPrompt(host: HTMLElement, request: IHitchQuillPromptRequest): Promise<HitchQuillPromptResult> {
	closeOpen?.();
	const doc = host.ownerDocument;
	return new Promise<HitchQuillPromptResult>(resolve => {
		const returnFocus = doc.activeElement as HTMLElement | null;
		const scrim = make(doc, 'div', 'hq-menu-scrim hq-prompt-scrim');
		const panel = make(doc, 'div', 'hq-menu hq-prompt');
		panel.setAttribute('role', request.kind === 'choice' ? 'alertdialog' : 'dialog');
		panel.setAttribute('aria-modal', 'true');
		if (request.tone) {
			panel.dataset.tone = request.tone;
		}
		scrim.append(panel);

		const heading = make(doc, 'div', 'hq-prompt-title', request.title);
		heading.id = 'hq-prompt-title';
		panel.setAttribute('aria-labelledby', heading.id);
		panel.append(heading);
		if (request.prompt && request.prompt !== request.title) {
			const body = make(doc, 'div', 'hq-prompt-body', request.prompt);
			body.id = 'hq-prompt-body';
			panel.setAttribute('aria-describedby', body.id);
			panel.append(body);
		}

		let input: HTMLInputElement | undefined;
		let error: HTMLElement | undefined;
		const start = request.value ?? '';
		if (request.kind === 'input') {
			input = make(doc, 'input', 'hq-prompt-input');
			input.type = request.password ? 'password' : 'text';
			input.value = start;
			input.placeholder = request.placeholder ?? '';
			input.spellcheck = false;
			input.autocomplete = 'off';
			input.setAttribute('aria-labelledby', heading.id);
			panel.append(input);
			error = make(doc, 'div', 'hq-prompt-error');
			error.setAttribute('role', 'status');
			error.setAttribute('aria-live', 'polite');
			if (request.error) {
				error.textContent = request.error;
				input.setAttribute('aria-invalid', 'true');
			}
			panel.append(error);
		}

		const actions = make(doc, 'div', 'hq-prompt-actions');
		const cancel = make(doc, 'button', 'hq-prompt-button', 'Cancel');
		cancel.type = 'button';
		cancel.addEventListener('click', () => finish(undefined));
		actions.append(cancel);
		const main: HTMLButtonElement[] = [];
		if (request.kind === 'input') {
			const ok = make(doc, 'button', 'hq-prompt-button primary', request.accept || 'OK');
			ok.type = 'button';
			ok.addEventListener('click', () => finish({ value: input?.value ?? '' }));
			actions.append(ok);
			main.push(ok);
		} else {
			const buttons = request.buttons?.length ? request.buttons : ['OK'];
			// The main answer sits last, nearest the hand, as in a system dialog.
			buttons.forEach((label, index) => {
				const button = make(doc, 'button', index === 0 ? 'hq-prompt-button primary' : 'hq-prompt-button', label);
				button.type = 'button';
				if (index === 0 && DESTRUCTIVE.test(label)) {
					button.classList.add('danger');
				}
				button.addEventListener('click', () => finish({ index }));
				main.push(button);
			});
			actions.append(...main.slice(1).reverse(), main[0]);
		}
		panel.append(actions);

		let settled = false;
		const finish = (result: HitchQuillPromptResult) => {
			if (settled) {
				return;
			}
			settled = true;
			closeOpen = undefined;
			doc.removeEventListener('keydown', onKey, true);
			scrim.remove();
			if (!result && returnFocus?.isConnected) {
				returnFocus.focus();
			}
			resolve(result);
		};
		closeOpen = () => finish(undefined);

		const focusable = () => [...panel.querySelectorAll<HTMLElement>('input, button')];
		const onKey = (event: KeyboardEvent) => {
			if (event.key === 'Escape') {
				event.preventDefault();
				event.stopPropagation();
				finish(undefined);
			} else if (event.key === 'Enter' && input && doc.activeElement === input) {
				event.preventDefault();
				event.stopPropagation();
				finish({ value: input.value });
			} else if (event.key === 'Tab') {
				// Focus stays in the question until it is answered.
				const all = focusable();
				const at = all.indexOf(doc.activeElement as HTMLElement);
				event.preventDefault();
				event.stopPropagation();
				const next = event.shiftKey ? (at <= 0 ? all.length - 1 : at - 1) : (at + 1) % all.length;
				all[next]?.focus();
			}
		};
		doc.addEventListener('keydown', onKey, true);
		// A click beside the question is Cancel, unless something was typed:
		// a slip of the mouse never loses an answer.
		scrim.addEventListener('mousedown', event => {
			if (event.target !== scrim) {
				return;
			}
			if (input && input.value !== start) {
				event.preventDefault();
				input.focus();
				return;
			}
			finish(undefined);
		});
		input?.addEventListener('input', () => {
			if (error?.textContent) {
				error.textContent = '';
				input?.removeAttribute('aria-invalid');
			}
		});

		host.append(scrim);
		if (input) {
			input.focus();
			input.select();
		} else {
			main[0]?.focus();
		}
	});
}

/**
 * Several related questions over the window (create an agent, a skill, a
 * scheduled task, an orchestration, the memory). The fields the extension
 * describes (dialogs.ts FormField). The main button waits until every shown
 * field that is not optional has an answer; the extension checks the rest
 * when it is pressed and shows the form again with the reason under each field.
 */
export interface IHitchQuillFormField {
	readonly id: string;
	readonly label: string;
	readonly hint?: string;
	readonly type: 'text' | 'password' | 'select' | 'textarea' | 'attachments';
	readonly value?: string;
	readonly placeholder?: string;
	readonly options?: readonly { readonly value: string; readonly label: string; readonly description?: string }[];
	readonly optional?: boolean;
	readonly rows?: number;
	readonly code?: boolean;
	/** Raw Markdown beside its rendered preview, with a live count; text past
	 * `limit` is shown in red and is not read. */
	readonly editor?: { readonly limit: number };
	readonly showWhen?: { readonly field: string; readonly equals?: string; readonly notEquals?: string };
}

/** A file or image attached in the form; "failed" carries the reason in `note`. */
export interface IHitchQuillAttachment {
	readonly id: string;
	readonly label: string;
	readonly kind: 'file' | 'image' | 'failed';
	readonly note?: string;
	readonly dataUrl?: string;
}

export interface IHitchQuillFormRequest {
	readonly title: string;
	readonly prompt?: string;
	readonly accept?: string;
	readonly fields: readonly IHitchQuillFormField[];
	/** Why the last answers were refused, per field id. */
	readonly errors?: Readonly<Record<string, string>>;
	/** Which form this is, for the extension's attachment calls. */
	readonly formId?: string;
	/** The attachments field's files, kept by the extension across a refusal. */
	readonly attached?: readonly IHitchQuillAttachment[];
}

export type HitchQuillAttachOp = 'pick' | 'remove' | 'bytes' | 'image' | 'uris';
export interface IHitchQuillAttachArgs {
	readonly id?: string;
	readonly name?: string;
	readonly mimeType?: string;
	readonly dataBase64?: string;
	readonly uris?: readonly string[];
}

/** What the window adds to a form: the extension owns attached files, and the
 * workbench renders Markdown safely. Without them a preview is plain text and
 * the attachments field is left out. */
export interface IHitchQuillFormHost {
	renderMarkdown?(text: string, target: HTMLElement): void;
	attach?(op: HitchQuillAttachOp, args?: IHitchQuillAttachArgs): Promise<readonly IHitchQuillAttachment[] | undefined>;
}

/** The answers of the fields shown when the main button was pressed; undefined for Cancel. */
export type HitchQuillFormResult = { values: Record<string, string> } | undefined;

export function showHitchQuillForm(host: HTMLElement, request: IHitchQuillFormRequest, formHost: IHitchQuillFormHost = {}): Promise<HitchQuillFormResult> {
	closeOpen?.();
	const doc = host.ownerDocument;
	return new Promise<HitchQuillFormResult>(resolve => {
		const returnFocus = doc.activeElement as HTMLElement | null;
		const scrim = make(doc, 'div', 'hq-menu-scrim hq-prompt-scrim hq-form-scrim');
		const panel = make(doc, 'div', 'hq-menu hq-prompt hq-form');
		panel.setAttribute('role', 'dialog');
		panel.setAttribute('aria-modal', 'true');
		scrim.append(panel);

		const heading = make(doc, 'div', 'hq-prompt-title', request.title);
		heading.id = 'hq-form-title';
		panel.setAttribute('aria-labelledby', heading.id);
		panel.append(heading);
		if (request.prompt && request.prompt !== request.title) {
			const body = make(doc, 'div', 'hq-prompt-body', request.prompt);
			body.id = 'hq-form-body';
			panel.setAttribute('aria-describedby', body.id);
			panel.append(body);
		}

		type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
		const rows: { field: IHitchQuillFormField; wrap: HTMLElement; control: Control; error: HTMLElement }[] = [];
		const fields = make(doc, 'div', 'hq-form-fields');
		let attachments: AttachmentBox | undefined;
		let dirty = false;
		for (const [index, field] of request.fields.entries()) {
			if (field.type === 'attachments' && !formHost.attach) {
				continue;
			}
			const wrap = make(doc, 'div', 'hq-form-field');
			const id = `hq-form-field-${index}`;
			const label = make(doc, 'label', 'hq-form-label', field.label);
			label.htmlFor = id;
			if (field.optional) {
				label.append(make(doc, 'span', 'hq-form-optional', ' (optional)'));
			}
			let control: Control;
			let shownControl: HTMLElement | undefined;
			if (field.type === 'attachments') {
				attachments = attachmentBox(doc, formHost, request.attached ?? [], () => {
					dirty = true;
				});
				control = attachments.value;
				shownControl = attachments.element;
			} else if (field.type === 'select') {
				const select = make(doc, 'select', 'hq-prompt-input hq-form-select');
				for (const option of field.options ?? []) {
					const element = make(doc, 'option', undefined, option.label);
					element.value = option.value;
					if (option.description) {
						element.title = option.description;
					}
					select.append(element);
				}
				select.value = field.value ?? field.options?.[0]?.value ?? '';
				control = select;
			} else if (field.type === 'textarea') {
				const area = make(doc, 'textarea', 'hq-prompt-input hq-form-textarea');
				area.rows = field.rows ?? 4;
				area.value = field.value ?? '';
				area.placeholder = field.placeholder ?? '';
				area.spellcheck = !field.code;
				if (field.code) {
					area.classList.add('code');
				}
				control = area;
				if (field.editor) {
					shownControl = markdownEditor(doc, area, field.editor.limit, formHost);
					panel.classList.add('wide');
				}
			} else {
				const input = make(doc, 'input', 'hq-prompt-input');
				input.type = field.type === 'password' ? 'password' : 'text';
				input.value = field.value ?? '';
				input.placeholder = field.placeholder ?? '';
				input.spellcheck = false;
				input.autocomplete = 'off';
				control = input;
			}
			control.id = id;
			const error = make(doc, 'div', 'hq-prompt-error');
			error.id = `${id}-error`;
			error.setAttribute('aria-live', 'polite');
			const refused = request.errors?.[field.id];
			if (refused) {
				error.textContent = refused;
				control.setAttribute('aria-invalid', 'true');
			}
			const described = [error.id];
			wrap.append(label, shownControl ?? control);
			if (field.hint) {
				const hint = make(doc, 'div', 'hq-form-hint', field.hint);
				hint.id = `${id}-hint`;
				described.unshift(hint.id);
				wrap.append(hint);
			}
			control.setAttribute('aria-describedby', described.join(' '));
			wrap.append(error);
			fields.append(wrap);
			rows.push({ field, wrap, control, error });
		}
		panel.append(fields);

		const byId = new Map(rows.map(row => [row.field.id, row]));
		const shown = (field: IHitchQuillFormField): boolean => {
			const when = field.showWhen;
			if (!when) {
				return true;
			}
			const other = byId.get(when.field);
			if (!other || !shown(other.field)) {
				return false;
			}
			const value = other.control.value;
			return when.equals !== undefined ? value === when.equals : when.notEquals !== undefined ? value !== when.notEquals : true;
		};
		const values = (): Record<string, string> => {
			const out: Record<string, string> = {};
			for (const row of rows) {
				if (shown(row.field)) {
					out[row.field.id] = row.control.value;
				}
			}
			return out;
		};
		const start = JSON.stringify(rows.map(row => row.control.value));

		const actions = make(doc, 'div', 'hq-prompt-actions');
		const cancel = make(doc, 'button', 'hq-prompt-button', 'Cancel');
		cancel.type = 'button';
		cancel.addEventListener('click', () => finish(undefined));
		const ok = make(doc, 'button', 'hq-prompt-button primary', request.accept || 'Save');
		ok.type = 'button';
		ok.addEventListener('click', () => submit());
		actions.append(cancel, ok);
		panel.append(actions);

		const refresh = () => {
			let ready = true;
			for (const row of rows) {
				const visible = shown(row.field);
				row.wrap.hidden = !visible;
				if (visible && !row.field.optional && row.field.type !== 'select' && row.field.type !== 'attachments' && !row.control.value.trim()) {
					ready = false;
				}
			}
			ok.disabled = !ready;
		};
		const submit = () => {
			refresh();
			if (!ok.disabled) {
				finish({ values: values() });
			}
		};

		let settled = false;
		const finish = (result: HitchQuillFormResult) => {
			if (settled) {
				return;
			}
			settled = true;
			closeOpen = undefined;
			doc.removeEventListener('keydown', onKey, true);
			attachments?.dispose();
			scrim.remove();
			if (!result && returnFocus?.isConnected) {
				returnFocus.focus();
			}
			resolve(result);
		};
		closeOpen = () => finish(undefined);

		const focusable = () => [...panel.querySelectorAll<HTMLElement>('input, select, textarea, button')]
			.filter(element => !element.closest('[hidden]') && !(element as HTMLButtonElement).disabled);
		const onKey = (event: KeyboardEvent) => {
			const active = doc.activeElement;
			if (event.key === 'Escape' && attachments?.closeLarger()) {
				// Escape puts the larger picture away, not the whole form.
				event.preventDefault();
				event.stopPropagation();
			} else if (event.key === 'Escape') {
				event.preventDefault();
				event.stopPropagation();
				finish(undefined);
			} else if (event.key === 'Enter' && (active instanceof HTMLInputElement || ((event.metaKey || event.ctrlKey) && active instanceof HTMLTextAreaElement))) {
				// Enter in a line, or ⌘Enter in a text area, presses the main button.
				event.preventDefault();
				event.stopPropagation();
				submit();
			} else if (event.key === 'Tab') {
				const all = focusable();
				const at = all.indexOf(active as HTMLElement);
				event.preventDefault();
				event.stopPropagation();
				const next = event.shiftKey ? (at <= 0 ? all.length - 1 : at - 1) : (at + 1) % all.length;
				all[next]?.focus();
			}
		};
		doc.addEventListener('keydown', onKey, true);
		// A click beside the form is Cancel only while nothing was changed.
		scrim.addEventListener('mousedown', event => {
			if (event.target !== scrim) {
				return;
			}
			if (dirty || JSON.stringify(rows.map(row => row.control.value)) !== start) {
				event.preventDefault();
				return;
			}
			finish(undefined);
		});
		for (const row of rows) {
			const changed = () => {
				if (row.error.textContent) {
					row.error.textContent = '';
					row.control.removeAttribute('aria-invalid');
				}
				refresh();
			};
			row.control.addEventListener('input', changed);
			row.control.addEventListener('change', changed);
		}

		attachments?.listen(panel);
		refresh();
		host.append(scrim);
		// Focus the field to fix, else the first one still empty, else the first.
		const open = rows.filter(row => !row.wrap.hidden);
		const first = open.find(row => row.control.getAttribute('aria-invalid'))
			?? open.find(row => row.field.type !== 'select' && row.field.type !== 'attachments' && !row.control.value)
			?? open[0];
		first?.control.focus();
	});
}

interface AttachmentBox {
	readonly element: HTMLElement;
	/** Stands in for a control: the field has no typed value of its own. */
	readonly value: HTMLInputElement;
	/** Paste and drop files anywhere on the form, like a chat prompt. */
	listen(panel: HTMLElement): void;
	/** Puts away the larger picture; false when none was open. */
	closeLarger(): boolean;
	dispose(): void;
}

function toBase64(buffer: ArrayBuffer): string {
	const bytes = new Uint8Array(buffer);
	let binary = '';
	for (let offset = 0; offset < bytes.length; offset += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
	}
	return btoa(binary);
}

const FILE_DRAG_TYPES = ['Files', 'CodeFiles', 'ResourceURLs', 'text/uri-list', 'application/vnd.code.uri-list'];

/** "Attach files or images…", then a chip (or thumbnail) per file with ×. The
 * extension keeps the files; each change answers with the list as it is now. */
function attachmentBox(doc: Document, formHost: IHitchQuillFormHost, initial: readonly IHitchQuillAttachment[], changed: () => void): AttachmentBox {
	const element = make(doc, 'div', 'hq-form-attach');
	const add = make(doc, 'button', 'hq-prompt-button', 'Attach files or images…');
	add.type = 'button';
	const list = make(doc, 'ul', 'hq-form-attach-list');
	list.setAttribute('aria-label', 'Attached files and images');
	const status = make(doc, 'div', 'hq-prompt-error');
	status.setAttribute('aria-live', 'polite');
	element.append(add, list, status);
	const value = make(doc, 'input');
	value.type = 'hidden';
	value.value = '';
	let larger: HTMLElement | undefined;
	let opener: HTMLElement | undefined;
	const closeLarger = (): boolean => {
		if (!larger) {
			return false;
		}
		larger.remove();
		larger = undefined;
		opener?.focus();
		return true;
	};
	const showLarger = (item: IHitchQuillAttachment, from: HTMLElement) => {
		closeLarger();
		opener = from;
		const view = make(doc, 'div', 'hq-form-larger');
		view.setAttribute('role', 'dialog');
		view.setAttribute('aria-label', item.label);
		const picture = make(doc, 'img');
		picture.src = item.dataUrl ?? '';
		picture.alt = item.label;
		const bar = make(doc, 'div', 'hq-form-larger-bar');
		const close = make(doc, 'button', 'hq-prompt-button', 'Close');
		close.type = 'button';
		close.addEventListener('click', () => closeLarger());
		bar.append(make(doc, 'span', undefined, item.label), close);
		view.append(picture, bar);
		view.addEventListener('mousedown', event => {
			if (event.target === view) {
				event.stopPropagation();
				closeLarger();
			}
		});
		larger = view;
		element.closest('.hq-form')?.append(view);
		close.focus();
	};
	const run = async (op: HitchQuillAttachOp, args?: IHitchQuillAttachArgs) => {
		status.textContent = '';
		try {
			const items = await formHost.attach?.(op, args);
			if (items) {
				draw(items);
				changed();
			}
		} catch {
			status.textContent = 'That could not be attached. Try again.';
		}
	};
	const draw = (items: readonly IHitchQuillAttachment[]) => {
		list.replaceChildren(...items.map(item => {
			const picture = item.kind === 'image' && item.dataUrl;
			const row = make(doc, 'li', picture ? 'hq-form-thumb' : `hq-form-chip${item.kind === 'failed' ? ' failed' : ''}`);
			if (picture) {
				const open = make(doc, 'button', 'hq-form-thumb-open');
				open.type = 'button';
				open.setAttribute('aria-label', `Open ${item.label}`);
				const image = make(doc, 'img');
				image.src = item.dataUrl ?? '';
				image.alt = item.label;
				open.append(image);
				open.addEventListener('click', () => showLarger(item, open));
				row.append(open);
			} else {
				row.append(make(doc, 'span', 'hq-form-chip-name', item.label));
				if (item.note) {
					row.append(make(doc, 'span', 'hq-form-chip-note', item.note));
				}
			}
			const remove = make(doc, 'button', 'hq-form-chip-x', '×');
			remove.type = 'button';
			remove.setAttribute('aria-label', `Remove ${item.label}`);
			remove.addEventListener('click', () => void run('remove', { id: item.id }));
			row.append(remove);
			return row;
		}));
	};
	const send = async (file: File, fallback: string) => {
		const name = file.name || fallback;
		let dataBase64: string;
		try {
			dataBase64 = toBase64(await file.arrayBuffer());
		} catch {
			status.textContent = `${name} could not be read.`;
			return;
		}
		await (file.type.startsWith('image/') ? run('image', { name, mimeType: file.type, dataBase64 }) : run('bytes', { name, dataBase64 }));
	};
	add.addEventListener('click', () => void run('pick'));
	draw(initial);
	const cleanups: (() => void)[] = [];
	return {
		element,
		value,
		closeLarger,
		listen(panel) {
			const onPaste = (event: ClipboardEvent) => {
				const files = [...(event.clipboardData?.items ?? [])]
					.filter(item => item.kind === 'file')
					.map(item => item.getAsFile())
					.filter((file): file is File => Boolean(file));
				if (!files.length) {
					return;
				}
				event.preventDefault();
				for (const file of files) {
					void send(file, file.type.startsWith('image/') ? 'Pasted image' : 'Pasted file');
				}
			};
			const isFiles = (event: DragEvent) => [...(event.dataTransfer?.types ?? [])].some(type => FILE_DRAG_TYPES.includes(type));
			const onOver = (event: DragEvent) => {
				if (isFiles(event) && event.dataTransfer) {
					event.preventDefault();
					event.dataTransfer.dropEffect = 'copy';
					panel.classList.add('dropping');
				}
			};
			const onLeave = (event: DragEvent) => {
				if (!panel.contains(event.relatedTarget as Node | null)) {
					panel.classList.remove('dropping');
				}
			};
			const onDrop = (event: DragEvent) => {
				if (!isFiles(event) || !event.dataTransfer) {
					return;
				}
				event.preventDefault();
				event.stopPropagation();
				panel.classList.remove('dropping');
				const uris = (event.dataTransfer.getData('application/vnd.code.uri-list') || event.dataTransfer.getData('text/uri-list'))
					.split(/\r?\n/)
					.map(line => line.trim())
					.filter(line => line && !line.startsWith('#'));
				if (uris.length) {
					void run('uris', { uris });
					return;
				}
				for (const file of event.dataTransfer.files) {
					void send(file, 'Dropped file');
				}
			};
			panel.addEventListener('paste', onPaste);
			panel.addEventListener('dragover', onOver);
			panel.addEventListener('dragleave', onLeave);
			panel.addEventListener('drop', onDrop);
			cleanups.push(() => {
				panel.removeEventListener('paste', onPaste);
				panel.removeEventListener('dragover', onOver);
				panel.removeEventListener('dragleave', onLeave);
				panel.removeEventListener('drop', onDrop);
			});
		},
		dispose() {
			closeLarger();
			for (const cleanup of cleanups.splice(0)) {
				cleanup();
			}
		},
	};
}

/** Raw Markdown on the left (text past `limit` in red), the rendered result on
 * the right, and a live count underneath. */
function markdownEditor(doc: Document, area: HTMLTextAreaElement, limit: number, formHost: IHitchQuillFormHost): HTMLElement {
	const fmt = (n: number) => n.toLocaleString('en-US');
	area.classList.add('code', 'hq-form-overlay');
	area.spellcheck = false;
	const mirror = make(doc, 'div', 'hq-form-mirror code');
	mirror.setAttribute('aria-hidden', 'true');
	const pane = make(doc, 'div', 'hq-form-pane');
	pane.append(mirror, area);
	const preview = make(doc, 'div', 'hq-form-preview');
	preview.setAttribute('aria-label', 'Rendered preview');
	const split = make(doc, 'div', 'hq-form-split');
	split.append(pane, preview);
	const count = make(doc, 'div', 'hq-form-count');
	count.setAttribute('role', 'status');
	const box = make(doc, 'div', 'hq-form-editor');
	box.append(split, count);
	const draw = (target: HTMLElement, text: string) => {
		if (formHost.renderMarkdown) {
			formHost.renderMarkdown(text, target);
		} else {
			target.textContent = text;
			target.classList.add('plain');
		}
	};
	const render = (inside: string, over: string) => {
		const shown = make(doc, 'div', 'hq-form-preview-body');
		draw(shown, inside);
		const parts: HTMLElement[] = [shown];
		if (over) {
			const rest = make(doc, 'div', 'hq-form-preview-over');
			rest.append(make(doc, 'p', 'hq-form-preview-note', `Past ${fmt(limit)} characters. HitchQuill won't read this.`));
			const body = make(doc, 'div');
			draw(body, over);
			rest.append(body);
			parts.push(rest);
		}
		preview.replaceChildren(...parts);
	};
	let timer: ReturnType<typeof setTimeout> | undefined;
	const update = (now: boolean) => {
		const text = area.value;
		const inside = text.slice(0, limit);
		const over = text.slice(limit);
		mirror.replaceChildren(doc.createTextNode(inside), ...(over ? [make(doc, 'mark', 'hq-form-over', over)] : []), doc.createTextNode('\n'));
		mirror.scrollTop = area.scrollTop;
		count.dataset.over = String(Boolean(over));
		count.textContent = over
			? `${fmt(text.length)} / ${fmt(limit)} characters · ${fmt(over.length)} over, not read by HitchQuill`
			: `${fmt(text.length)} / ${fmt(limit)} characters · ${fmt(limit - text.length)} left`;
		// The preview waits for a pause in typing: rendering a long memory on
		// every key would lag the text box.
		clearTimeout(timer);
		if (now) {
			render(inside, over);
		} else {
			timer = setTimeout(() => render(inside, over), 150);
		}
	};
	area.addEventListener('input', () => update(false));
	area.addEventListener('scroll', () => {
		mirror.scrollTop = area.scrollTop;
	});
	update(true);
	return box;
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
