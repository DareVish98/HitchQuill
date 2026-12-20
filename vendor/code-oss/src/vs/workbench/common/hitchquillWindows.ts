/*---------------------------------------------------------------------------------------------
 *  HitchQuill: dedicated editor windows.
 *
 *  HitchQuill shows a few single-editor surfaces (the Grid, the Library, a chat
 *  popped out with "Open in New Window") in an auxiliary window of their own
 *  instead of a tab in the main window. Each surface has a stable key
 *  ("grid", "library", "chat:<draftId>") and gets at most one window per key.
 *
 *  This module is deliberately dependency free (no imports) so that the
 *  window-key registry and the bounds helpers can be unit tested outside the
 *  workbench (see apps/hitchquill-code/test/editor-windows.test.mjs). The
 *  workbench wiring lives in
 *  `workbench/browser/parts/editor/hitchquillEditorWindows.ts` and
 *  `auxiliaryEditorPart.ts`.
 *--------------------------------------------------------------------------------------------*/

/** What a dedicated window is for. Persisted with the auxiliary window state. */
export interface IHitchQuillWindowDescriptor {
	/** Stable identity, e.g. `grid`, `library`, `chat:<draftId>`. */
	readonly key: string;
	/** Native window title, e.g. `HitchQuill Grid · my-repo`. */
	readonly title: string;
	/**
	 * Where the window's size and position are remembered between sessions:
	 * `workspace` (per folder), `global` (per profile) or `false` (never).
	 */
	readonly persist?: 'workspace' | 'global' | false;
	/**
	 * A small companion window (Mini HQ) that may be narrower than the
	 * editor's usual minimum. See `HITCHQUILL_SMALL_WINDOW_MIN_SIZE`.
	 */
	readonly small?: boolean;
}

export interface IHitchQuillWindowBounds {
	readonly x?: number;
	readonly y?: number;
	readonly width: number;
	readonly height: number;
}

export interface IHitchQuillWorkArea {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

/** Smallest window a dedicated surface is opened at. */
export const HITCHQUILL_WINDOW_MIN_SIZE = { width: 480, height: 360 } as const;

/** Smallest size of a small companion window (Mini HQ). */
export const HITCHQUILL_SMALL_WINDOW_MIN_SIZE = { width: 260, height: 200 } as const;

/** How much of a window must stay on a display to count as visible. */
export const HITCHQUILL_WINDOW_VISIBLE_MARGIN = 128;

/** Activity-bar entries that run a command instead of opening a side bar view. */
export const HITCHQUILL_LAUNCHER_CONTAINERS: { readonly [viewContainerId: string]: string } = {
	'workbench.view.extension.hitchquillGrid': 'hitchquill.openAgentsWorkspace',
	'workbench.view.extension.hitchquillLibrary': 'hitchquill.openLibrary',
};

/** The command an activity-bar entry runs instead of opening its view container. */
export function hitchquillLauncherCommand(viewContainerId: string): string | undefined {
	return Object.prototype.hasOwnProperty.call(HITCHQUILL_LAUNCHER_CONTAINERS, viewContainerId) ? HITCHQUILL_LAUNCHER_CONTAINERS[viewContainerId] : undefined;
}

export function hitchquillWindowStorageKey(key: string): string {
	return `hitchquill.editorWindow.bounds.${key}`;
}

export function isHitchQuillWindowKey(value: unknown): value is string {
	return typeof value === 'string' && /^[a-z][\w.-]*(?::[\w.-]+)?$/i.test(value) && value.length <= 200;
}

/**
 * Normalises a descriptor received from an extension command or from
 * persisted state. Returns `undefined` when it is unusable.
 */
export function toHitchQuillWindowDescriptor(value: unknown): IHitchQuillWindowDescriptor | undefined {
	if (!value || typeof value !== 'object') {
		return undefined;
	}
	const candidate = value as { key?: unknown; title?: unknown; persist?: unknown; small?: unknown };
	if (!isHitchQuillWindowKey(candidate.key)) {
		return undefined;
	}
	const title = typeof candidate.title === 'string' && candidate.title.trim() ? candidate.title.trim().slice(0, 200) : candidate.key;
	const persist = candidate.persist === 'workspace' || candidate.persist === 'global' ? candidate.persist : false;
	return candidate.small === true ? { key: candidate.key, title, persist, small: true } : { key: candidate.key, title, persist };
}

/**
 * One window per key. The registry maps keys to the auxiliary window ids
 * that currently show them, and back.
 */
export class HitchQuillWindowRegistry {

	private readonly byKey = new Map<string, number>();
	private readonly byWindow = new Map<number, IHitchQuillWindowDescriptor>();
	private readonly listeners = new Set<(windowId: number) => void>();

	/**
	 * Claims `descriptor.key` for `windowId`. A key that is already claimed
	 * by another live window is not stolen: the call returns `false` and the
	 * caller should focus that window instead.
	 */
	register(windowId: number, descriptor: IHitchQuillWindowDescriptor): boolean {
		const owner = this.byKey.get(descriptor.key);
		if (owner !== undefined && owner !== windowId) {
			return false;
		}
		const previous = this.byWindow.get(windowId);
		if (previous && previous.key !== descriptor.key) {
			this.byKey.delete(previous.key);
		}
		this.byKey.set(descriptor.key, windowId);
		this.byWindow.set(windowId, descriptor);
		this.fire(windowId);
		return true;
	}

	/** Updates the title of an already registered window. */
	retitle(key: string, title: string): void {
		const windowId = this.byKey.get(key);
		const descriptor = windowId === undefined ? undefined : this.byWindow.get(windowId);
		if (windowId === undefined || !descriptor || !title || descriptor.title === title) {
			return;
		}
		this.byWindow.set(windowId, { ...descriptor, title });
		this.fire(windowId);
	}

	unregister(windowId: number): void {
		const descriptor = this.byWindow.get(windowId);
		if (!descriptor) {
			return;
		}
		this.byWindow.delete(windowId);
		if (this.byKey.get(descriptor.key) === windowId) {
			this.byKey.delete(descriptor.key);
		}
		this.fire(windowId);
	}

	windowFor(key: string): number | undefined {
		return this.byKey.get(key);
	}

	descriptorFor(windowId: number): IHitchQuillWindowDescriptor | undefined {
		return this.byWindow.get(windowId);
	}

	/** True for a window that holds exactly one HitchQuill surface. */
	isDedicated(windowId: number): boolean {
		return this.byWindow.has(windowId);
	}

	keys(): string[] {
		return [...this.byKey.keys()];
	}

	onDidChange(listener: (windowId: number) => void): { dispose(): void } {
		this.listeners.add(listener);
		return { dispose: () => this.listeners.delete(listener) };
	}

	private fire(windowId: number): void {
		for (const listener of [...this.listeners]) {
			try {
				listener(windowId);
			} catch {
				// a faulty listener must not break window bookkeeping
			}
		}
	}
}

/** The workbench-wide registry. */
export const hitchquillWindows = new HitchQuillWindowRegistry();

function finite(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value);
}

/** Reads bounds written by `JSON.stringify(bounds)`; rejects anything odd. */
export function parseHitchQuillWindowBounds(raw: string | undefined): IHitchQuillWindowBounds | undefined {
	if (!raw) {
		return undefined;
	}
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!value || typeof value !== 'object') {
		return undefined;
	}
	const { x, y, width, height } = value as Record<string, unknown>;
	if (!finite(width) || !finite(height) || width <= 0 || height <= 0) {
		return undefined;
	}
	return finite(x) && finite(y) ? { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) } : { width: Math.round(width), height: Math.round(height) };
}

function overlap(bounds: Required<IHitchQuillWindowBounds>, area: IHitchQuillWorkArea): number {
	const width = Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x);
	const height = Math.min(bounds.y + bounds.height, area.y + area.height) - Math.max(bounds.y, area.y);
	return width > 0 && height > 0 ? width * height : 0;
}

/**
 * Keeps a remembered window on screen:
 * - never smaller than `min`, never larger than the display it lands on;
 * - placed on the display it overlaps most (or the first display when it
 *   overlaps none, e.g. after a monitor was unplugged);
 * - pulled in so that at least `margin` pixels stay visible on that display
 *   and its top edge (the title bar) is never above the work area.
 *
 * With no known work areas only the size is sanitised and the position is
 * left to the window manager.
 */
export function clampHitchQuillWindowBounds(
	bounds: IHitchQuillWindowBounds,
	workAreas: readonly IHitchQuillWorkArea[],
	min: { readonly width: number; readonly height: number } = HITCHQUILL_WINDOW_MIN_SIZE,
	margin = HITCHQUILL_WINDOW_VISIBLE_MARGIN,
): IHitchQuillWindowBounds {
	let width = Math.max(Math.round(finite(bounds.width) ? bounds.width : min.width), min.width);
	let height = Math.max(Math.round(finite(bounds.height) ? bounds.height : min.height), min.height);
	const areas = workAreas.filter(area => finite(area.x) && finite(area.y) && finite(area.width) && finite(area.height) && area.width > 0 && area.height > 0);
	if (!areas.length) {
		return finite(bounds.x) && finite(bounds.y) ? { x: Math.round(bounds.x), y: Math.round(bounds.y), width, height } : { width, height };
	}

	if (!finite(bounds.x) || !finite(bounds.y)) {
		// No position: centre on the first (primary) display.
		const area = areas[0];
		width = Math.min(width, area.width);
		height = Math.min(height, area.height);
		return { x: Math.round(area.x + (area.width - width) / 2), y: Math.round(area.y + (area.height - height) / 2), width, height };
	}

	const placed = { x: Math.round(bounds.x), y: Math.round(bounds.y), width, height };
	let best = areas[0];
	let bestOverlap = -1;
	for (const area of areas) {
		const value = overlap(placed, area);
		if (value > bestOverlap) {
			best = area;
			bestOverlap = value;
		}
	}

	width = Math.min(width, best.width);
	height = Math.min(height, best.height);
	if (bestOverlap <= 0) {
		// Off every display: centre on the primary one.
		return { x: Math.round(best.x + (best.width - width) / 2), y: Math.round(best.y + (best.height - height) / 2), width, height };
	}

	const visible = Math.min(margin, width, height);
	let x = Math.min(Math.max(placed.x, best.x - width + visible), best.x + best.width - visible);
	let y = Math.min(Math.max(placed.y, best.y), best.y + best.height - visible);
	x = Math.round(x);
	y = Math.round(y);
	return { x, y, width, height };
}
