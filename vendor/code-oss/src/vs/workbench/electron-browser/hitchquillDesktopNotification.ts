/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CommandsRegistry } from '../../platform/commands/common/commands.js';
import { ServicesAccessor } from '../../platform/instantiation/common/instantiation.js';
import { FocusMode, INativeHostService, IToastResult } from '../../platform/native/common/native.js';

/**
 * A desktop notification that belongs to HitchQuill Code itself.
 *
 * Notifications sent through `osascript` belong to Script Editor, so clicking
 * one opens Script Editor. This uses the app's own native notification, so it
 * carries HitchQuill's name and icon, and a click brings this window forward and
 * tells the caller.
 *
 * `hitchquill.desktopNotify({ id, title, body?, silent? })` resolves once the
 * notification was clicked, closed, replaced (same `id`) or timed out, with
 * `{ supported, clicked, error? }`. The caller decides what a click does.
 */
export const HITCHQUILL_DESKTOP_NOTIFY = 'hitchquill.desktopNotify';

/** macOS does not always report a banner that slid away; stop waiting for it. */
const NOTIFICATION_LIFETIME_MS = 10 * 60 * 1000;
const MAX_TITLE = 120;
const MAX_BODY = 400;

interface IHitchQuillDesktopNotification {
	readonly id: string;
	readonly title: string;
	readonly body?: string;
	readonly silent?: boolean;
}

function clamp(value: string, max: number): string {
	return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function isNotification(value: unknown): value is IHitchQuillDesktopNotification {
	const candidate = value as Partial<IHitchQuillDesktopNotification> | undefined;
	return !!candidate
		&& typeof candidate.id === 'string' && candidate.id.length > 0
		&& typeof candidate.title === 'string'
		&& (candidate.body === undefined || typeof candidate.body === 'string');
}

CommandsRegistry.registerCommand(HITCHQUILL_DESKTOP_NOTIFY, async (accessor: ServicesAccessor, options: unknown): Promise<IToastResult> => {
	if (!isNotification(options)) {
		return { supported: false, clicked: false };
	}

	const nativeHostService = accessor.get(INativeHostService);
	const timer = setTimeout(() => nativeHostService.clearToast(options.id), NOTIFICATION_LIFETIME_MS);
	try {
		const result = await nativeHostService.showToast({
			id: options.id,
			title: clamp(options.title, MAX_TITLE),
			body: options.body === undefined ? undefined : clamp(options.body, MAX_BODY),
			silent: options.silent
		});
		if (result.clicked) {
			await nativeHostService.focusWindow({ mode: FocusMode.Force });
		}
		return { supported: result.supported, clicked: result.clicked, error: result.error };
	} finally {
		clearTimeout(timer);
	}
});
