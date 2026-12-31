/**
 * What the Slack hub keeps (slack-hub.ts): each person's linked Slack account
 * and settings, the DM thread of each chat, the places their HitchQuill runs,
 * and the requests from Slack waiting for one of those places.
 */
import type pg from "pg";

export type Who = { tenantId: string; userId: string };

export type PendingLink = {
	slackUserId: string;
	name: string;
	codeHash: string;
	until: string;
	tries: number;
};

export type SlackLinkRow = Who & {
	slackUserId?: string;
	slackName?: string;
	linkedAt?: string;
	pending?: PendingLink;
	prefs: Record<string, unknown>;
};

export type SlackThreadRow = Who & {
	sessionId: string;
	placeId: string;
	folder?: string;
	title?: string;
	channel: string;
	threadTs: string;
};

export type SlackPlaceRow = {
	placeId: string;
	name: string;
	kind: "computer" | "cloud";
	seenAt: string;
};

/** Where the answer to a request goes in Slack. */
export type SlackReplyTarget = {
	channel: string;
	threadTs?: string;
	/** A message to change in place (an approval's buttons). */
	updateTs?: string;
	/** What the request was, for the message that answers it. */
	label?: string;
};

export type SlackCommandRow = Who & {
	id: string;
	placeId: string;
	kind: string;
	input: Record<string, unknown>;
	reply: SlackReplyTarget;
	status: "queued" | "taken" | "done" | "expired";
	result?: Record<string, unknown>;
	createdAt: string;
	expiresAt: string;
};

export interface SlackHubStore {
	link(who: Who): Promise<SlackLinkRow | undefined>;
	bySlackUser(slackUserId: string): Promise<SlackLinkRow | undefined>;
	setPending(who: Who, pending: PendingLink | null): Promise<void>;
	/** Counts one wrong code; the tries so far. */
	wrongCode(who: Who): Promise<number>;
	/** Links the account; any other person linked to it loses it. */
	confirm(who: Who, slackUserId: string, name: string, at: Date): Promise<void>;
	unlink(who: Who): Promise<void>;
	setPrefs(who: Who, prefs: Record<string, unknown>): Promise<void>;
	thread(who: Who, sessionId: string): Promise<SlackThreadRow | undefined>;
	saveThread(row: SlackThreadRow): Promise<void>;
	threadByTs(channel: string, ts: string): Promise<SlackThreadRow | undefined>;
	seen(who: Who, place: Omit<SlackPlaceRow, "seenAt">, at: Date): Promise<void>;
	places(who: Who): Promise<SlackPlaceRow[]>;
	enqueue(command: Omit<SlackCommandRow, "status">): Promise<void>;
	/** Queued requests for a place, now taken by it. */
	take(
		who: Who,
		placeId: string,
		at: Date,
		limit: number,
	): Promise<SlackCommandRow[]>;
	/** A taken request done; undefined when it was not this person's or was
	 * done or expired already. */
	finish(
		who: Who,
		id: string,
		result: Record<string, unknown>,
		at: Date,
	): Promise<SlackCommandRow | undefined>;
	/** Requests past their time, marked expired once (whoever asks first). */
	expire(at: Date, limit: number): Promise<SlackCommandRow[]>;
}

const whoKey = (who: Who) => `${who.tenantId}\0${who.userId}`;
const MAX_THREADS = 500;
/** The thread a person's DM chat is kept under (slack-hub.ts uses it). */
export const DM_THREAD = "dm";

export class InMemorySlackHubStore implements SlackHubStore {
	private readonly links = new Map<string, SlackLinkRow>();
	private readonly threads = new Map<string, SlackThreadRow>();
	private readonly placesBy = new Map<string, Map<string, SlackPlaceRow>>();
	private readonly commands = new Map<string, SlackCommandRow>();

	private row(who: Who): SlackLinkRow {
		const existing = this.links.get(whoKey(who));
		if (existing) return existing;
		const row: SlackLinkRow = { ...who, prefs: {} };
		this.links.set(whoKey(who), row);
		return row;
	}

	async link(who: Who) {
		const row = this.links.get(whoKey(who));
		return row ? structuredClone(row) : undefined;
	}
	async bySlackUser(slackUserId: string) {
		for (const row of this.links.values())
			if (row.slackUserId === slackUserId) return structuredClone(row);
		return undefined;
	}
	async setPending(who: Who, pending: PendingLink | null) {
		const row = this.row(who);
		if (pending) row.pending = { ...pending };
		else delete row.pending;
	}
	async wrongCode(who: Who) {
		const row = this.row(who);
		if (!row.pending) return 0;
		row.pending.tries += 1;
		return row.pending.tries;
	}
	async confirm(who: Who, slackUserId: string, name: string, at: Date) {
		for (const other of this.links.values())
			if (other.slackUserId === slackUserId) {
				delete other.slackUserId;
				delete other.slackName;
				delete other.linkedAt;
			}
		const row = this.row(who);
		row.slackUserId = slackUserId;
		row.slackName = name;
		row.linkedAt = at.toISOString();
		delete row.pending;
	}
	async unlink(who: Who) {
		const row = this.links.get(whoKey(who));
		if (!row) return;
		delete row.slackUserId;
		delete row.slackName;
		delete row.linkedAt;
		delete row.pending;
		for (const [key, thread] of this.threads)
			if (whoKey(thread) === whoKey(who)) this.threads.delete(key);
	}
	async setPrefs(who: Who, prefs: Record<string, unknown>) {
		this.row(who).prefs = structuredClone(prefs);
	}
	async thread(who: Who, sessionId: string) {
		const row = this.threads.get(`${whoKey(who)}\0${sessionId}`);
		return row ? { ...row } : undefined;
	}
	async saveThread(row: SlackThreadRow) {
		this.threads.set(`${whoKey(row)}\0${row.sessionId}`, { ...row });
		while (this.threads.size > MAX_THREADS * 10) {
			const first = [...this.threads].find(
				([, thread]) => thread.threadTs !== DM_THREAD,
			)?.[0];
			if (first === undefined) break;
			this.threads.delete(first);
		}
	}
	async threadByTs(channel: string, ts: string) {
		let found: SlackThreadRow | undefined;
		for (const row of this.threads.values())
			if (row.channel === channel && row.threadTs === ts) found = row;
		return found ? { ...found } : undefined;
	}
	async seen(who: Who, place: Omit<SlackPlaceRow, "seenAt">, at: Date) {
		const places = this.placesBy.get(whoKey(who)) ?? new Map();
		places.set(place.placeId, { ...place, seenAt: at.toISOString() });
		this.placesBy.set(whoKey(who), places);
	}
	async places(who: Who) {
		return [...(this.placesBy.get(whoKey(who))?.values() ?? [])].map(
			(place) => ({ ...place }),
		);
	}
	async enqueue(command: Omit<SlackCommandRow, "status">) {
		this.commands.set(command.id, { ...command, status: "queued" });
	}
	async take(who: Who, placeId: string, at: Date, limit: number) {
		const taken: SlackCommandRow[] = [];
		for (const command of this.commands.values()) {
			if (taken.length >= limit) break;
			if (
				whoKey(command) === whoKey(who) &&
				command.placeId === placeId &&
				command.status === "queued" &&
				Date.parse(command.expiresAt) > at.getTime()
			) {
				command.status = "taken";
				taken.push(structuredClone(command));
			}
		}
		return taken;
	}
	async finish(
		who: Who,
		id: string,
		result: Record<string, unknown>,
		_at: Date,
	) {
		const command = this.commands.get(id);
		if (!command || whoKey(command) !== whoKey(who)) return undefined;
		if (command.status !== "taken") return undefined;
		command.status = "done";
		command.result = structuredClone(result);
		return structuredClone(command);
	}
	async expire(at: Date, limit: number) {
		const gone: SlackCommandRow[] = [];
		for (const command of this.commands.values()) {
			if (gone.length >= limit) break;
			if (
				(command.status === "queued" || command.status === "taken") &&
				Date.parse(command.expiresAt) <= at.getTime()
			) {
				command.status = "expired";
				gone.push(structuredClone(command));
			}
		}
		return gone;
	}
}

const iso = (value: unknown) =>
	value instanceof Date
		? value.toISOString()
		: typeof value === "string"
			? new Date(value).toISOString()
			: undefined;

function linkOf(row: Record<string, unknown>): SlackLinkRow {
	const linkedAt = iso(row.linked_at);
	const until = iso(row.pending_until);
	return {
		tenantId: String(row.tenant_id),
		userId: String(row.user_id),
		...(row.slack_user_id ? { slackUserId: String(row.slack_user_id) } : {}),
		...(row.slack_name ? { slackName: String(row.slack_name) } : {}),
		...(linkedAt ? { linkedAt } : {}),
		...(row.pending_slack_user_id && row.pending_code_hash && until
			? {
					pending: {
						slackUserId: String(row.pending_slack_user_id),
						name: String(row.pending_name ?? ""),
						codeHash: String(row.pending_code_hash),
						until,
						tries: Number(row.pending_tries ?? 0),
					},
				}
			: {}),
		prefs:
			row.prefs && typeof row.prefs === "object"
				? (row.prefs as Record<string, unknown>)
				: {},
	};
}

function threadOf(row: Record<string, unknown>): SlackThreadRow {
	return {
		tenantId: String(row.tenant_id),
		userId: String(row.user_id),
		sessionId: String(row.session_id),
		placeId: String(row.place_id),
		...(row.folder ? { folder: String(row.folder) } : {}),
		...(row.title ? { title: String(row.title) } : {}),
		channel: String(row.channel),
		threadTs: String(row.thread_ts),
	};
}

function commandOf(row: Record<string, unknown>): SlackCommandRow {
	return {
		id: String(row.id),
		tenantId: String(row.tenant_id),
		userId: String(row.user_id),
		placeId: String(row.place_id),
		kind: String(row.kind),
		input: (row.input ?? {}) as Record<string, unknown>,
		reply: (row.reply ?? {}) as SlackReplyTarget,
		status: row.status as SlackCommandRow["status"],
		...(row.result ? { result: row.result as Record<string, unknown> } : {}),
		createdAt: iso(row.created_at) ?? "",
		expiresAt: iso(row.expires_at) ?? "",
	};
}

const ENSURE_LINK = `INSERT INTO slack_links (tenant_id,user_id) VALUES ($1,$2)
	ON CONFLICT (tenant_id,user_id) DO NOTHING`;

export class PostgresSlackHubStore implements SlackHubStore {
	constructor(private readonly pool: pg.Pool) {}

	async link(who: Who) {
		const { rows } = await this.pool.query(
			"SELECT * FROM slack_links WHERE tenant_id=$1 AND user_id=$2",
			[who.tenantId, who.userId],
		);
		return rows[0] ? linkOf(rows[0]) : undefined;
	}
	async bySlackUser(slackUserId: string) {
		const { rows } = await this.pool.query(
			"SELECT * FROM slack_links WHERE slack_user_id=$1",
			[slackUserId],
		);
		return rows[0] ? linkOf(rows[0]) : undefined;
	}
	async setPending(who: Who, pending: PendingLink | null) {
		await this.pool.query(ENSURE_LINK, [who.tenantId, who.userId]);
		await this.pool.query(
			`UPDATE slack_links SET pending_slack_user_id=$3, pending_name=$4,
			   pending_code_hash=$5, pending_until=$6, pending_tries=$7, updated_at=now()
			 WHERE tenant_id=$1 AND user_id=$2`,
			[
				who.tenantId,
				who.userId,
				pending?.slackUserId ?? null,
				pending?.name ?? null,
				pending?.codeHash ?? null,
				pending?.until ?? null,
				pending?.tries ?? 0,
			],
		);
	}
	async wrongCode(who: Who) {
		const { rows } = await this.pool.query(
			`UPDATE slack_links SET pending_tries=pending_tries+1
			 WHERE tenant_id=$1 AND user_id=$2 AND pending_code_hash IS NOT NULL
			 RETURNING pending_tries`,
			[who.tenantId, who.userId],
		);
		return Number(rows[0]?.pending_tries ?? 0);
	}
	async confirm(who: Who, slackUserId: string, name: string, at: Date) {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			await client.query(
				`UPDATE slack_links SET slack_user_id=NULL, slack_name=NULL, linked_at=NULL
				 WHERE slack_user_id=$1 AND NOT (tenant_id=$2 AND user_id=$3)`,
				[slackUserId, who.tenantId, who.userId],
			);
			await client.query(ENSURE_LINK, [who.tenantId, who.userId]);
			await client.query(
				`UPDATE slack_links SET slack_user_id=$3, slack_name=$4, linked_at=$5,
				   pending_slack_user_id=NULL, pending_name=NULL, pending_code_hash=NULL,
				   pending_until=NULL, pending_tries=0, updated_at=now()
				 WHERE tenant_id=$1 AND user_id=$2`,
				[who.tenantId, who.userId, slackUserId, name, at.toISOString()],
			);
			await client.query("COMMIT");
		} catch (error) {
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}
	async unlink(who: Who) {
		await this.pool.query(
			`UPDATE slack_links SET slack_user_id=NULL, slack_name=NULL, linked_at=NULL,
			   pending_slack_user_id=NULL, pending_name=NULL, pending_code_hash=NULL,
			   pending_until=NULL, pending_tries=0, updated_at=now()
			 WHERE tenant_id=$1 AND user_id=$2`,
			[who.tenantId, who.userId],
		);
		await this.pool.query(
			"DELETE FROM slack_threads WHERE tenant_id=$1 AND user_id=$2",
			[who.tenantId, who.userId],
		);
	}
	async setPrefs(who: Who, prefs: Record<string, unknown>) {
		await this.pool.query(ENSURE_LINK, [who.tenantId, who.userId]);
		await this.pool.query(
			"UPDATE slack_links SET prefs=$3::jsonb, updated_at=now() WHERE tenant_id=$1 AND user_id=$2",
			[who.tenantId, who.userId, JSON.stringify(prefs)],
		);
	}
	async thread(who: Who, sessionId: string) {
		const { rows } = await this.pool.query(
			"SELECT * FROM slack_threads WHERE tenant_id=$1 AND user_id=$2 AND session_id=$3",
			[who.tenantId, who.userId, sessionId],
		);
		return rows[0] ? threadOf(rows[0]) : undefined;
	}
	async saveThread(row: SlackThreadRow) {
		await this.pool.query(
			`INSERT INTO slack_threads
			   (tenant_id,user_id,session_id,place_id,folder,title,channel,thread_ts)
			 VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
			 ON CONFLICT (tenant_id,user_id,session_id) DO UPDATE SET
			   place_id=EXCLUDED.place_id, folder=EXCLUDED.folder, title=EXCLUDED.title,
			   channel=EXCLUDED.channel, thread_ts=EXCLUDED.thread_ts`,
			[
				row.tenantId,
				row.userId,
				row.sessionId,
				row.placeId,
				row.folder ?? null,
				row.title ?? null,
				row.channel,
				row.threadTs,
			],
		);
		// Old chats' threads go: replying there long after says nothing. The
		// person's DM chat stays, however old: a DM carries it on.
		await this.pool.query(
			`DELETE FROM slack_threads WHERE tenant_id=$1 AND user_id=$2 AND session_id IN (
			   SELECT session_id FROM slack_threads WHERE tenant_id=$1 AND user_id=$2
			   AND thread_ts <> '${DM_THREAD}'
			   ORDER BY created_at DESC OFFSET ${MAX_THREADS})`,
			[row.tenantId, row.userId],
		);
	}
	async threadByTs(channel: string, ts: string) {
		const { rows } = await this.pool.query(
			// The newest: a person's DM chat is kept under one thread name.
			"SELECT * FROM slack_threads WHERE channel=$1 AND thread_ts=$2 ORDER BY created_at DESC LIMIT 1",
			[channel, ts],
		);
		return rows[0] ? threadOf(rows[0]) : undefined;
	}
	async seen(who: Who, place: Omit<SlackPlaceRow, "seenAt">, at: Date) {
		await this.pool.query(
			`INSERT INTO slack_places (tenant_id,user_id,place_id,name,kind,seen_at)
			 VALUES ($1,$2,$3,$4,$5,$6)
			 ON CONFLICT (tenant_id,user_id,place_id) DO UPDATE SET
			   name=EXCLUDED.name, kind=EXCLUDED.kind, seen_at=EXCLUDED.seen_at`,
			[
				who.tenantId,
				who.userId,
				place.placeId,
				place.name,
				place.kind,
				at.toISOString(),
			],
		);
	}
	async places(who: Who) {
		const { rows } = await this.pool.query(
			"SELECT place_id,name,kind,seen_at FROM slack_places WHERE tenant_id=$1 AND user_id=$2 ORDER BY seen_at DESC LIMIT 20",
			[who.tenantId, who.userId],
		);
		return rows.map((row) => ({
			placeId: String(row.place_id),
			name: String(row.name),
			kind: row.kind as SlackPlaceRow["kind"],
			seenAt: iso(row.seen_at) ?? "",
		}));
	}
	async enqueue(command: Omit<SlackCommandRow, "status">) {
		await this.pool.query(
			`INSERT INTO slack_commands
			   (id,tenant_id,user_id,place_id,kind,input,reply,status,created_at,expires_at)
			 VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,'queued',$8,$9)`,
			[
				command.id,
				command.tenantId,
				command.userId,
				command.placeId,
				command.kind,
				JSON.stringify(command.input),
				JSON.stringify(command.reply),
				command.createdAt,
				command.expiresAt,
			],
		);
	}
	async take(who: Who, placeId: string, at: Date, limit: number) {
		const { rows } = await this.pool.query(
			`UPDATE slack_commands SET status='taken', taken_at=$4
			 WHERE id IN (
			   SELECT id FROM slack_commands
			    WHERE tenant_id=$1 AND user_id=$2 AND place_id=$3 AND status='queued'
			      AND expires_at > $4
			    ORDER BY created_at LIMIT $5 FOR UPDATE SKIP LOCKED)
			 RETURNING *`,
			[who.tenantId, who.userId, placeId, at.toISOString(), limit],
		);
		return rows.map(commandOf);
	}
	async finish(
		who: Who,
		id: string,
		result: Record<string, unknown>,
		at: Date,
	) {
		const { rows } = await this.pool.query(
			`UPDATE slack_commands SET status='done', result=$4::jsonb, done_at=$5
			 WHERE id=$1 AND tenant_id=$2 AND user_id=$3 AND status='taken'
			 RETURNING *`,
			[id, who.tenantId, who.userId, JSON.stringify(result), at.toISOString()],
		);
		return rows[0] ? commandOf(rows[0]) : undefined;
	}
	async expire(at: Date, limit: number) {
		const { rows } = await this.pool.query(
			`UPDATE slack_commands SET status='expired', done_at=$1
			 WHERE id IN (
			   SELECT id FROM slack_commands
			    WHERE status IN ('queued','taken') AND expires_at <= $1
			    ORDER BY expires_at LIMIT $2 FOR UPDATE SKIP LOCKED)
			 RETURNING *`,
			[at.toISOString(), limit],
		);
		// Long done ones are not needed again.
		await this.pool.query(
			"DELETE FROM slack_commands WHERE status IN ('done','expired') AND created_at < $1",
			[new Date(at.getTime() - 7 * 86_400_000).toISOString()],
		);
		return rows.map(commandOf);
	}
}
