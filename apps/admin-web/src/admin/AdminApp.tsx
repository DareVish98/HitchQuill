import { useCallback, useEffect, useState } from "react";
import { IN_APP } from "../inApp";
import { EmptyState, SkeletonFigures, SkeletonRows } from "../ui";
import { Icon, type IconName } from "../web/icons";
import { Seg } from "../web/parts";
import { AdminList } from "./AdminList";
import {
	type ActivityItem,
	type ActivityRow,
	api,
	CATEGORIES,
	type CatalogEntry,
	compact,
	costLabel,
	FEEDBACK_STATUSES,
	type Features,
	type FeedbackItem,
	type FeedbackStatus,
	GENERAL_CATEGORIES,
	type Health,
	type Identity,
	type ModelRow,
	type Overview,
	PRICE_UNAVAILABLE,
	type PriceRow,
	percent,
	type RoutingTable,
	rangeQuery,
	TASK_TYPES,
	type UserDetail,
	type UserRow,
	usd,
} from "./api";
import { CloudTasks } from "./CloudTasks";
import { DeveloperList } from "./DeveloperList";
import { MemoryPolicy } from "./MemoryPolicy";
import { ModelAccess } from "./ModelAccess";
import { SlackPolicy } from "./SlackPolicy";
import { Failure, useLoad } from "./shared";
import {
	BudgetQueue,
	PeopleWithOwnLimit,
	PersonLimitCard,
	UsageLimitsPanels,
	WAITING_CHANGED,
} from "./UsageLimits";

const PAGES = [
	["overview", "Overview"],
	["users", "Users"],
	["activity", "Activity"],
	["models", "Models"],
	["connectors", "Connectors"],
	["cloud", "Cloud tasks"],
	["memory", "Memory"],
	["slack", "Slack"],
	["health", "Health"],
	["budgets", "Budgets"],
	["feedback", "Feedback"],
] as const;
type Page = (typeof PAGES)[number][0];

const PAGE_ICONS: Record<Page, IconName> = {
	overview: "grid",
	users: "users",
	activity: "pulse",
	models: "layers",
	connectors: "plug",
	cloud: "cloud",
	memory: "memory",
	slack: "chat",
	health: "shield",
	budgets: "chart",
	feedback: "chat",
};

export function adminPage(pathname: string): Page {
	const segment = pathname.split("/")[2];
	return PAGES.some(([id]) => id === segment) ? (segment as Page) : "overview";
}

/** The period as a menu (the app's Admin screen). */
function DayPicker({
	days,
	onChange,
}: {
	days: number;
	onChange: (days: number) => void;
}) {
	return (
		<label className="field inline">
			<span>Period</span>
			<select
				value={days}
				onChange={(event) => onChange(Number(event.target.value))}
			>
				<option value={0}>This month</option>
				<option value={7}>Last 7 days</option>
				<option value={30}>Last 30 days</option>
				<option value={90}>Last 90 days</option>
			</select>
		</label>
	);
}

/** The period as the app's segmented control (inside the app). */
function DaySegments({
	days,
	onChange,
}: {
	days: number;
	onChange: (days: number) => void;
}) {
	return (
		<fieldset className="seg" aria-label="Period">
			{[0, 7, 30, 90].map((value) => (
				<button
					key={value}
					type="button"
					aria-pressed={value === days}
					onClick={() => onChange(value)}
				>
					{value ? `${value} days` : "This month"}
				</button>
			))}
		</fieldset>
	);
}

type TrendDay = {
	day: string;
	costMicros: string;
	requests?: number;
	tokens?: number;
	activeUsers?: number;
};

/** A scale's top: the next round figure above the biggest bar, so the lines
 * read as 0, half and full rather than odd numbers. */
function niceTop(value: number): number {
	const power = 10 ** Math.floor(Math.log10(Math.max(value, 1)));
	for (const step of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10])
		if (value <= step * power) return step * power;
	return 10 * power;
}

/** "24 Nov" for a "2026-11-24" day (read as that calendar day, not shifted by zone). */
function shortDay(day: string): string {
	const date = new Date(`${day.slice(0, 10)}T00:00:00Z`);
	return Number.isNaN(date.getTime())
		? day
		: date.toLocaleDateString(undefined, {
				day: "numeric",
				month: "short",
				timeZone: "UTC",
			});
}

function longDay(day: string): string {
	const date = new Date(`${day.slice(0, 10)}T00:00:00Z`);
	return Number.isNaN(date.getTime())
		? day
		: date.toLocaleDateString(undefined, {
				weekday: "short",
				day: "numeric",
				month: "short",
				year: "numeric",
				timeZone: "UTC",
			});
}

/** Daily figures as bars, drawn in the page so there is nothing to load. A bar
 * is a button: pick one (click, tap or Enter) and its day's figures show below;
 * with none picked the latest day shows. `format` writes a value (spend by
 * default); `noun` names what the bars are. */
function Trend({
	daily,
	format = usd,
	noun = "Daily spend",
}: {
	daily: TrendDay[];
	format?: (value: number) => string;
	noun?: string;
}) {
	const [picked, setPicked] = useState<string | undefined>();
	if (daily.length === 0)
		return <p className="empty">No usage in this period.</p>;
	const values = daily.map((day) => Number(day.costMicros));
	const top = niceTop(Math.max(1, ...values));
	// About eight dates along the bottom, whatever the period.
	const every = Math.max(1, Math.ceil(daily.length / 8));
	const chosen =
		daily.find((day) => day.day === picked) ?? daily[daily.length - 1];
	const index = daily.indexOf(chosen as TrendDay);
	const facts = [
		chosen ? format(Number(chosen.costMicros)) : "",
		chosen?.requests !== undefined
			? `${compact(chosen.requests)} requests`
			: "",
		chosen?.tokens !== undefined ? `${compact(chosen.tokens)} tokens` : "",
		chosen?.activeUsers !== undefined
			? `${chosen.activeUsers} ${chosen.activeUsers === 1 ? "person" : "people"}`
			: "",
	].filter(Boolean);
	return (
		<div className="trend">
			<div className="trend-body">
				<div className="trend-scale" aria-hidden="true">
					<span>{format(top)}</span>
					<span>{format(top / 2)}</span>
					<span>{format(0)}</span>
				</div>
				<div className="trend-plot">
					<div className="trend-lines" aria-hidden="true">
						<i />
						<i />
						<i />
					</div>
					<div className="trend-cols">
						{daily.map((day, position) => {
							const value = values[position] ?? 0;
							const share = Math.min(1, value / top);
							return (
								<button
									type="button"
									key={day.day}
									className="trend-col"
									aria-pressed={position === index}
									aria-label={`${noun}, ${longDay(day.day)}: ${format(value)}`}
									title={`${longDay(day.day)}: ${format(value)}`}
									onClick={() => setPicked(day.day)}
								>
									<span
										className={value > 0 ? "trend-bar" : "trend-bar empty"}
										style={
											value > 0 ? { height: `${share * 100}%` } : undefined
										}
									/>
								</button>
							);
						})}
					</div>
					<div className="trend-dates" aria-hidden="true">
						{daily.map((day, position) => (
							<span key={day.day}>
								{(daily.length - 1 - position) % every === 0
									? shortDay(day.day)
									: ""}
							</span>
						))}
					</div>
				</div>
			</div>
			<p className="trend-detail" aria-live="polite">
				<strong>{chosen ? longDay(chosen.day) : ""}</strong>
				{facts.length > 0 ? ` · ${facts.join(" · ")}` : ""}
			</p>
		</div>
	);
}

function TopList({
	title,
	rows,
}: {
	title: string;
	rows: Array<{ id: string; calls: number; users: number }>;
}) {
	return (
		<section className="panel">
			<div className="panel-head">
				<h2>{title}</h2>
				<small>by number of calls</small>
			</div>
			{rows.length === 0 ? (
				<p className="empty">Nothing recorded yet.</p>
			) : (
				<div className="rows">
					{rows.map((row) => (
						<div className="item" key={row.id}>
							<strong>{row.id}</strong>
							<small>
								{compact(row.calls)} calls · {row.users} users
							</small>
						</div>
					))}
				</div>
			)}
		</section>
	);
}

function OverviewPage({ days }: { days: number }) {
	const overview = useLoad(
		() => api<Overview>(`/v1/admin/usage/overview?${rangeQuery(days)}`),
		[days],
	);
	const features = useLoad(
		() => api<Features>(`/v1/admin/usage/features?${rangeQuery(days)}`),
		[days],
	);
	const totals = overview.data?.totals;
	return (
		<>
			<Failure
				message={overview.error || features.error}
				onRetry={() => {
					overview.reload();
					features.reload();
				}}
			/>
			{!totals && !overview.error ? <SkeletonFigures /> : null}
			{totals ? (
				<section className="figures" aria-label="Totals">
					<div className="figure lead">
						<span>Spend</span>
						<strong>
							{(totals.unpricedRequests ?? 0) >= totals.requests &&
							totals.requests > 0
								? PRICE_UNAVAILABLE
								: usd(totals.costMicros)}
						</strong>
						{totals.unpricedRequests &&
						totals.unpricedRequests < totals.requests ? (
							<small className="warn">
								At least this much: {totals.unpricedRequests.toLocaleString()}{" "}
								of {totals.requests.toLocaleString()} calls have no price yet.
								See Models.
							</small>
						) : null}
					</div>
					<div className="figure">
						<span>Requests</span>
						<strong>{compact(totals.requests)}</strong>
					</div>
					<div className="figure">
						<span>Active users</span>
						<strong>{totals.activeUsers}</strong>
					</div>
					<div className="figure">
						<span>Tokens in / out</span>
						<strong>
							{compact(totals.inputTokens)} / {compact(totals.outputTokens)}
						</strong>
					</div>
					<div className="figure">
						<span>Cache hit rate</span>
						<strong>{percent(totals.cacheHitRate)}</strong>
					</div>
				</section>
			) : null}
			<section className="panel">
				<div className="panel-head">
					<h2>Daily spend</h2>
					<small>
						Numbers only. Prompts and chat titles are never stored here.
					</small>
				</div>
				<Trend daily={overview.data?.daily ?? []} />
			</section>
			{features.data ? (
				<>
					<section className="two-up" aria-label="Business and developer">
						{(["business", "developer"] as const).map((name) => {
							const row = features.data?.editions.find(
								(item) => item.edition === name,
							);
							return (
								<div className="panel" key={name}>
									<div className="panel-head">
										<h2>{name === "business" ? "Business" : "Developer"}</h2>
									</div>
									<strong className="edition-spend">
										{usd(row?.costMicros ?? "0")}
									</strong>
									<small>
										{compact(row?.requests ?? 0)} requests · {row?.users ?? 0}{" "}
										{row?.users === 1 ? "user" : "users"}
									</small>
								</div>
							);
						})}
					</section>
					<div className="two-up">
						<TopList
							title="Top connectors"
							rows={features.data.topMcpServers}
						/>
						<TopList title="Top skills" rows={features.data.topSkills} />
						<TopList title="Top tools" rows={features.data.topTools} />
					</div>
				</>
			) : null}
		</>
	);
}

const CATEGORY_LABELS: Record<string, string> = {
	presentation: "Presentations",
	spreadsheet: "Spreadsheets",
	document: "Documents",
	dashboard: "Dashboards",
	review: "Reviews",
	plan: "Plans",
	script: "Scripts",
	quick: "Quick answers",
	campaign: "Campaigns",
	other: "Other",
};
const KIND_LABELS: Record<string, string> = {
	model: "Model call",
	mcp: "Connector",
	skill: "Skill",
	tool: "Tool",
};
const categoryLabel = (category: string) =>
	CATEGORY_LABELS[category] ??
	category.charAt(0).toUpperCase() + category.slice(1);

function UserSummary({ detail }: { detail: UserDetail | null | undefined }) {
	if (!detail || detail.daily.length === 0) return null;
	const cost = detail.daily.reduce(
		(sum, day) => sum + Number(day.costMicros),
		0,
	);
	const tokens = detail.daily.reduce((sum, day) => sum + day.tokens, 0);
	const requests = detail.daily.reduce((sum, day) => sum + day.requests, 0);
	const activeDays = detail.daily.filter((day) => day.requests > 0).length;
	const unpriced = detail.models.reduce(
		(sum, model) => sum + (model.unpricedRequests ?? 0),
		0,
	);
	return (
		<section className="figures" aria-label="Summary">
			<div className="figure lead">
				<span>Spend</span>
				<strong>{costLabel(String(cost), unpriced, requests)}</strong>
			</div>
			<div className="figure">
				<span>Requests</span>
				<strong>{compact(requests)}</strong>
			</div>
			<div className="figure">
				<span>Tokens</span>
				<strong>{compact(tokens)}</strong>
			</div>
			<div className="figure">
				<span>Active days</span>
				<strong>{activeDays}</strong>
			</div>
		</section>
	);
}

function UserUsage({ detail }: { detail: UserDetail | null | undefined }) {
	const categories = detail?.categories ?? [];
	const features = detail?.features ?? [];
	if (categories.length === 0 && features.length === 0) return null;
	const top = Math.max(1, ...categories.map((row) => row.requests));
	return (
		<div className="two-up">
			<section aria-label="What they use it for">
				<h3>What they use it for</h3>
				{categories.length === 0 ? (
					<p className="empty">Nothing recorded yet.</p>
				) : (
					<div className="rows">
						{categories.map((row) => (
							<div className="item" key={row.category}>
								<div>
									<strong>{categoryLabel(row.category)}</strong>
									<small>
										{compact(row.requests)} requests · {usd(row.costMicros)}
									</small>
								</div>
								<div
									className="bar"
									style={{ width: 90, flexShrink: 0, marginTop: 8 }}
									aria-hidden="true"
								>
									<i style={{ width: `${(row.requests / top) * 100}%` }} />
								</div>
							</div>
						))}
					</div>
				)}
			</section>
			<section aria-label="Connectors and skills">
				<h3>Connectors and skills</h3>
				{features.length === 0 ? (
					<p className="empty">Nothing recorded yet.</p>
				) : (
					<div className="rows">
						{features.map((row) => (
							<div className="item" key={`${row.kind}/${row.id}`}>
								<div>
									<strong>{row.id}</strong>
									<small>
										{KIND_LABELS[row.kind] ?? row.kind} · {compact(row.calls)}{" "}
										calls
									</small>
								</div>
							</div>
						))}
					</div>
				)}
			</section>
		</div>
	);
}

function ActivityList({ items }: { items: ActivityItem[] }) {
	if (items.length === 0) return null;
	return (
		<section aria-label="Recent activity">
			<h3>Recent activity</h3>
			<p className="empty">
				The latest {items.length} events: when, what kind, which model, and what
				it cost. No prompts or chat titles.
			</p>
			<div className="table-scroll">
				<table className="grid">
					<thead>
						<tr>
							<th scope="col">When</th>
							<th scope="col">What</th>
							<th scope="col">Task</th>
							<th scope="col">Model</th>
							<th scope="col" className="num">
								Tokens
							</th>
							<th scope="col" className="num">
								Cost
							</th>
							<th scope="col">Notes</th>
						</tr>
					</thead>
					<tbody>
						{items.map((item) => (
							<tr key={`${item.at}/${item.kind}/${item.name ?? item.modelId}`}>
								<th scope="row">{new Date(item.at).toLocaleString()}</th>
								<td>
									{KIND_LABELS[item.kind] ?? item.kind}
									{item.name ? ` · ${item.name}` : ""}
								</td>
								<td>{item.category ? categoryLabel(item.category) : "-"}</td>
								<td>
									{item.kind === "model"
										? item.autoRouted
											? "Auto"
											: item.modelId
										: "-"}
								</td>
								<td className="num">
									{item.kind === "model" ? compact(item.tokens) : "-"}
								</td>
								<td className="num">
									{item.kind === "model"
										? item.priceUnavailable
											? PRICE_UNAVAILABLE
											: usd(item.costMicros)
										: "-"}
								</td>
								<td>
									{item.failed ? (
										<span className="tag" data-tone="bad">
											Failed
										</span>
									) : null}
									{item.escalated ? (
										<span className="tag">Escalated</span>
									) : null}
									{item.autoRouted && item.kind === "model" ? (
										<span className="muted" title="The model Auto chose">
											{item.modelId}
										</span>
									) : null}
								</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
		</section>
	);
}

function UserDrill({
	userId,
	days,
	identity,
	onClose,
}: {
	userId: string;
	days: number;
	identity: Identity;
	onClose: () => void;
}) {
	const detail = useLoad(
		() =>
			api<UserDetail>(
				`/v1/admin/usage/users/${encodeURIComponent(userId)}?${rangeQuery(days)}`,
			),
		[userId, days],
	);
	return (
		<section className="panel" aria-label={`Usage for ${userId}`}>
			<div className="panel-head">
				<h2 title={userId}>{detail.data?.name ?? userId}</h2>
				<button type="button" onClick={onClose}>
					Close
				</button>
			</div>
			<Failure message={detail.error} />
			<PersonLimitCard userId={userId} identity={identity} />
			<UserSummary detail={detail.data} />
			<Trend daily={detail.data?.daily ?? []} />
			<div className="rows">
				{(detail.data?.models ?? []).map((model) => (
					<div className="item" key={`${model.providerId}/${model.modelId}`}>
						<strong>{model.modelId}</strong>
						<small>
							{costLabel(
								model.costMicros,
								model.unpricedRequests,
								model.requests,
							)}{" "}
							· {compact(model.tokens)} tokens · {compact(model.requests)}{" "}
							requests
						</small>
					</div>
				))}
			</div>
			<UserUsage detail={detail.data} />
			<ActivityList items={detail.data?.activity ?? []} />
		</section>
	);
}

function ActivityPage({ days }: { days: number }) {
	const [person, setPerson] = useState("");
	const people = useLoad(
		() =>
			api<{ users: UserRow[] }>(`/v1/admin/usage/users?${rangeQuery(days)}`),
		[days],
	);
	const feed = useLoad(
		() =>
			api<{ activity: ActivityRow[] }>(
				`/v1/admin/usage/activity?${rangeQuery(days)}&limit=200${
					person ? `&userId=${encodeURIComponent(person)}` : ""
				}`,
			),
		[days, person],
	);
	const rows = feed.data?.activity ?? [];
	return (
		<section className="panel">
			<div className="panel-head">
				<h2>Activity</h2>
				<label className="field inline">
					<span>Person</span>
					<select
						value={person}
						onChange={(event) => setPerson(event.target.value)}
					>
						<option value="">Everyone</option>
						{(people.data?.users ?? []).map((user) => (
							<option key={user.userId} value={user.userId}>
								{user.name ?? user.userId}
							</option>
						))}
					</select>
				</label>
			</div>
			<p className="empty">
				The latest {rows.length} events, newest first: who, when, what kind,
				which model, tokens, cost and latency. Counts and identifiers only;
				HitchQuill does not store prompts, replies or chat titles.
			</p>
			<Failure message={feed.error || people.error} />
			{rows.length === 0 && !feed.error ? (
				<p className="empty">No activity in this period.</p>
			) : (
				<div className="table-scroll">
					<table className="grid">
						<thead>
							<tr>
								<th scope="col">When</th>
								<th scope="col">Who</th>
								<th scope="col">What</th>
								<th scope="col">Task</th>
								<th scope="col">Model</th>
								<th scope="col" className="num">
									In / out
								</th>
								<th scope="col" className="num">
									Cost
								</th>
								<th scope="col" className="num">
									Latency
								</th>
								<th scope="col">Notes</th>
							</tr>
						</thead>
						<tbody>
							{rows.map((row) => (
								<tr
									key={`${row.at}/${row.userId}/${row.kind}/${row.feature ?? row.modelId}`}
								>
									<th scope="row">{new Date(row.at).toLocaleString()}</th>
									<td title={row.userId}>
										{row.name ?? row.userId}
										{row.admin || row.edition ? (
											<span
												className="tag"
												title={`Edition: ${row.edition ?? "unknown"}`}
											>
												{row.admin ? "admin" : row.edition}
											</span>
										) : null}
									</td>
									<td>
										{KIND_LABELS[row.kind] ?? row.kind}
										{row.feature ? ` · ${row.feature}` : ""}
									</td>
									<td>{row.category ? categoryLabel(row.category) : "-"}</td>
									<td>
										{row.kind === "model"
											? row.autoRouted
												? "Auto"
												: row.modelId
											: "-"}
									</td>
									<td className="num">
										{row.kind === "model"
											? `${compact(row.inputTokens)} / ${compact(row.outputTokens)}`
											: "-"}
									</td>
									<td className="num">
										{row.kind === "model" ? (
											row.priceUnavailable ? (
												<span
													className="muted"
													title="This model has no price yet, so its cost is unknown. Add one under Models."
												>
													no price
												</span>
											) : (
												usd(row.costMicros)
											)
										) : (
											"-"
										)}
									</td>
									<td className="num">
										{row.latencyMs === null
											? "-"
											: `${(row.latencyMs / 1000).toFixed(1)}s`}
									</td>
									<td>
										{row.failed ? (
											<span className="tag" data-tone="bad">
												Failed
											</span>
										) : null}
										{row.escalated ? (
											<span className="tag">Escalated</span>
										) : null}
										{row.autoRouted && row.kind === "model" ? (
											<span className="muted" title="The model Auto chose">
												{row.modelId}
											</span>
										) : null}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
		</section>
	);
}

function UsersPage({ days, identity }: { days: number; identity: Identity }) {
	const [sort, setSort] = useState("cost");
	const [selected, setSelected] = useState<string | null>(null);
	const users = useLoad(
		() =>
			api<{ users: UserRow[] }>(
				`/v1/admin/usage/users?${rangeQuery(days)}&sort=${sort}`,
			),
		[days, sort],
	);
	return (
		<>
			<AdminList identity={identity} />
			<DeveloperList identity={identity} />
			<Failure message={users.error} onRetry={users.reload} />
			<section className="panel">
				<div className="panel-head">
					<h2>Users</h2>
					<span className="actions">
						<label className="field inline">
							<span>Sort by</span>
							<select
								value={sort}
								onChange={(event) => setSort(event.target.value)}
							>
								<option value="cost">Spend</option>
								<option value="tokens">Tokens</option>
								<option value="requests">Requests</option>
								<option value="lastActive">Last active</option>
							</select>
						</label>
						<a
							className="btn"
							href={`/api/v1/admin/usage/users.csv?${rangeQuery(days)}&sort=${sort}`}
						>
							Download CSV
						</a>
					</span>
				</div>
				{!users.data ? (
					users.error ? null : (
						<SkeletonRows label="Loading users" />
					)
				) : users.data.users.length === 0 ? (
					<EmptyState title="No usage in this period">
						No one has used HitchQuill in the period you picked. Try a longer
						one.
					</EmptyState>
				) : (
					<div className="table-scroll">
						<table className="grid">
							<thead>
								<tr>
									<th scope="col">User</th>
									<th scope="col">Edition</th>
									<th scope="col" className="num">
										Spend
									</th>
									<th scope="col" className="num">
										Tokens
									</th>
									<th scope="col" className="num">
										Requests
									</th>
									<th scope="col">Top model</th>
									<th scope="col">Last active</th>
								</tr>
							</thead>
							<tbody>
								{(users.data?.users ?? []).map((user) => (
									<tr key={user.userId}>
										<th scope="row">
											<button
												type="button"
												className="link"
												title={user.userId}
												onClick={() => setSelected(user.userId)}
											>
												{user.name ?? user.userId}
											</button>
										</th>
										<td>
											<span className="tag" title={`Edition: ${user.edition}`}>
												{user.admin ? "admin" : user.edition}
											</span>
										</td>
										<td className="num">
											{costLabel(
												user.costMicros,
												user.unpricedRequests,
												user.requests,
											)}
										</td>
										<td className="num">
											{compact(user.inputTokens + user.outputTokens)}
										</td>
										<td className="num">{compact(user.requests)}</td>
										<td>{user.topModel}</td>
										<td>{new Date(user.lastActive).toLocaleDateString()}</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				)}
			</section>
			{selected ? (
				<UserDrill
					userId={selected}
					days={days}
					identity={identity}
					onClose={() => setSelected(null)}
				/>
			) : null}
		</>
	);
}

function RoutingEditor({ identity }: { identity: Identity }) {
	const table = useLoad(
		() => api<RoutingTable | null>("/v1/routing-table"),
		[],
	);
	const [draft, setDraft] = useState<Record<string, string> | null>(null);
	const [saved, setSaved] = useState("");
	const [error, setError] = useState("");
	useEffect(() => {
		if (table.data === undefined) return;
		setDraft(
			Object.fromEntries(
				CATEGORIES.map((category) => [
					category,
					(table.data?.[category] ?? []).join("\n"),
				]),
			),
		);
	}, [table.data]);
	const save = async () => {
		if (!draft) return;
		setError("");
		setSaved("");
		try {
			await api("/v1/routing-table", {
				method: "PUT",
				csrf: identity.csrfToken,
				body: Object.fromEntries(
					CATEGORIES.map((category): [string, string[]] => [
						category,
						(draft[category] ?? "")
							.split("\n")
							.map((line) => line.trim())
							.filter(Boolean),
					]).filter(
						([category, models]) =>
							models.length > 0 ||
							(GENERAL_CATEGORIES as readonly string[]).includes(category),
					),
				),
			});
			setSaved(
				"Routing table saved. Business users pick it up on their next chat.",
			);
			table.reload();
		} catch (reason) {
			setError(reason instanceof Error ? reason.message : String(reason));
		}
	};
	const labels: Record<(typeof CATEGORIES)[number], string> = {
		exploration: "Everything else: quick questions",
		documentation: "Everything else: writing and summarising",
		implementation: "Everything else: analysis and work with tools",
		planning: "Everything else: long documents and reasoning",
		"quick-answer": "Quick answers",
		document: "Documents, emails and reports",
		spreadsheet: "Spreadsheets",
		presentation: "Presentations and decks",
		dashboard: "Dashboards and charts",
		"campaign-review": "Campaign reviews",
		plan: "Plans and strategy",
		script: "Scripts and automation",
	};
	const field = (category: (typeof CATEGORIES)[number], optional: boolean) => (
		<label className="field" key={category}>
			<span>{labels[category]}</span>
			<textarea
				rows={3}
				spellCheck={false}
				value={draft?.[category] ?? ""}
				onChange={(event) =>
					draft && setDraft({ ...draft, [category]: event.target.value })
				}
				placeholder={
					optional
						? "Leave empty to use the general chain"
						: "One model name per line, best first"
				}
			/>
		</label>
	);
	return (
		<section className="panel">
			<div className="panel-head">
				<h2>Routing table</h2>
				<small>
					Business users see "Auto". Each task type tries the first model, then
					moves down the list if it fails.
				</small>
			</div>
			<Failure message={table.error || error} />
			{draft ? (
				<>
					<h3 className="subhead">Task types</h3>
					<div className="routing">
						{TASK_TYPES.map((category) => field(category, true))}
					</div>
					<h3 className="subhead">General (used when no task type matches)</h3>
					<div className="routing">
						{GENERAL_CATEGORIES.map((category) => field(category, false))}
					</div>
				</>
			) : null}
			<div className="actions">
				<button type="button" className="primary" onClick={save}>
					Save routing table
				</button>
				{saved ? <small role="status">{saved}</small> : null}
			</div>
		</section>
	);
}

function PricesPanel({ identity }: { identity: Identity }) {
	const prices = useLoad(
		() => api<{ prices: PriceRow[] }>("/v1/admin/prices"),
		[],
	);
	const [text, setText] = useState("");
	const [message, setMessage] = useState("");
	const [error, setError] = useState("");
	const [filter, setFilter] = useState("");
	const rows = (prices.data?.prices ?? []).filter((row) =>
		row.modelId.toLowerCase().includes(filter.toLowerCase()),
	);
	const send = async () => {
		setError("");
		setMessage("");
		try {
			const parsed = JSON.parse(text);
			const body = Array.isArray(parsed) ? { prices: parsed } : parsed;
			const result = await api<{
				added: number;
				changed: number;
				unchanged: number;
			}>("/v1/admin/prices", {
				method: "PUT",
				csrf: identity.csrfToken,
				body,
			});
			setMessage(
				`${result.added} added, ${result.changed} changed, ${result.unchanged} unchanged.`,
			);
			setText("");
			prices.reload();
		} catch (reason) {
			setError(
				reason instanceof SyntaxError
					? "That isn't valid JSON."
					: reason instanceof Error
						? reason.message
						: String(reason),
			);
		}
	};
	return (
		<section className="panel">
			<div className="panel-head">
				<h2>Model prices</h2>
				<small>
					Dollars per million tokens. Spend and budgets are computed from these.
				</small>
			</div>
			<Failure message={prices.error || error} />
			<label className="field inline">
				<span>Filter</span>
				<input
					value={filter}
					onChange={(event) => setFilter(event.target.value)}
					placeholder="Model name"
				/>
			</label>
			{rows.length === 0 ? (
				<p className="empty">No prices match.</p>
			) : (
				<div className="table-scroll">
					<table className="grid">
						<thead>
							<tr>
								<th scope="col">Model</th>
								<th scope="col" className="num">
									Input
								</th>
								<th scope="col" className="num">
									Output
								</th>
								<th scope="col" className="num">
									Cache read
								</th>
								<th scope="col" className="num">
									Cache write
								</th>
							</tr>
						</thead>
						<tbody>
							{rows.slice(0, 200).map((row) => (
								<tr key={`${row.providerId}/${row.modelId}`}>
									<th scope="row">{row.modelId}</th>
									<td className="num">{row.inputPerMillion}</td>
									<td className="num">{row.outputPerMillion}</td>
									<td className="num">{row.cacheReadPerMillion}</td>
									<td className="num">{row.cacheWritePerMillion}</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
			<label className="field">
				<span>Import or update prices (JSON)</span>
				<textarea
					rows={5}
					spellCheck={false}
					value={text}
					onChange={(event) => setText(event.target.value)}
					placeholder='[{"providerId":"databricks","modelId":"databricks-claude-opus-5","inputPerMillion":5,"outputPerMillion":25}]'
				/>
			</label>
			<div className="actions">
				<button
					type="button"
					className="primary"
					disabled={!text.trim()}
					onClick={send}
				>
					Apply prices
				</button>
				{message ? <small role="status">{message}</small> : null}
			</div>
		</section>
	);
}

function HealthPage({ days }: { days: number }) {
	const health = useLoad(
		() => api<Health>(`/v1/admin/health?${rangeQuery(days)}`),
		[days],
	);
	const data = health.data;
	return (
		<>
			<Failure message={health.error} />
			{data ? (
				<>
					<section className="figures" aria-label="App health">
						<div className="figure lead">
							<span>Daemon crashes</span>
							<strong>{data.totals.crashes}</strong>
						</div>
						<div className="figure">
							<span>Failed starts</span>
							<strong>{data.totals.startupFailures}</strong>
						</div>
						<div className="figure">
							<span>People affected</span>
							<strong>{data.totals.usersAffected}</strong>
						</div>
					</section>
					<section className="panel">
						<div className="panel-head">
							<h2>Reports per day</h2>
							<small>
								Codes only: exit code, signal and how far startup got. No logs
								or chat content.
							</small>
						</div>
						{data.daily.length === 0 ? (
							<p className="empty">No crashes reported in this period.</p>
						) : (
							<Trend
								daily={data.daily.map((day) => ({
									day: day.day,
									costMicros: String(day.events),
								}))}
								format={(value) => `${Math.round(value)}`}
								noun="Reports per day"
							/>
						)}
					</section>
					<div className="two-up">
						<section className="panel">
							<div className="panel-head">
								<h2>By version</h2>
							</div>
							<div className="rows">
								{data.versions.map((row) => (
									<div className="item" key={row.appVersion}>
										<strong>{row.appVersion}</strong>
										<small>
											{row.events} reports · {row.users} people
										</small>
									</div>
								))}
							</div>
						</section>
						<section className="panel">
							<div className="panel-head">
								<h2>By person</h2>
							</div>
							<div className="rows">
								{data.users.map((row) => (
									<div className="item" key={row.userId}>
										<strong title={row.userId}>{row.name ?? row.userId}</strong>
										<small>
											{row.events} reports · {row.admin ? "admin" : row.edition}{" "}
											· last {new Date(row.lastSeen).toLocaleDateString()}
										</small>
									</div>
								))}
							</div>
						</section>
					</div>
					<section className="panel">
						<div className="panel-head">
							<h2>Most common causes</h2>
						</div>
						{data.causes.length === 0 ? (
							<p className="empty">Nothing to show.</p>
						) : (
							<div className="table-scroll">
								<table className="grid">
									<thead>
										<tr>
											<th scope="col">Signal</th>
											<th scope="col">Exit code</th>
											<th scope="col">Error</th>
											<th scope="col">Phase</th>
											<th scope="col" className="num">
												Reports
											</th>
										</tr>
									</thead>
									<tbody>
										{data.causes.map((row) => (
											<tr
												key={`${row.signal}${row.exitCode}${row.errorCode}${row.phase}`}
											>
												<td>{row.signal}</td>
												<td>{row.exitCode}</td>
												<td>{row.errorCode}</td>
												<td>{row.phase}</td>
												<td className="num">{row.events}</td>
											</tr>
										))}
									</tbody>
								</table>
							</div>
						)}
					</section>
				</>
			) : null}
		</>
	);
}

/** Models people used that have no price, so their cost shows as unavailable. */
function UnpricedModels({ models }: { models: ModelRow[] }) {
	const unpriced = models.filter((model) => (model.unpricedRequests ?? 0) > 0);
	if (unpriced.length === 0) return null;
	return (
		<section className="panel" aria-label="Unpriced models">
			<div className="panel-head">
				<h2>Unpriced models</h2>
				<small>
					Used in this period but with no price, so their cost shows as "
					{PRICE_UNAVAILABLE}". Add a price in the prices editor below and past
					calls are re-priced.
				</small>
			</div>
			<div className="table-scroll">
				<table className="grid">
					<thead>
						<tr>
							<th scope="col">Model</th>
							<th scope="col" className="num">
								Calls without a price
							</th>
							<th scope="col" className="num">
								Tokens
							</th>
						</tr>
					</thead>
					<tbody>
						{unpriced.map((model) => (
							<tr key={`${model.providerId}/${model.modelId}`}>
								<th scope="row">
									{model.modelId}
									<small> {model.providerId}</small>
								</th>
								<td className="num">{compact(model.unpricedRequests ?? 0)}</td>
								<td className="num">{compact(model.tokens)}</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
		</section>
	);
}

function ModelsPage({ days, identity }: { days: number; identity: Identity }) {
	const models = useLoad(
		() =>
			api<{ models: ModelRow[] }>(`/v1/admin/usage/models?${rangeQuery(days)}`),
		[days],
	);
	return (
		<>
			<ModelAccess identity={identity} />
			<Failure message={models.error} onRetry={models.reload} />
			<UnpricedModels models={models.data?.models ?? []} />
			<section className="panel">
				<div className="panel-head">
					<h2>Models</h2>
					<small>Cost, share of tokens, speed and reliability.</small>
				</div>
				{!models.data ? (
					models.error ? null : (
						<SkeletonRows label="Loading models" />
					)
				) : models.data.models.length === 0 ? (
					<EmptyState title="No model usage">
						No model calls were made in this period.
					</EmptyState>
				) : (
					<div className="table-scroll">
						<table className="grid">
							<thead>
								<tr>
									<th scope="col">Model</th>
									<th scope="col" className="num">
										Spend
									</th>
									<th scope="col" className="num">
										Token share
									</th>
									<th scope="col" className="num">
										Requests
									</th>
									<th scope="col" className="num">
										Avg latency
									</th>
									<th scope="col" className="num">
										Errors
									</th>
									<th scope="col" className="num">
										Auto-routed
									</th>
									<th scope="col" className="num">
										Escalations
									</th>
								</tr>
							</thead>
							<tbody>
								{(models.data?.models ?? []).map((model) => (
									<tr key={`${model.providerId}/${model.modelId}`}>
										<th scope="row">
											{model.modelId}
											<small> {model.providerId}</small>
										</th>
										<td className="num">
											{costLabel(
												model.costMicros,
												model.unpricedRequests,
												model.requests,
											)}
										</td>
										<td className="num">{percent(model.tokenShare)}</td>
										<td className="num">{compact(model.requests)}</td>
										<td className="num">
											{model.avgLatencyMs === null
												? "—"
												: `${(model.avgLatencyMs / 1000).toFixed(1)} s`}
										</td>
										<td className="num">{percent(model.errorRate)}</td>
										<td className="num">{percent(model.autoRouteShare)}</td>
										<td className="num">{model.escalations}</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				)}
			</section>
			<RoutingEditor identity={identity} />
			<PricesPanel identity={identity} />
		</>
	);
}

const BLANK: CatalogEntry = {
	id: "",
	kind: "mcp",
	name: "",
	description: "",
	url: "",
	authType: "none",
	defaultEnabled: false,
};

/** Well-known connectors, ready to review and save. The OAuth ones sign the
 * user in with their own account the first time they switch it on. */
const CONNECTOR_TEMPLATES: CatalogEntry[] = [
	{
		id: "atlassian",
		kind: "mcp",
		name: "Jira and Confluence",
		description: "Search and read Jira issues and Confluence pages.",
		url: "https://mcp.atlassian.com/v1/mcp",
		authType: "oauth",
		// Off like the others: a connector is on for everyone only when the admin
		// ticks "on by default" on purpose, not because a template did.
		defaultEnabled: false,
	},
];

/** An organization's own quick-add templates: `/connector-templates.json`, a
 * list of catalog entries a deployment serves beside this page. None when it
 * does not (the site's page comes back instead, or nothing). */
async function siteConnectorTemplates(): Promise<CatalogEntry[]> {
	try {
		const response = await fetch("/connector-templates.json", {
			headers: { accept: "application/json" },
		});
		if (!response.ok) return [];
		const list = (await response.json()) as unknown;
		return Array.isArray(list)
			? (list as CatalogEntry[]).filter(
					(entry) => entry && typeof entry.id === "string" && entry.id,
				)
			: [];
	} catch {
		return [];
	}
}

function ConnectorsPage({ identity }: { identity: Identity }) {
	const catalog = useLoad(() => api<CatalogEntry[]>("/v1/mcp-servers"), []);
	const siteTemplates = useLoad(siteConnectorTemplates, []);
	const templates = [
		...CONNECTOR_TEMPLATES,
		...(siteTemplates.data ?? []).filter(
			(template) =>
				!CONNECTOR_TEMPLATES.some((builtIn) => builtIn.id === template.id),
		),
	];
	const [draft, setDraft] = useState<CatalogEntry | null>(null);
	const [error, setError] = useState("");
	const save = async () => {
		if (!draft) return;
		setError("");
		const { id, ...body } = draft;
		const slug = id
			.trim()
			.toLowerCase()
			.replace(/[^a-z0-9._-]+/g, "-");
		if (!slug) {
			setError("Give the entry a short ID, such as “wiki”.");
			return;
		}
		try {
			await api(`/v1/mcp-servers/${encodeURIComponent(slug)}`, {
				method: "PUT",
				csrf: identity.csrfToken,
				body: {
					...body,
					url: body.url || undefined,
					command: body.command || undefined,
				},
			});
			setDraft(null);
			catalog.reload();
		} catch (reason) {
			setError(reason instanceof Error ? reason.message : String(reason));
		}
	};
	const remove = async (id: string) => {
		try {
			await api(`/v1/mcp-servers/${encodeURIComponent(id)}`, {
				method: "DELETE",
				csrf: identity.csrfToken,
			});
			catalog.reload();
		} catch (reason) {
			setError(reason instanceof Error ? reason.message : String(reason));
		}
	};
	return (
		<>
			<Failure message={catalog.error || error} />
			<section className="panel">
				<div className="panel-head">
					<h2>Connector catalog</h2>
					<button type="button" onClick={() => setDraft({ ...BLANK })}>
						Add connector or skill
					</button>
				</div>
				<p>
					Everything here appears in the HitchQuill app. Business users can only
					switch an entry on or off.
				</p>
				<p className="quick-add">
					Quick add:{" "}
					{templates
						.filter(
							(template) =>
								!catalog.data?.some((entry) => entry.id === template.id),
						)
						.map((template) => (
							<button
								type="button"
								key={template.id}
								onClick={() => setDraft({ ...template })}
							>
								{template.name}
							</button>
						))}
				</p>
				{!catalog.data ? (
					catalog.error ? null : (
						<SkeletonRows label="Loading catalog" />
					)
				) : catalog.data.length === 0 ? (
					<EmptyState title="The catalog is empty">
						No connectors are listed for people to choose from yet.
					</EmptyState>
				) : (
					(catalog.data ?? []).map((entry) => (
						<div className="item" key={entry.id}>
							<div>
								<strong>
									{entry.name || entry.id}{" "}
									<span className="tag">
										{entry.kind === "skill" ? "skill" : "connector"}
									</span>
									{entry.defaultEnabled ? (
										<span className="tag">on by default</span>
									) : null}
								</strong>
								<p>{entry.description}</p>
								<small>
									{entry.url ?? entry.command} · sign-in: {entry.authType}
									{entry.authType === "token" && entry.tokenHeader
										? ` (${entry.tokenHeader})`
										: ""}
								</small>
							</div>
							<div className="actions">
								<button type="button" onClick={() => setDraft({ ...entry })}>
									Edit
								</button>
								<button
									type="button"
									className="danger"
									onClick={() => remove(entry.id)}
								>
									Remove
								</button>
							</div>
						</div>
					))
				)}
			</section>
			{draft ? (
				<section className="panel" aria-label="Edit catalog entry">
					<h2>
						{draft.id && catalog.data?.some((e) => e.id === draft.id)
							? "Edit entry"
							: "New entry"}
					</h2>
					<div className="form">
						<label className="field">
							<span>ID</span>
							<input
								value={draft.id}
								disabled={Boolean(catalog.data?.some((e) => e.id === draft.id))}
								onChange={(event) =>
									setDraft({ ...draft, id: event.target.value })
								}
							/>
						</label>
						<label className="field">
							<span>Type</span>
							<select
								value={draft.kind}
								onChange={(event) =>
									setDraft({
										...draft,
										kind: event.target.value as CatalogEntry["kind"],
									})
								}
							>
								<option value="mcp">Connector (MCP server)</option>
								<option value="skill">Skill</option>
							</select>
						</label>
						<label className="field">
							<span>Name</span>
							<input
								value={draft.name ?? ""}
								onChange={(event) =>
									setDraft({ ...draft, name: event.target.value })
								}
							/>
						</label>
						<label className="field">
							<span>Description</span>
							<input
								value={draft.description}
								onChange={(event) =>
									setDraft({ ...draft, description: event.target.value })
								}
							/>
						</label>
						<label className="field">
							<span>URL</span>
							<input
								type="url"
								value={draft.url ?? ""}
								onChange={(event) =>
									setDraft({ ...draft, url: event.target.value })
								}
							/>
						</label>
						<label className="field">
							<span>Or command</span>
							<input
								value={draft.command ?? ""}
								onChange={(event) =>
									setDraft({ ...draft, command: event.target.value })
								}
							/>
						</label>
						<label className="field">
							<span>Sign-in</span>
							<select
								value={draft.authType}
								onChange={(event) =>
									setDraft({
										...draft,
										authType: event.target.value as CatalogEntry["authType"],
									})
								}
							>
								<option value="none">None</option>
								<option value="oauth">Sign in with the user's account</option>
								<option value="token">Access token</option>
								<option value="databricks">
									The user's Databricks sign-in
								</option>
							</select>
						</label>
						{draft.authType === "token" ? (
							<label className="field">
								<span>Token header</span>
								<input
									value={draft.tokenHeader ?? ""}
									placeholder="Authorization (Bearer)"
									onChange={(event) =>
										setDraft({
											...draft,
											tokenHeader: event.target.value.trim() || undefined,
										})
									}
								/>
							</label>
						) : null}
						{draft.authType === "oauth" ? (
							<>
								<p className="hint">
									Only for servers that cannot register clients themselves (for
									example Slack). Create a public PKCE app with the provider and
									enter its client ID here. Never enter a client secret.
								</p>
								{(
									[
										["oauthClientId", "OAuth client ID"],
										["oauthAuthorizationUrl", "Authorization URL"],
										["oauthTokenUrl", "Token URL"],
										[
											"oauthRedirectUri",
											"Redirect URL (e.g. http://localhost:53682/callback)",
										],
									] as const
								).map(([field, label]) => (
									<label className="field" key={field}>
										<span>{label}</span>
										<input
											value={draft[field] ?? ""}
											onChange={(event) =>
												setDraft({
													...draft,
													[field]: event.target.value.trim() || undefined,
												})
											}
										/>
									</label>
								))}
								<label className="field">
									<span>Scopes (space separated)</span>
									<input
										value={(draft.oauthScopes ?? []).join(" ")}
										onChange={(event) => {
											const scopes = event.target.value
												.split(/\s+/)
												.filter(Boolean);
											setDraft({
												...draft,
												oauthScopes: scopes.length ? scopes : undefined,
											});
										}}
									/>
								</label>
							</>
						) : null}
						<label className="field check">
							<input
								type="checkbox"
								checked={draft.defaultEnabled}
								onChange={(event) =>
									setDraft({ ...draft, defaultEnabled: event.target.checked })
								}
							/>
							<span>On by default for new users</span>
						</label>
					</div>
					<div className="actions">
						<button type="button" className="primary" onClick={save}>
							Save
						</button>
						<button type="button" onClick={() => setDraft(null)}>
							Cancel
						</button>
					</div>
				</section>
			) : null}
		</>
	);
}

function BudgetsPage({ identity }: { identity: Identity }) {
	return (
		<>
			<UsageLimitsPanels identity={identity} />
			<PeopleWithOwnLimit identity={identity} />
			<BudgetQueue identity={identity} />
		</>
	);
}

function FeedbackCard({
	item,
	identity,
	onChanged,
}: {
	item: FeedbackItem;
	identity: Identity;
	onChanged: (updated: FeedbackItem) => void;
}) {
	const [reply, setReply] = useState("");
	const [replying, setReplying] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const status = item.status ?? "open";
	const who = item.name ?? item.userId;
	const update = async (body: { status?: FeedbackStatus; reply?: string }) => {
		setBusy(true);
		setError("");
		try {
			const updated = await api<FeedbackItem>(`/v1/admin/feedback/${item.id}`, {
				method: "POST",
				csrf: identity.csrfToken,
				body,
			});
			onChanged({ ...item, ...updated });
			if (body.reply) {
				setReply("");
				setReplying(false);
			}
		} catch (failure) {
			setError(
				failure instanceof Error ? failure.message : "That did not save.",
			);
		} finally {
			setBusy(false);
		}
	};
	return (
		<article className="feedback-card">
			<header className="feedback-head">
				<div className="feedback-who">
					<strong title={item.userId}>{who}</strong>
					<small>
						{item.edition}
						{item.appVersion ? ` · v${item.appVersion}` : ""} ·{" "}
						{new Date(item.createdAt).toLocaleString()}
					</small>
				</div>
				<select
					className="feedback-status"
					data-status={status}
					aria-label={`Status of feedback from ${who}`}
					value={status}
					disabled={busy}
					onChange={(event) =>
						void update({ status: event.target.value as FeedbackStatus })
					}
				>
					{FEEDBACK_STATUSES.map(([value, label]) => (
						<option key={value} value={value}>
							{label}
						</option>
					))}
				</select>
			</header>
			<p className="feedback-text">{item.text}</p>
			{item.attachments?.length ? (
				<p className="feedback-files">
					{item.attachments.map((file) => (
						<a
							key={file.id}
							href={`/api/v1/admin/feedback/attachments/${file.id}`}
							download={file.name}
						>
							{file.name} ({Math.max(1, Math.round(file.sizeBytes / 1024))} KB)
						</a>
					))}
				</p>
			) : null}
			{item.replies?.length ? (
				<ul className="feedback-replies">
					{item.replies.map((entry) => (
						<li key={entry.id} data-author={entry.author ?? "team"}>
							<small>
								{entry.author === "user"
									? `${who} (sender)`
									: (entry.name ?? "HitchQuill team")}{" "}
								· {new Date(entry.createdAt).toLocaleString()}
							</small>
							<p>{entry.text}</p>
						</li>
					))}
				</ul>
			) : null}
			{replying ? (
				<div className="feedback-compose">
					<textarea
						rows={3}
						maxLength={4000}
						placeholder="Write a reply. They will see it in the app."
						aria-label={`Reply to ${who}`}
						value={reply}
						onChange={(event) => setReply(event.target.value)}
					/>
					<div className="actions">
						<button
							type="button"
							className="primary"
							disabled={busy || !reply.trim()}
							onClick={() => void update({ reply: reply.trim() })}
						>
							Send reply
						</button>
						<button
							type="button"
							disabled={busy}
							onClick={() => {
								setReplying(false);
								setReply("");
								setError("");
							}}
						>
							Cancel
						</button>
					</div>
				</div>
			) : (
				<div className="actions">
					<button
						type="button"
						className="feedback-reply-btn"
						onClick={() => setReplying(true)}
					>
						{item.replies?.some((entry) => entry.author !== "user")
							? "Reply again"
							: "Reply"}
					</button>
				</div>
			)}
			<Failure message={error} />
		</article>
	);
}

function FeedbackPage({ identity }: { identity: Identity }) {
	const feedback = useLoad(
		() => api<{ feedback: FeedbackItem[] }>("/v1/admin/feedback"),
		[],
	);
	const [edits, setEdits] = useState<Record<string, FeedbackItem>>({});
	const [filter, setFilter] = useState<"all" | FeedbackStatus>("all");
	const items = (feedback.data?.feedback ?? []).map(
		(item) => edits[item.id] ?? item,
	);
	const shown = items.filter(
		(item) => filter === "all" || (item.status ?? "open") === filter,
	);
	return (
		<section className="panel">
			<div className="panel-head">
				<h2>Feedback</h2>
				<select
					aria-label="Show feedback with status"
					value={filter}
					onChange={(event) =>
						setFilter(event.target.value as "all" | FeedbackStatus)
					}
				>
					<option value="all">All statuses</option>
					{FEEDBACK_STATUSES.map(([value, label]) => (
						<option key={value} value={value}>
							{label}
						</option>
					))}
				</select>
			</div>
			<p className="empty">
				Messages people chose to send from the app. Unlike usage, this is text
				they wrote. Replies and status changes show up in the sender's own
				Feedback section in the app.
			</p>
			<Failure message={feedback.error} onRetry={feedback.reload} />
			{!feedback.data && !feedback.error ? (
				<SkeletonRows label="Loading feedback" />
			) : null}
			{feedback.data && items.length === 0 ? (
				<EmptyState title="No feedback yet">
					What people write in the app will show up here.
				</EmptyState>
			) : null}
			{items.length > 0 && shown.length === 0 ? (
				<EmptyState title="Nothing with that status" />
			) : null}
			<div className="rows">
				{shown.map((item) => (
					<FeedbackCard
						key={item.id}
						item={item}
						identity={identity}
						onChanged={(updated) =>
							setEdits((current) => ({ ...current, [updated.id]: updated }))
						}
					/>
				))}
			</div>
		</section>
	);
}

/** How many usage requests wait for an answer; refreshed every minute and after each decision. */
function useWaitingCount(): number {
	const [count, setCount] = useState(0);
	useEffect(() => {
		let live = true;
		const load = () =>
			api<{ requests: unknown[] }>("/v1/budget-bumps?status=pending")
				.then((result) => live && setCount(result.requests.length))
				.catch(() => undefined);
		load();
		const timer = window.setInterval(load, 60_000);
		window.addEventListener(WAITING_CHANGED, load);
		return () => {
			live = false;
			window.clearInterval(timer);
			window.removeEventListener(WAITING_CHANGED, load);
		};
	}, []);
	return count;
}

export function AdminApp({
	identity,
	site = false,
}: {
	identity: Identity;
	/** Drawn by the website itself, with its own styles (web.css). */
	site?: boolean;
}) {
	const waiting = useWaitingCount();
	const [page, setPage] = useState(() => adminPage(window.location.pathname));
	// Back and forward move between sections without loading the page again.
	useEffect(() => {
		const onPop = () => setPage(adminPage(window.location.pathname));
		window.addEventListener("popstate", onPop);
		return () => window.removeEventListener("popstate", onPop);
	}, []);
	/** A section link switches in place: a full load blanks the page and its
	 * layout jumps while it comes back. A modified click still opens a tab. */
	const go = useCallback(
		(event: React.MouseEvent<HTMLAnchorElement>, id: Page) => {
			if (
				event.button !== 0 ||
				event.metaKey ||
				event.ctrlKey ||
				event.shiftKey ||
				event.altKey
			)
				return;
			event.preventDefault();
			if (id !== adminPage(window.location.pathname))
				window.history.pushState(null, "", `/admin/${id}`);
			setPage(id);
			window.scrollTo(0, 0);
		},
		[],
	);
	const [days, setDays] = useState(30);
	const usagePage =
		page !== "connectors" &&
		page !== "budgets" &&
		page !== "feedback" &&
		page !== "cloud" &&
		page !== "memory" &&
		page !== "slack";
	const onDays = useCallback((value: number) => setDays(value), []);
	const content = (
		<>
			{page === "overview" ? <OverviewPage days={days} /> : null}
			{page === "users" ? <UsersPage days={days} identity={identity} /> : null}
			{page === "activity" ? <ActivityPage days={days} /> : null}
			{page === "models" ? (
				<ModelsPage days={days} identity={identity} />
			) : null}
			{page === "connectors" ? <ConnectorsPage identity={identity} /> : null}
			{page === "cloud" ? <CloudTasks identity={identity} /> : null}
			{page === "memory" ? <MemoryPolicy identity={identity} /> : null}
			{page === "slack" ? <SlackPolicy identity={identity} /> : null}
			{page === "health" ? <HealthPage days={days} /> : null}
			{page === "budgets" ? <BudgetsPage identity={identity} /> : null}
			{page === "feedback" ? <FeedbackPage identity={identity} /> : null}
		</>
	);
	const tabCount =
		waiting > 0 ? (
			<span
				className="tab-count"
				role="status"
				aria-label={`${waiting} waiting for an answer`}
			>
				{waiting}
			</span>
		) : null;
	if (IN_APP) {
		const label = PAGES.find(([id]) => id === page)?.[1] ?? "Overview";
		return (
			<div className="app-layout">
				<nav className="app-nav" aria-label="Admin sections">
					<h2>Admin</h2>
					{PAGES.map(([id, name]) => (
						<a
							key={id}
							href={`/admin/${id}`}
							onClick={(event) => go(event, id)}
							aria-current={id === page ? "page" : undefined}
						>
							{name}
							{id === "budgets" ? tabCount : null}
						</a>
					))}
				</nav>
				<div className="app-page">
					<header className="app-head">
						<div>
							<div className="eyebrow">ADMIN</div>
							<h1>{label}</h1>
						</div>
						{usagePage ? <DaySegments days={days} onChange={onDays} /> : null}
					</header>
					{content}
				</div>
			</div>
		);
	}
	if (!site) {
		// The app's Admin screen bundles styles.css only, so it keeps the
		// page head and tabs, not the website's layout.
		return (
			<>
				<div className="page-head">
					<h1>Admin</h1>
					<p>
						Usage across everyone, the connector catalog and model routing.
						Counts and costs only; no prompts or chat titles.
					</p>
				</div>
				<nav className="tabs" aria-label="Admin sections">
					{PAGES.map(([id, label]) => (
						<a
							key={id}
							href={`/admin/${id}`}
							onClick={(event) => go(event, id)}
							aria-current={id === page ? "page" : undefined}
						>
							{label}
							{id === "budgets" ? tabCount : null}
						</a>
					))}
					{usagePage ? <DayPicker days={days} onChange={onDays} /> : null}
				</nav>
				{content}
			</>
		);
	}
	const label = PAGES.find(([id]) => id === page)?.[1] ?? "Overview";
	const pick = (id: Page) => {
		if (id !== adminPage(window.location.pathname))
			window.history.pushState(null, "", `/admin/${id}`);
		setPage(id);
		window.scrollTo(0, 0);
	};
	return (
		<div className="wlayout">
			<aside aria-label="Admin sections">
				<small>ADMIN</small>
				{PAGES.map(([id, name]) => (
					<a
						key={id}
						href={`/admin/${id}`}
						onClick={(event) => go(event, id)}
						className={id === page ? "on" : undefined}
						aria-current={id === page ? "page" : undefined}
					>
						<Icon name={PAGE_ICONS[id]} />
						{name}
						{id === "budgets" && waiting > 0 ? (
							<span
								className="wpush whot"
								role="status"
								aria-label={`${waiting} waiting for an answer`}
							>
								{waiting}
							</span>
						) : null}
					</a>
				))}
			</aside>
			<label className="wcompact-nav">
				Admin
				<select
					value={page}
					onChange={(event) => pick(event.target.value as Page)}
				>
					{PAGES.map(([id, name]) => (
						<option key={id} value={id}>
							{id === "budgets" && waiting > 0 ? `${name} (${waiting})` : name}
						</option>
					))}
				</select>
			</label>
			<div className="wmin wadmin">
				<div className="wrow between wtitle">
					<h1>{label}</h1>
					{usagePage ? (
						<Seg
							label="Period"
							options={[
								[0, "This month"],
								[7, "7 days"],
								[30, "30 days"],
								[90, "90 days"],
							]}
							value={days}
							onChange={onDays}
						/>
					) : null}
				</div>
				{content}
			</div>
		</div>
	);
}
