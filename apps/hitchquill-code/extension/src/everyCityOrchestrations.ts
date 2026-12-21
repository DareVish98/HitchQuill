import type { OrchestrationListItem } from "./library";
import type { OrchestrationMessage } from "./orchestrationView";

/** What the Orchestrations page needs from one folder's chats. */
export type OrchestrationSource = {
	orchestrationList(): OrchestrationListItem[];
	openOrchestration(id: string): Promise<void>;
	stopOrchestrationFromPage(id: string): Promise<void>;
	retryOrchestrationStep(id: string, childId: string): Promise<void>;
	orchestrationPageMessage(id: string, message: OrchestrationMessage): void;
	onDidChangeOrchestrations: (listener: () => void) => { dispose(): void };
};

export type OrchestrationCity = {
	name: string;
	primary: string;
	roots: string[];
	live: string[];
};

export type EveryCityOptions<S extends OrchestrationSource> = {
	/** This window's own chats. */
	local: S;
	/** The folders this window has open; their orchestrations are `local`'s. */
	open(): string[];
	cities(): Promise<OrchestrationCity[]>;
	/** Another folder's chats, reached without opening it here. */
	source(root: string): Promise<S>;
	/** Called when another folder's list came in or moved on. */
	changed(): void;
	/** How long another folder's list is kept before it is read again. */
	ttlMs?: number;
	now?: () => number;
};

const TTL_MS = 15_000;
/** Folders read at once, so a long list of projects doesn't start them all. */
const AT_ONCE = 3;
/** When a folder read for the first time is read again. */
const AGAIN_MS = 4_000;

/**
 * Every project's orchestrations on one page. The app layout has a single
 * window for every project, so the page lists this window's own and each
 * other city's, read in the background and kept for a while. Opening,
 * stopping or retrying goes to the folder the orchestration lives in.
 */
export class EveryCityOrchestrations<S extends OrchestrationSource> {
	private readonly others = new Map<
		string,
		{ city: string; source: S; items: OrchestrationListItem[] }
	>();
	private readonly watched = new Set<string>();
	private readAt = Number.NEGATIVE_INFINITY;
	private reading: Promise<void> | undefined;
	private readonly disposables: Array<{ dispose(): void }> = [];

	constructor(private readonly options: EveryCityOptions<S>) {}

	/** This window's orchestrations and every other city's last read, newest
	 * first. A stale read is started again in the background. */
	list(): Array<OrchestrationListItem & { city?: string }> {
		const now = (this.options.now ?? Date.now)();
		if (!this.reading && now - this.readAt > (this.options.ttlMs ?? TTL_MS))
			this.refresh();
		const seen = new Set<string>();
		const items: Array<OrchestrationListItem & { city?: string }> = [];
		for (const item of this.options.local.orchestrationList()) {
			seen.add(item.id);
			items.push(item);
		}
		for (const other of this.others.values())
			for (const item of other.items) {
				if (seen.has(item.id)) continue;
				seen.add(item.id);
				items.push({ ...item, city: other.city });
			}
		return items.sort((a, b) =>
			String(b.startedAt ?? "").localeCompare(String(a.startedAt ?? "")),
		);
	}

	/** Reads every other city's list again; resolves once all are in. */
	refresh(): Promise<void> {
		this.reading ??= this.read().finally(() => {
			this.readAt = (this.options.now ?? Date.now)();
			this.reading = undefined;
		});
		return this.reading;
	}

	open(id: string): Promise<void> {
		return this.ownerOf(id).openOrchestration(id);
	}

	stop(id: string): Promise<void> {
		return this.ownerOf(id).stopOrchestrationFromPage(id);
	}

	retry(id: string, childId: string): Promise<void> {
		return this.ownerOf(id).retryOrchestrationStep(id, childId);
	}

	message(id: string, message: OrchestrationMessage): void {
		this.ownerOf(id).orchestrationPageMessage(id, message);
	}

	dispose(): void {
		for (const item of this.disposables.splice(0)) item.dispose();
	}

	private ownerOf(id: string): S {
		for (const other of this.others.values())
			if (other.items.some((item) => item.id === id)) return other.source;
		return this.options.local;
	}

	private async read(): Promise<void> {
		const open = new Set(this.options.open());
		const cities = await this.options.cities().catch(() => []);
		const wanted: Array<{ city: string; root: string }> = [];
		for (const city of cities) {
			if (city.roots.some((root) => open.has(root))) continue;
			// The main folder and any running worktree: a worktree whose agent is
			// not running has no orchestration going, and starting one for every
			// worktree to look would be slow.
			const roots = new Set([city.primary, ...city.live]);
			for (const root of roots) wanted.push({ city: city.name, root });
		}
		const keep = new Set(wanted.map((entry) => entry.root));
		for (const root of [...this.others.keys()])
			if (!keep.has(root)) this.others.delete(root);
		let next = 0;
		let fresh = false;
		const worker = async () => {
			while (next < wanted.length) {
				const entry = wanted[next++];
				try {
					const source = await this.options.source(entry.root);
					this.others.set(entry.root, {
						city: entry.city,
						source,
						items: source.orchestrationList(),
					});
					if (!this.watched.has(entry.root)) {
						this.watched.add(entry.root);
						// A folder reached for the first time is still reading its
						// chats: look again shortly so its list isn't left empty.
						fresh = true;
						this.disposables.push(
							source.onDidChangeOrchestrations(() => {
								const held = this.others.get(entry.root);
								if (held) held.items = source.orchestrationList();
								this.options.changed();
							}),
						);
					}
				} catch {
					// That folder's chats can't be reached now: leave it out.
				}
			}
		};
		await Promise.all(
			Array.from({ length: Math.min(AT_ONCE, wanted.length) }, worker),
		);
		this.options.changed();
		if (fresh) {
			const again = setTimeout(() => {
				this.readAt = Number.NEGATIVE_INFINITY;
				this.options.changed();
			}, AGAIN_MS);
			this.disposables.push({ dispose: () => clearTimeout(again) });
		}
	}
}
