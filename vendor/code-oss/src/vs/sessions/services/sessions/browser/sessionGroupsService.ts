/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { URI } from '../../../../base/common/uri.js';
import { joinPath } from '../../../../base/common/resources.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { ISessionsManagementService } from '../common/sessionsManagement.js';
import { ISession } from '../common/session.js';

/**
 * A user-created group of sessions in the sessions list. Groups render like
 * section headers and can be reordered, renamed and deleted. Their order is
 * owned by the section-order service and is fully user-managed; this type only
 * carries identity, name and creation time. Membership of a session in a group
 * is tracked separately (see {@link ISessionGroupsService}).
 */
export interface ISessionGroup {
	/** Stable identifier (uuid). */
	readonly id: string;
	/** User-provided display name. */
	readonly name: string;
	/** Creation timestamp (ms). Used to evict the oldest empty group and as the default order (newest first). */
	readonly createdAt: number;
	/** Local repository root for a chat folder. Legacy groups have no root. */
	readonly repoRoot?: string;
	readonly parentId?: string;
}

export interface ISessionGroupsChangeEvent {
	/** Groups added, removed, renamed or reordered. */
	readonly groupsChanged: boolean;
	/** Session ids whose group membership changed. */
	readonly membershipChanged: ReadonlySet<string>;
}

/**
 * Service that owns user-created session groups and the mapping of sessions to
 * groups. Legacy groups live in profile storage. Repository chat folders live
 * in each repository's ignored `.hitchquill/chat-folders.json` so both HitchQuill
 * windows share the same local layout. Neither is synced to providers.
 *
 * A session belongs to at most one group. Group membership is independent of
 * where the session renders: a grouped session that becomes pinned or archived
 * is rendered in the Pinned/Done section but retains its membership, so it
 * returns to the group once unpinned/restored.
 */
export interface ISessionGroupsService {
	readonly _serviceBrand: undefined;

	/** Fires when groups or membership change. */
	readonly onDidChange: Event<ISessionGroupsChangeEvent>;

	/**
	 * All groups in display order (including currently-empty ones). The list
	 * view omits groups with no visible members when rendering.
	 */
	getGroups(): ISessionGroup[];

	/** Look up a group by id (including currently-empty groups). */
	getGroup(groupId: string): ISessionGroup | undefined;

	/**
	 * Create a new group with the given name. Returns the created group. When
	 * `memberSessionIds` are given they are added to the new group.
	 */
	createGroup(name: string, memberSessionIds?: Iterable<string>): ISessionGroup;
	createFolder(repoRoot: string, name: string, parentId?: string): ISessionGroup;
	moveFolder(groupId: string, parentId?: string): void;

	/** Rename an existing group. No-op if the group does not exist. */
	renameGroup(groupId: string, name: string): void;

	/** Delete a group and remove all of its members' membership. */
	deleteGroup(groupId: string): void;

	/** Add a session to a group (removing it from any previous group). */
	addToGroup(sessionId: string, groupId: string): void;

	/**
	 * Add multiple sessions to a group at once (removing them from any previous
	 * group), firing a single change event.
	 */
	addToGroup(sessionIds: Iterable<string>, groupId: string): void;

	/** Remove a session from its group, if any. */
	removeFromGroup(sessionId: string): void;

	/** The id of the group the session belongs to, or `undefined`. */
	getGroupOfSession(sessionId: string): string | undefined;

	/** The session ids that belong to the given group. */
	getSessionIdsInGroup(groupId: string): string[];

	/**
	 * Record that the next new session started from the composer should join the
	 * given group. The intent is consumed when a new session is started (sent)
	 * and cleared if the new session is abandoned without sending. No-op when the
	 * group does not exist.
	 */
	setPendingNewSessionGroup(groupId: string): void;
}

export const ISessionGroupsService = createDecorator<ISessionGroupsService>('sessionGroupsService');

interface ISerializedState {
	readonly groups: readonly ISessionGroup[];
	/** sessionId -> groupId */
	readonly membership: Readonly<Record<string, string>>;
}

interface IRepoFolderLayout {
	version: 1;
	folders: { id: string; name: string; parentId?: string; createdAt?: number }[];
	membership: Record<string, string>;
}

export class SessionGroupsService extends Disposable implements ISessionGroupsService {

	declare readonly _serviceBrand: undefined;

	private static readonly STORAGE_KEY = 'sessionsListControl.groups';

	/**
	 * Maximum number of empty groups (no members) retained in storage. When a
	 * new empty group would exceed this, the oldest empty group is evicted.
	 */
	private static readonly MAX_EMPTY_GROUPS = 3;

	private readonly _onDidChange = this._register(new Emitter<ISessionGroupsChangeEvent>());
	readonly onDidChange: Event<ISessionGroupsChangeEvent> = this._onDidChange.event;

	private readonly _groups = new Map<string, ISessionGroup>();
	/** sessionId -> groupId */
	private readonly _membership = new Map<string, string>();
	private readonly _repoLayouts = new Map<string, IRepoFolderLayout>();
	private readonly _repoWatches = new Map<string, { dispose(): void }>();

	/**
	 * Group that the composer's in-progress new session should join once sent,
	 * or `undefined` when there is no pending intent. Set via
	 * {@link setPendingNewSessionGroup} when the user picks "New Session" on a
	 * group header, locked onto a specific draft when that draft is sent, and
	 * cleared if the new session is abandoned.
	 */
	private _pendingNewSessionGroupId: string | undefined;

	/**
	 * Sends in flight: draft (or, after graduation, committed) sessionId ->
	 * groupId. A grouped send is locked here the moment it is dispatched, so a
	 * later intent or a failed/concurrent send can never rebind it. Consumed
	 * when the session is started.
	 */
	private readonly _inFlightSessionGroups = new Map<string, string>();

	constructor(
		@IStorageService private readonly storageService: IStorageService,
		@ISessionsManagementService private readonly sessionsManagementService: ISessionsManagementService,
		@IFileService private readonly fileService: IFileService,
	) {
		super();

		this.load();
		void this.loadRepoFolders();

		this._register(this.sessionsManagementService.onDidChangeSessions(e => {
			void this.loadRepoFolders();
			for (const session of e.added) {
				const repoRoot = this.repoOf(session);
				const folderId = repoRoot ? this._repoLayouts.get(repoRoot)?.membership[this.folderKeyOf(session)] : undefined;
				if (folderId && this._groups.has(folderId)) {
					this._membership.set(session.sessionId, folderId);
				}
			}
			if (e.removed.length === 0) {
				return;
			}
			const changed = new Set<string>();
			const changedRepos = new Set<string>();
			for (const session of e.removed) {
				this._inFlightSessionGroups.delete(session.sessionId);
				const groupId = this._membership.get(session.sessionId);
				const repoRoot = groupId ? this._groups.get(groupId)?.repoRoot : undefined;
				if (repoRoot) {
					delete this.getRepoLayout(repoRoot).membership[this.folderKeyOf(session)];
					changedRepos.add(repoRoot);
				}
				if (this._membership.delete(session.sessionId)) {
					changed.add(session.sessionId);
				}
			}
			for (const repoRoot of changedRepos) {
				void this.saveRepoFolder(repoRoot);
			}
			if (changed.size > 0) {
				const evicted = this.evictExcessEmptyGroups();
				this.save();
				this._onDidChange.fire({ groupsChanged: evicted, membershipChanged: changed });
			}
		}));

		// Lock the pending group onto the specific draft at send-dispatch, before
		// the async start completes, so a later arm or a failed/concurrent send
		// can no longer rebind it. A send into an existing session discards the
		// draft (firing the discard handler below) before this fires.
		this._register(this.sessionsManagementService.onWillSendRequest(session => {
			if (this._pendingNewSessionGroupId === undefined) {
				return;
			}
			this._inFlightSessionGroups.set(session.sessionId, this._pendingNewSessionGroupId);
			this._pendingNewSessionGroupId = undefined;
		}));

		// A draft graduates into a committed session with a new id; follow it.
		this._register(this.sessionsManagementService.onDidReplaceSession(({ from, to }) => {
			if (from.sessionId === to.sessionId) {
				return;
			}
			const groupId = this._inFlightSessionGroups.get(from.sessionId);
			if (groupId !== undefined) {
				this._inFlightSessionGroups.delete(from.sessionId);
				this._inFlightSessionGroups.set(to.sessionId, groupId);
			}
		}));

		// The started session carries the committed id; record its group now.
		this._register(this.sessionsManagementService.onDidStartSession(session => {
			const groupId = this._inFlightSessionGroups.get(session.sessionId);
			if (groupId === undefined) {
				return;
			}
			this._inFlightSessionGroups.delete(session.sessionId);
			if (this._groups.has(groupId)) {
				this.addToGroup(session.sessionId, groupId);
			}
		}));

		// Abandoning the composer draft drops the not-yet-dispatched intent so it
		// never binds an unrelated session created later.
		this._register(this.sessionsManagementService.onDidDiscardNewSession(() => {
			this._pendingNewSessionGroupId = undefined;
		}));
	}

	getGroups(): ISessionGroup[] {
		return this.sortGroups([...this._groups.values()]);
	}

	getGroup(groupId: string): ISessionGroup | undefined {
		return this._groups.get(groupId);
	}

	createGroup(name: string, memberSessionIds?: Iterable<string>): ISessionGroup {
		const memberIds = memberSessionIds ? [...memberSessionIds] : [];
		const roots = new Set(memberIds.map(id => this.repoForSession(id)));
		if (memberIds.length > 0 && roots.size === 1) {
			const root = [...roots][0];
			if (root) {
				const folder = this.createFolder(root, name);
				this.addToGroup(memberIds, folder.id);
				return folder;
			}
		}
		const group: ISessionGroup = { id: generateUuid(), name, createdAt: Date.now() };
		this._groups.set(group.id, group);

		const membershipChanged = new Set<string>();
		if (memberSessionIds) {
			for (const sessionId of memberSessionIds) {
				this.setMembership(sessionId, group.id, membershipChanged);
			}
		}

		this.evictExcessEmptyGroups();
		this.save();
		this._onDidChange.fire({ groupsChanged: true, membershipChanged });
		return group;
	}

	createFolder(repoRoot: string, name: string, parentId?: string): ISessionGroup {
		if (parentId && this._groups.get(parentId)?.repoRoot !== repoRoot) {
			throw new Error('Invalid parent folder');
		}
		const group: ISessionGroup = { id: generateUuid(), name: name.trim(), parentId, repoRoot, createdAt: Date.now() };
		if (!group.name) {
			throw new Error('A folder name is required');
		}
		this._groups.set(group.id, group);
		this.getRepoLayout(repoRoot).folders.push({ id: group.id, name: group.name, parentId, createdAt: group.createdAt });
		void this.saveRepoFolder(repoRoot);
		this._onDidChange.fire({ groupsChanged: true, membershipChanged: new Set() });
		return group;
	}

	moveFolder(groupId: string, parentId?: string): void {
		const group = this._groups.get(groupId);
		if (!group?.repoRoot || (parentId && this._groups.get(parentId)?.repoRoot !== group.repoRoot)) {
			return;
		}
		let ancestor = parentId;
		while (ancestor) {
			if (ancestor === groupId) {
				return;
			}
			ancestor = this._groups.get(ancestor)?.parentId;
		}
		this._groups.set(groupId, { ...group, parentId });
		const folder = this.getRepoLayout(group.repoRoot).folders.find(item => item.id === groupId);
		if (folder) {
			folder.parentId = parentId;
		}
		void this.saveRepoFolder(group.repoRoot);
		this._onDidChange.fire({ groupsChanged: true, membershipChanged: new Set() });
	}

	renameGroup(groupId: string, name: string): void {
		const group = this._groups.get(groupId);
		if (!group || group.name === name) {
			return;
		}
		this._groups.set(groupId, { ...group, name });
		if (group.repoRoot) {
			const folder = this.getRepoLayout(group.repoRoot).folders.find(item => item.id === groupId);
			if (folder) {
				folder.name = name;
			}
			void this.saveRepoFolder(group.repoRoot);
		} else {
		this.save();
		}
		this._onDidChange.fire({ groupsChanged: true, membershipChanged: new Set() });
	}

	deleteGroup(groupId: string): void {
		const group = this._groups.get(groupId);
		if (!group) {
			return;
		}
		const deleted = new Set([groupId]);
		if (group.repoRoot) {
			for (let size = -1; size !== deleted.size;) {
				size = deleted.size;
				for (const entry of this._groups.values()) {
					if (entry.parentId && deleted.has(entry.parentId)) {
						deleted.add(entry.id);
					}
				}
			}
			const layout = this.getRepoLayout(group.repoRoot);
			layout.folders = layout.folders.filter(entry => !deleted.has(entry.id));
			for (const id of Object.keys(layout.membership)) {
				if (deleted.has(layout.membership[id])) {
					delete layout.membership[id];
				}
			}
			void this.saveRepoFolder(group.repoRoot);
		}
		for (const id of deleted) {
			this._groups.delete(id);
		}
		if (this._pendingNewSessionGroupId === groupId) {
			this._pendingNewSessionGroupId = undefined;
		}
		for (const [sessionId, gid] of this._inFlightSessionGroups) {
			if (deleted.has(gid)) {
				this._inFlightSessionGroups.delete(sessionId);
			}
		}
		const membershipChanged = new Set<string>();
		for (const [sessionId, gid] of this._membership) {
			if (deleted.has(gid)) {
				this._membership.delete(sessionId);
				membershipChanged.add(sessionId);
			}
		}
		if (!group.repoRoot) {
			this.save();
		}
		this._onDidChange.fire({ groupsChanged: true, membershipChanged });
	}

	addToGroup(sessionIdOrIds: string | Iterable<string>, groupId: string): void {
		const group = this._groups.get(groupId);
		if (!group) {
			return;
		}
		const sessionIds = typeof sessionIdOrIds === 'string' ? [sessionIdOrIds] : sessionIdOrIds;
		const membershipChanged = new Set<string>();
		for (const sessionId of sessionIds) {
			if (group.repoRoot && this.repoForSession(sessionId) !== group.repoRoot) {
				continue;
			}
			this.setMembership(sessionId, groupId, membershipChanged);
			if (group.repoRoot) {
				this.getRepoLayout(group.repoRoot).membership[this.folderKey(sessionId)] = groupId;
			}
		}
		if (membershipChanged.size === 0) {
			return;
		}
		const evicted = this.evictExcessEmptyGroups();
		if (group.repoRoot) {
			void this.saveRepoFolder(group.repoRoot);
		} else {
			this.save();
		}
		this._onDidChange.fire({ groupsChanged: evicted, membershipChanged });
	}

	removeFromGroup(sessionId: string): void {
		const groupId = this._membership.get(sessionId);
		if (!this._membership.delete(sessionId)) {
			return;
		}
		const evicted = this.evictExcessEmptyGroups();
		const repoRoot = groupId ? this._groups.get(groupId)?.repoRoot : undefined;
		if (repoRoot) {
			delete this.getRepoLayout(repoRoot).membership[this.folderKey(sessionId)];
			void this.saveRepoFolder(repoRoot);
		} else {
			this.save();
		}
		this._onDidChange.fire({ groupsChanged: evicted, membershipChanged: new Set([sessionId]) });
	}

	getGroupOfSession(sessionId: string): string | undefined {
		return this._membership.get(sessionId);
	}

	getSessionIdsInGroup(groupId: string): string[] {
		const result: string[] = [];
		for (const [sessionId, gid] of this._membership) {
			if (gid === groupId) {
				result.push(sessionId);
			}
		}
		return result;
	}

	setPendingNewSessionGroup(groupId: string): void {
		this._pendingNewSessionGroupId = this._groups.has(groupId) ? groupId : undefined;
	}

	// -- Helpers --

	private setMembership(sessionId: string, groupId: string, changed: Set<string>): void {
		if (this._membership.get(sessionId) !== groupId) {
			const oldGroup = this._groups.get(this._membership.get(sessionId) ?? '');
			if (oldGroup?.repoRoot) {
				delete this.getRepoLayout(oldGroup.repoRoot).membership[this.folderKey(sessionId)];
				void this.saveRepoFolder(oldGroup.repoRoot);
			}
			this._membership.set(sessionId, groupId);
			changed.add(sessionId);
		}
	}

	private hasMembers(groupId: string): boolean {
		for (const gid of this._membership.values()) {
			if (gid === groupId) {
				return true;
			}
		}
		return false;
	}

	/**
	 * Keep at most {@link MAX_EMPTY_GROUPS} groups with no members, evicting the
	 * oldest empty groups (by `createdAt`) beyond that cap. Returns whether any
	 * group was deleted.
	 */
	private evictExcessEmptyGroups(): boolean {
		const empty = [...this._groups.values()]
			.filter(group => !group.repoRoot && !this.hasMembers(group.id))
			.sort((a, b) => a.createdAt - b.createdAt);
		let deleted = false;
		for (let i = 0; i < empty.length - SessionGroupsService.MAX_EMPTY_GROUPS; i++) {
			this._groups.delete(empty[i].id);
			deleted = true;
		}
		return deleted;
	}

	/**
	 * Sort groups for display as a stable baseline: newest first (by creation
	 * time). The final user-managed order is applied by the section-order
	 * service; this baseline is used where that order is not available.
	 */
	private sortGroups(groups: ISessionGroup[]): ISessionGroup[] {
		return groups.sort((a, b) => b.createdAt - a.createdAt);
	}

	// -- Storage --

	private load(): void {
		const raw = this.storageService.get(SessionGroupsService.STORAGE_KEY, StorageScope.PROFILE);
		if (!raw) {
			return;
		}
		try {
			const parsed = JSON.parse(raw) as Partial<ISerializedState>;
			if (Array.isArray(parsed.groups)) {
				for (const group of parsed.groups) {
					if (group && typeof group.id === 'string' && typeof group.name === 'string') {
						this._groups.set(group.id, {
							id: group.id,
							name: group.name,
							createdAt: typeof group.createdAt === 'number' ? group.createdAt : Date.now(),
						});
					}
				}
			}
			if (parsed.membership && typeof parsed.membership === 'object') {
				for (const [sessionId, groupId] of Object.entries(parsed.membership)) {
					if (typeof groupId === 'string' && this._groups.has(groupId)) {
						this._membership.set(sessionId, groupId);
					}
				}
			}
		} catch {
			// ignore corrupt data
		}
	}

	private save(): void {
		const profileGroups = [...this._groups.values()].filter(group => !group.repoRoot);
		if (profileGroups.length === 0) {
			this.storageService.remove(SessionGroupsService.STORAGE_KEY, StorageScope.PROFILE);
			return;
		}
		const state: ISerializedState = {
			groups: profileGroups,
			membership: Object.fromEntries([...this._membership].filter(([, groupId]) => !this._groups.get(groupId)?.repoRoot)),
		};
		this.storageService.store(SessionGroupsService.STORAGE_KEY, JSON.stringify(state), StorageScope.PROFILE, StorageTarget.USER);
	}

	private repoForSession(sessionId: string): string | undefined {
		const session = this.sessionsManagementService.getSessions().find(item => item.sessionId === sessionId);
		return session ? this.repoOf(session) : undefined;
	}

	private repoOf(session: ISession): string | undefined {
		const uri = session.workspace.get()?.uri;
		return uri?.scheme === 'file' ? uri.fsPath : undefined;
	}

	private folderKey(sessionId: string): string {
		const session = this.sessionsManagementService.getSessions().find(item => item.sessionId === sessionId);
		return session ? this.folderKeyOf(session) : sessionId;
	}

	private folderKeyOf(session: ISession): string {
		if (session.resource.scheme === 'hitchquill-session') {
			return session.resource.path.split('/').filter(Boolean).at(-1) ?? session.sessionId;
		}
		return session.sessionId;
	}

	private folderFile(repoRoot: string): URI {
		return joinPath(URI.file(repoRoot), '.hitchquill', 'chat-folders.json');
	}
	private getRepoLayout(repoRoot: string): IRepoFolderLayout {
		let layout = this._repoLayouts.get(repoRoot);
		if (!layout) {
			layout = { version: 1, folders: [], membership: {} };
			this._repoLayouts.set(repoRoot, layout);
		}
		return layout;
	}

	private async loadRepoFolders(): Promise<void> {
		const roots = new Set(this.sessionsManagementService.getSessions().map(session => this.repoOf(session)).filter((root): root is string => !!root));
		for (const root of roots) {
			if (!this._repoLayouts.has(root)) {
				await this.loadRepoFolder(root);
			}
		}
	}

	private async loadRepoFolder(repoRoot: string): Promise<void> {
		const file = this.folderFile(repoRoot);
		let layout: IRepoFolderLayout = { version: 1, folders: [], membership: {} };
		try {
			const content = (await this.fileService.readFile(file)).value.toString();
			const raw = JSON.parse(content) as Partial<IRepoFolderLayout>;
			if (raw.version !== 1 || !Array.isArray(raw.folders) || !raw.membership || typeof raw.membership !== 'object') {
				return;
			}
			const ids = new Set<string>();
			const folders = raw.folders.filter(folder => {
				if (!folder || typeof folder.id !== 'string' || typeof folder.name !== 'string' || ids.has(folder.id)) {
					return false;
				}
				ids.add(folder.id);
				return true;
			});
			for (const folder of folders) {
				let ancestor = folder.parentId;
				const seen = new Set([folder.id]);
				while (ancestor && ids.has(ancestor) && !seen.has(ancestor)) {
					seen.add(ancestor);
					ancestor = folders.find(item => item.id === ancestor)?.parentId;
				}
				if (ancestor) {
					folder.parentId = undefined;
				}
			}
			layout = { version: 1, folders, membership: raw.membership as Record<string, string> };
		} catch {
			// A missing file means no folders. A transient malformed write leaves
			// the last good layout visible until the next file event.
			if (this._repoLayouts.has(repoRoot) && await this.fileService.exists(file)) {
				return;
			}
		}
		for (const group of this._groups.values()) {
			if (group.repoRoot === repoRoot) {
				this._groups.delete(group.id);
			}
		}
		for (const [sessionId, groupId] of this._membership) {
			if (!this._groups.has(groupId)) {
				this._membership.delete(sessionId);
			}
		}
		this._repoLayouts.set(repoRoot, layout);
		for (const folder of layout.folders) {
			this._groups.set(folder.id, { ...folder, repoRoot, createdAt: typeof folder.createdAt === 'number' ? folder.createdAt : 0 });
		}
		for (const session of this.sessionsManagementService.getSessions()) {
			if (this.repoOf(session) !== repoRoot) {
				continue;
			}
			const folderId = layout.membership[this.folderKeyOf(session)];
			if (folderId && this._groups.has(folderId)) {
				this._membership.set(session.sessionId, folderId);
			}
		}
		if (!this._repoWatches.has(repoRoot)) {
			const watcher = this._register(this.fileService.createWatcher(joinPath(URI.file(repoRoot), '.hitchquill'), { recursive: false, excludes: [] }));
			this._register(watcher.onDidChange(event => {
				if (event.affects(file)) {
					void this.loadRepoFolder(repoRoot);
				}
			}));
			this._repoWatches.set(repoRoot, watcher);
		}
		this._onDidChange.fire({ groupsChanged: true, membershipChanged: new Set(this._membership.keys()) });
	}

	private async saveRepoFolder(repoRoot: string): Promise<void> {
		const file = this.folderFile(repoRoot);
		await this.fileService.createFolder(joinPath(URI.file(repoRoot), '.hitchquill'));
		await this.fileService.writeFile(file, VSBuffer.fromString(JSON.stringify(this.getRepoLayout(repoRoot), null, 2) + '\n'));
	}
}

registerSingleton(ISessionGroupsService, SessionGroupsService, InstantiationType.Delayed);
