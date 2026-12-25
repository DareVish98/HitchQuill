import { useCallback, useEffect, useMemo, useState } from "react";
import { EmptyState, SkeletonRows } from "../ui";
import { Icon, type IconName } from "./icons";
import {
	COLORS,
	compact,
	DailyChart,
	daysFrom,
	Flat,
	modelName,
	Panel,
	type Point,
	Ring,
	Seg,
	Title,
	usd,
} from "./parts";
import {
	type BudgetBump,
	type Dashboard,
	type DayFigures,
	type HarnessCatalogEntry,
	type HarnessPolicy,
	type Identity,
	jsonOrNull,
	type OwnCall,
} from "./types";

type Period = "month" | "7" | "30";
type Metric = "cost_micros" | "tokens" | "requests";

const get = (path: string) => fetch(`/api${path}`, { credentials: "include" });

/** The first moment the period covers, as the server is asked to count it:
 * this month from local midnight on the 1st, as the app's Usage counts it. */
function periodStart(period: Period): Date {
	const now = new Date();
	if (period === "month") return new Date(now.getFullYear(), now.getMonth(), 1);
	return new Date(now.getTime() - Number(period) * 86_400_000);
}

function series(
	daily: DayFigures[] | undefined,
	days: string[],
	metric: Metric,
): Point[] {
	const byDay = new Map((daily ?? []).map((row) => [row.day, row]));
	return days.map((day) => ({
		day,
		value: Number(byDay.get(day)?.[metric] ?? 0),
	}));
}

function Stat({
	icon,
	label,
	value,
	note,
}: {
	icon: IconName;
	label: string;
	value: string;
	note: React.ReactNode;
}) {
	return (
		<div className="wstat">
			<div className="wrow">
				<Icon name={icon} />
				{label}
			</div>
			<strong>{value}</strong>
			<small>{note}</small>
		</div>
	);
}

export function UsagePage({
	identity,
	onError,
}: {
	identity: Identity;
	onError: (message: string) => void;
}) {
	const admin = identity.roles.includes("admin");
	const [period, setPeriod] = useState<Period>("month");
	const [view, setView] = useState<"overview" | "models">("overview");
	const [metric, setMetric] = useState<Metric>("cost_micros");
	const [detail, setDetail] = useState<string | null>(null);
	const [dashboard, setDashboard] = useState<Dashboard | null>(null);
	const [calls, setCalls] = useState<OwnCall[] | null>(null);
	const [allCalls, setAllCalls] = useState(false);
	const [bumps, setBumps] = useState<BudgetBump[]>([]);
	const [harnesses, setHarnesses] = useState<HarnessCatalogEntry[]>([]);
	const [policy, setPolicy] = useState<HarnessPolicy | null>(null);
	const [failed, setFailed] = useState("");
	const [attempt, setAttempt] = useState(0);

	// "Your usage" is the signed-in person's own. An operator who sends no
	// person is answered with everyone's, so the person is always named.
	// biome-ignore lint/correctness/useExhaustiveDependencies: attempt only asks for a retry
	useEffect(() => {
		const params = new URLSearchParams({ userId: identity.userId });
		if (period !== "month") params.set("days", period);
		else params.set("since", periodStart("month").toISOString());
		let live = true;
		// The old period's figures go at once, so they never sit on the new axis.
		setDashboard(null);
		setFailed("");
		get(`/v1/usage/dashboard?${params}`)
			.then(async (response) => {
				if (!response.ok)
					throw new Error("Your usage couldn't be loaded. Try again.");
				const body = await jsonOrNull<Dashboard>(response);
				if (live) setDashboard(body);
			})
			.catch((reason) => {
				if (live)
					setFailed(reason instanceof Error ? reason.message : String(reason));
			});
		return () => {
			live = false;
		};
	}, [identity.userId, period, attempt]);

	const loadAdminParts = useCallback(async () => {
		if (!admin) return;
		const [harnessResponse, policyResponse, bumpsResponse] = await Promise.all([
			get("/v1/harnesses"),
			get("/v1/harness-policy"),
			get("/v1/budget-bumps/mine"),
		]);
		if (!harnessResponse.ok) throw new Error("Harness catalog unavailable");
		if (!bumpsResponse.ok)
			throw new Error("Budget request history unavailable");
		setHarnesses(
			(await jsonOrNull<HarnessCatalogEntry[]>(harnessResponse)) ?? [],
		);
		setBumps(
			(await jsonOrNull<{ requests: BudgetBump[] }>(bumpsResponse))?.requests ??
				[],
		);
		// No policy published yet is normal: it is a 404 or an empty body.
		setPolicy(
			policyResponse.ok
				? await jsonOrNull<HarnessPolicy>(policyResponse)
				: null,
		);
	}, [admin]);

	useEffect(() => {
		// Their own recent model calls; the page works without them.
		get("/v1/usage/activity?limit=50")
			.then(async (response) =>
				setCalls(
					response.ok
						? ((await jsonOrNull<{ activity: OwnCall[] }>(response))
								?.activity ?? [])
						: [],
				),
			)
			.catch(() => setCalls([]));
		loadAdminParts().catch((reason) =>
			onError(reason instanceof Error ? reason.message : String(reason)),
		);
	}, [loadAdminParts, onError]);

	const revoke = async (id: string) => {
		if (!identity.csrfToken) return;
		const response = await fetch(
			`/api/v1/harnesses/${encodeURIComponent(id)}`,
			{
				method: "DELETE",
				credentials: "include",
				headers: { "x-csrf-token": identity.csrfToken },
			},
		);
		if (!response.ok) {
			onError(
				(await jsonOrNull<{ error?: string }>(response))?.error ??
					"Harness revocation failed",
			);
			return;
		}
		await loadAdminParts();
	};

	const days = useMemo(() => daysFrom(periodStart(period)), [period]);
	const models = dashboard?.breakdown ?? [];
	const key = (item: (typeof models)[number]) =>
		`${item.provider_id}/${modelName(item.model_id)}`;
	const totalCalls = models.reduce(
		(sum, item) => sum + Number(item.requests),
		0,
	);
	const unpriced = Number(dashboard?.totals.unpriced_requests ?? 0);
	const totalCost = Number(dashboard?.totals.cost_micros ?? 0);
	const refused = Number(dashboard?.denials ?? 0);
	const allUnpriced = (item: (typeof models)[number]) =>
		Number(item.unpriced_requests ?? 0) >= Number(item.requests);

	const header = (
		<Title
			name="Your usage"
			right={
				<>
					<Seg
						label="View"
						options={[
							["overview", "Overview"],
							["models", "Models"],
						]}
						value={view}
						onChange={(next) => {
							setView(next);
							setDetail(null);
						}}
					/>
					<select
						aria-label="Period"
						value={period}
						onChange={(event) => setPeriod(event.target.value as Period)}
					>
						<option value="month">This month</option>
						<option value="7">Last 7 days</option>
						<option value="30">Last 30 days</option>
					</select>
				</>
			}
		/>
	);

	if (!dashboard)
		return (
			<>
				{header}
				{failed ? (
					<div className="notice" role="alert">
						<strong>Something went wrong</strong>
						<p>{failed}</p>
						<div>
							<button type="button" onClick={() => setAttempt(attempt + 1)}>
								Try again
							</button>
						</div>
					</div>
				) : (
					<section className="wpanel">
						<SkeletonRows label="Loading your usage" />
					</section>
				)}
			</>
		);

	const stats = (
		<section className="wpanel wstats" aria-label="Totals for the period">
			<Stat
				icon="chart"
				label="Tracked spend"
				value={
					totalCalls > 0 && unpriced >= totalCalls
						? "Price unavailable"
						: usd(totalCost)
				}
				note={
					unpriced > 0 ? (
						<span className="wwarn">
							{unpriced.toLocaleString()} {unpriced === 1 ? "call" : "calls"}{" "}
							pending pricing
						</span>
					) : (
						"Every call priced"
					)
				}
			/>
			<Stat
				icon="layers"
				label="Input tokens"
				value={compact(Number(dashboard.totals.input_tokens))}
				note={`Across ${models.length} ${models.length === 1 ? "model" : "models"}`}
			/>
			<Stat
				icon="terminal"
				label="Output tokens"
				value={compact(Number(dashboard.totals.output_tokens))}
				note={`${totalCalls.toLocaleString()} total calls`}
			/>
			<Stat
				icon="shield"
				label="Requests refused"
				value={refused.toLocaleString()}
				note={
					totalCalls + refused > 0
						? `${((refused / (totalCalls + refused)) * 100).toFixed(2)}% of calls`
						: "None this period"
				}
			/>
		</section>
	);

	const metricName = {
		cost_micros: "Daily spend",
		tokens: "Daily tokens",
		requests: "Daily calls",
	}[metric];
	const top = models.slice(0, 3);
	const rest = models.slice(3);
	// The top three keep their table colours; the rest share a neutral one.
	const parts = [
		...top.map((item, i) => ({
			key: key(item),
			name: modelName(item.model_id),
			value: Number(item.cost_micros),
			label: allUnpriced(item) ? "No price" : usd(Number(item.cost_micros)),
			colour: COLORS[i] ?? "#8a8f99",
		})),
		...(rest.length
			? [
					{
						key: "other",
						name: "Other models",
						value: rest.reduce(
							(sum, item) => sum + Number(item.cost_micros),
							0,
						),
						label: usd(
							rest.reduce((sum, item) => sum + Number(item.cost_micros), 0),
						),
						colour: "#6b6f78",
					},
				]
			: []),
	];
	const overview = (
		<div className="wpair">
			<Panel
				title={metricName}
				right={
					<Seg
						label="Measure"
						options={[
							["cost_micros", "Spend"],
							["tokens", "Tokens"],
							["requests", "Calls"],
						]}
						value={metric}
						onChange={setMetric}
					/>
				}
			>
				<DailyChart
					label={metricName}
					points={series(dashboard.daily, days, metric)}
					money={metric === "cost_micros"}
					format={(value) =>
						metric === "cost_micros"
							? usd(value)
							: Math.round(value).toLocaleString()
					}
				/>
			</Panel>
			<Panel
				title="Spend by model"
				right={
					<Flat
						icon="arrow"
						onClick={() => {
							setView("models");
							setDetail(null);
							window.scrollTo(0, 0);
						}}
					>
						View all
					</Flat>
				}
			>
				{models.length === 0 ? (
					<EmptyState title="Nothing spent yet">
						Spend by model shows up here once you use HitchQuill.
					</EmptyState>
				) : (
					<Ring
						parts={parts}
						count={models.length}
						onPick={(index) => {
							setView("models");
							const picked = models[index];
							setDetail(index < 3 && picked ? key(picked) : null);
							window.scrollTo(0, 0);
						}}
					/>
				)}
			</Panel>
		</div>
	);

	const chosen = models.find((item) => key(item) === detail);
	const table = (
		<Panel
			title="Model breakdown"
			right={<small>Select a model for its daily spend</small>}
		>
			{models.length === 0 ? (
				<EmptyState title="No model calls yet">
					Each model you use is listed here with its calls and spend.
				</EmptyState>
			) : (
				<div className="wscroll">
					<table className="wtable">
						<thead>
							<tr>
								<th>Model</th>
								<th>Provider</th>
								<th>Calls</th>
								<th>Input</th>
								<th>Output</th>
								<th>Share</th>
								<th>Spend</th>
							</tr>
						</thead>
						<tbody>
							{models.map((item, i) => {
								const share =
									totalCost > 0
										? (Number(item.cost_micros) / totalCost) * 100
										: 0;
								const colour = COLORS[i % COLORS.length];
								return (
									<tr key={key(item)}>
										<td>
											<button
												type="button"
												className="wflat"
												aria-pressed={detail === key(item)}
												onClick={() =>
													setDetail(detail === key(item) ? null : key(item))
												}
											>
												<i style={{ color: colour }} />
												{item.model_id}
											</button>
										</td>
										<td>{item.provider_id}</td>
										<td>{Number(item.requests).toLocaleString()}</td>
										<td>
											{item.input_tokens === undefined
												? "—"
												: compact(Number(item.input_tokens))}
										</td>
										<td>
											{item.output_tokens === undefined
												? "—"
												: compact(Number(item.output_tokens))}
										</td>
										<td>
											<span className="wbar">
												<span
													style={{ background: colour, width: `${share}%` }}
												/>
											</span>
											{share.toFixed(1)}%
										</td>
										<td>
											{allUnpriced(item) ? (
												<span className="wmut">Pending</span>
											) : (
												usd(item.cost_micros)
											)}
											{Number(item.unpriced_requests ?? 0) > 0 &&
											!allUnpriced(item) ? (
												<small className="wwarn wnote">
													+ {Number(item.unpriced_requests).toLocaleString()}{" "}
													with no price
												</small>
											) : null}
										</td>
									</tr>
								);
							})}
						</tbody>
					</table>
				</div>
			)}
		</Panel>
	);
	const modelsView = (
		<>
			{chosen ? (
				<Panel
					title={modelName(chosen.model_id)}
					right={
						<Flat icon="close" onClick={() => setDetail(null)}>
							Close
						</Flat>
					}
				>
					{allUnpriced(chosen) ? (
						<p>Pricing is pending for this model.</p>
					) : (
						<DailyChart
							label={`Daily spend on ${modelName(chosen.model_id)}`}
							points={series(chosen.daily, days, "cost_micros")}
							money
							format={usd}
						/>
					)}
				</Panel>
			) : null}
			{table}
		</>
	);

	const shown = (calls ?? []).slice(0, allCalls ? 50 : 5);
	return (
		<>
			{header}
			{stats}
			{view === "overview" ? overview : modelsView}
			<Panel
				title="Your recent activity"
				right={
					(calls?.length ?? 0) > 5 ? (
						<Flat onClick={() => setAllCalls(!allCalls)}>
							{allCalls ? "Show fewer" : "Show all calls"}
						</Flat>
					) : null
				}
			>
				{calls === null ? (
					<SkeletonRows label="Loading your calls" rows={3} />
				) : calls.length === 0 ? (
					<EmptyState title="No model calls yet">
						Your latest calls will be listed here.
					</EmptyState>
				) : (
					<div className="wscroll">
						<table className="wtable">
							<thead>
								<tr>
									<th>When</th>
									<th>Model</th>
									<th>In / out</th>
									<th>Cost</th>
									<th>Time</th>
									<th>Notes</th>
								</tr>
							</thead>
							<tbody>
								{shown.map((call) => (
									<tr
										key={`${call.at}/${call.modelId}/${call.costMicros}/${call.inputTokens}`}
									>
										<td>{new Date(call.at).toLocaleString()}</td>
										<td>
											{call.autoRouted
												? `Auto · ${call.modelId}`
												: call.modelId}
										</td>
										<td>
											{compact(call.inputTokens)} / {compact(call.outputTokens)}
										</td>
										<td>
											{call.priceUnavailable ? (
												<span
													className="wmut"
													title="This model has no price yet, so its cost is unknown."
												>
													No price
												</span>
											) : (
												usd(call.costMicros)
											)}
										</td>
										<td>
											{call.latencyMs === null
												? "—"
												: `${(call.latencyMs / 1000).toFixed(1)}s`}
										</td>
										<td>
											{call.failed ? (
												<span className="wwarn">Failed</span>
											) : call.escalated ? (
												"Escalated"
											) : (
												"—"
											)}
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				)}
			</Panel>
			{admin ? (
				<details className="wdetails">
					<summary>Your budget requests</summary>
					{bumps.length === 0 ? (
						<p>You haven't asked for more budget.</p>
					) : (
						bumps.map((request) => (
							<div className="wline" key={request.id}>
								<b>
									{usd(request.amount_micros)} · {request.period_type} ·{" "}
									{request.status}
								</b>
								<p>{request.reason}</p>
								<small>
									{request.scope_type}/{request.scope_id} · version{" "}
									{request.version} · {request.actions.length} recorded actions
								</small>
								{request.actions.map((action) => (
									<p key={action.id}>
										{new Date(action.createdAt).toLocaleString()} ·{" "}
										{action.action} by {action.actorId}
										{action.comment ? ` · ${action.comment}` : ""}
									</p>
								))}
							</div>
						))
					)}
				</details>
			) : null}
			<p className="wprivacy">{dashboard.privacy}</p>
			{admin ? (
				<>
					<details className="wdetails">
						<summary>Approved harnesses</summary>
						{harnesses.length === 0 ? (
							<p>No harness releases are published.</p>
						) : (
							harnesses.map((harness) => (
								<div className="wline" key={harness.id}>
									<div className="wrow between">
										<b>
											{harness.name} · {harness.version} ·{" "}
											{harness.revoked ? "Revoked" : "Active"}
										</b>
										{harness.revoked ? null : (
											<button
												type="button"
												onClick={() => void revoke(harness.id)}
											>
												Revoke
											</button>
										)}
									</div>
									<p>
										{harness.harnessId} · {harness.transportType} ·{" "}
										{harness.license}
									</p>
									Can: {harness.capabilities.join(", ") || "nothing"} · Tools:{" "}
									{harness.brokeredTools.join(", ") || "none"}
									<br />
									<small>
										{harness.manifestDigest.slice(0, 16)}… · key{" "}
										{harness.signingKeyId}
									</small>
								</div>
							))
						)}
					</details>
					<details className="wdetails">
						<summary>Harness policy</summary>
						{policy ? (
							<>
								<p>
									Custom harnesses: {policy.customHarnesses} · Remote endpoints{" "}
									{policy.remoteEndpoints ? "allowed" : "denied"}
								</p>
								{Object.entries(policy.pinnedVersions).map(([id, version]) => (
									<p key={id}>
										{id} (pinned) · {version}
									</p>
								))}
								{Object.entries(policy.minimumVersions ?? {}).map(
									([id, version]) => (
										<p key={`min:${id}`}>
											{id} (lowest allowed) · {version}
										</p>
									),
								)}
								{policy.revokedDigests.map((digest) => (
									<p key={digest}>Revoked digest · {digest.slice(0, 16)}…</p>
								))}
							</>
						) : (
							<p>No harness policy has been published.</p>
						)}
					</details>
				</>
			) : null}
		</>
	);
}
