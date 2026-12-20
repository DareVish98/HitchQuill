import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { ArtifactsPage } from "./ArtifactsPage";
import { AdminApp } from "./admin/AdminApp";
import "./inApp";
import { EmptyState, SkeletonFigures, SkeletonRows } from "./ui";
import "./styles.css";

type Health = {
	status: string;
	ready: boolean;
	database: { ok: boolean; latencyMs?: number; error?: string };
	databaseConfigured: boolean;
	objectStorageConfigured: boolean;
	oidcConfigured: boolean;
};
type Identity = {
	userId: string;
	name?: string;
	tenantId: string;
	roles: string[];
	teams: string[];
	edition?: string;
	csrfToken?: string;
};
type Dashboard = {
	totals: {
		input_tokens: string;
		output_tokens: string;
		cost_micros: string;
		unpriced_requests?: string;
	};
	breakdown: Array<{
		provider_id: string;
		model_id: string;
		cost_micros: string;
		requests: string;
		unpriced_requests?: string;
	}>;
	denials: string;
	privacy: string;
};
type OwnCall = {
	at: string;
	modelId: string;
	inputTokens: number;
	outputTokens: number;
	costMicros: string;
	priceUnavailable?: boolean;
	latencyMs: number | null;
	autoRouted?: boolean;
	escalated?: boolean;
	failed?: boolean;
};
type BudgetBumpAction = {
	id: string;
	actorId: string;
	actorRole: string;
	action: string;
	stage: number;
	comment?: string;
	createdAt: string;
	metadata: Record<string, unknown>;
};
type BudgetBump = {
	id: string;
	requester_id: string;
	scope_type: string;
	scope_id: string;
	amount_micros: string;
	currency: string;
	period_type: string;
	reason: string;
	permanent: boolean;
	effective_at?: string;
	expires_at?: string;
	status: string;
	required_stages: number;
	current_stage: number;
	version: number;
	created_at: string;
	actions: BudgetBumpAction[];
};
type HarnessCatalogEntry = {
	id: string;
	harnessId: string;
	name: string;
	version: string;
	manifestDigest: string;
	signingKeyId: string;
	transportType: string;
	capabilities: string[];
	brokeredTools: string[];
	models: string[];
	dataResidency: string[];
	license: string;
	sbomUrl: string;
	revoked: boolean;
	publishedAt: string;
};
type HarnessPolicy = {
	customHarnesses: "allow" | "signed-only" | "deny";
	allowedHarnessIds: string[];
	pinnedVersions: Record<string, string>;
	minimumVersions: Record<string, string>;
	revokedDigests: string[];
	allowedCapabilities: string[];
	allowedTools: string[];
	allowedModels: string[];
	allowedResidencies: string[];
	remoteEndpoints: boolean;
};

/** A JSON body, or a plain-language error when the service answered with
 * something else (an error page from the gateway, for instance). */
/** The body as JSON, or null when it is empty (never throws on "no content"). */
async function jsonOrNull<T>(response: Response): Promise<T | null> {
	const text = await response.text();
	return text.trim() ? (JSON.parse(text) as T) : null;
}

async function readJson<T>(response: Response, what: string): Promise<T> {
	const type = response.headers.get("content-type") ?? "";
	if (!type.includes("json"))
		throw new Error(`${what} isn't responding. It may be starting or down.`);
	return (await response.json()) as T;
}

/** One line in Terminal installs or updates HitchQuill; it then updates itself. */
function InstallPanel() {
	const command = `curl -fsSL ${window.location.origin}/install | bash`;
	const [copied, setCopied] = useState(false);
	return (
		<section className="panel install" aria-labelledby="install-title">
			<h2 id="install-title">Install HitchQuill on your Mac</h2>
			<p>
				Open Terminal, paste this line and press Return. It puts HitchQuill in
				Applications and opens it. After that HitchQuill keeps itself up to
				date.
			</p>
			<div className="command">
				<code>{command}</code>
				<button
					type="button"
					className="btn"
					onClick={() =>
						void navigator.clipboard.writeText(command).then(() => {
							setCopied(true);
							setTimeout(() => setCopied(false), 2000);
						})
					}
				>
					{copied ? "Copied" : "Copy"}
				</button>
			</div>
		</section>
	);
}

// Sign-in happens at the gateway (Envoy redirects to Entra before this page is
// served). Calls the page makes carry X-Requested-With so Envoy answers an
// expired sign-in with a 401 instead of a redirect; reloading the page then
// lets the gateway refresh or redo the sign-in. Once per 30 seconds, so a
// persistent failure shows an error rather than looping.
const RELOAD_KEY = "hitchquill-gateway-reload";
const pageFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
	const url = new URL(
		typeof input === "string" || input instanceof URL ? input : input.url,
		window.location.href,
	);
	if (url.origin !== window.location.origin || !url.pathname.startsWith("/api"))
		return pageFetch(input, init);
	const headers = new Headers(
		init?.headers ?? (input instanceof Request ? input.headers : undefined),
	);
	headers.set("x-requested-with", "XMLHttpRequest");
	const response = await pageFetch(input, { ...init, headers });
	if (response.status === 401) {
		try {
			const last = Number(sessionStorage.getItem(RELOAD_KEY) ?? 0);
			if (Date.now() - last > 30_000) {
				sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
				window.location.reload();
			}
		} catch {
			// Without storage the page just shows the 401.
		}
	}
	return response;
};

function App() {
	const [health, setHealth] = useState<Health | null>(null);
	const [identity, setIdentity] = useState<Identity | null>(null);
	const [dashboard, setDashboard] = useState<Dashboard | null>(null);
	const [ownCalls, setOwnCalls] = useState<OwnCall[]>([]);
	const [period, setPeriod] = useState<"month" | "7" | "30">("month");
	const [harnesses, setHarnesses] = useState<HarnessCatalogEntry[]>([]);
	const [harnessPolicy, setHarnessPolicy] = useState<HarnessPolicy | null>(
		null,
	);
	const [ownBumps, setOwnBumps] = useState<BudgetBump[]>([]);
	const [error, setError] = useState("");
	const [healthChecked, setHealthChecked] = useState(false);
	const [identityChecked, setIdentityChecked] = useState(false);
	if (window.location.pathname === "/budget-bumps")
		window.location.replace("/admin/budgets");
	const isAdminPage = window.location.pathname.startsWith("/admin");
	const isArtifactsPage = window.location.pathname.startsWith("/artifacts");
	const refresh = React.useCallback(() => {
		fetch("/api/auth/me", { credentials: "include" })
			.then(async (response) => {
				if (response.status === 401) return null;
				if (!response.ok) throw new Error("Identity service unavailable");
				return await readJson<Identity>(response, "The sign-in service");
			})
			.then(async (me) => {
				setIdentity(me);
				if (!me) return;
				const get = (path: string) =>
					fetch(`/api${path}`, { credentials: "include" });
				// The usage figures load for the chosen period, in the effect below.
				// Their own recent model calls; the page works without them.
				const callsResponse = await get("/v1/usage/activity?limit=50").catch(
					() => undefined,
				);
				setOwnCalls(
					callsResponse?.ok
						? ((await jsonOrNull<{ activity: OwnCall[] }>(callsResponse))
								?.activity ?? [])
						: [],
				);
				// Approved harnesses, harness policy and budget requests are for admins.
				if (!me.roles.includes("admin")) return;
				const [harnessResponse, policyResponse, ownBumpsResponse] =
					await Promise.all([
						get("/v1/harnesses"),
						get("/v1/harness-policy"),
						get("/v1/budget-bumps/mine"),
					]);
				if (!harnessResponse.ok) throw new Error("Harness catalog unavailable");
				if (!ownBumpsResponse.ok)
					throw new Error("Budget request history unavailable");
				setHarnesses(
					(await jsonOrNull<HarnessCatalogEntry[]>(harnessResponse)) ?? [],
				);
				setOwnBumps(
					(await jsonOrNull<{ requests: BudgetBump[] }>(ownBumpsResponse))
						?.requests ?? [],
				);
				// No policy published yet is normal: it is a 404 or an empty body.
				setHarnessPolicy(
					policyResponse.ok
						? ((await jsonOrNull<HarnessPolicy>(policyResponse)) ?? null)
						: null,
				);
			})
			.catch((reason) =>
				setError(reason instanceof Error ? reason.message : String(reason)),
			)
			.finally(() => setIdentityChecked(true));
	}, []);
	useEffect(() => {
		fetch("/api/health")
			.then((response) => readJson<Health>(response, "The control plane"))
			.then(setHealth)
			.catch(() => setHealth(null))
			.finally(() => setHealthChecked(true));
		refresh();
	}, [refresh]);
	// Spend and tokens for the chosen period: this month, or the last 7 or 30 days.
	useEffect(() => {
		if (!identity) return;
		// "Your usage" is the signed-in person's own. An operator who sends no
		// person is answered with everyone's, so the person is always named.
		const params = new URLSearchParams({ userId: identity.userId });
		if (period !== "month") params.set("days", period);
		fetch(`/api/v1/usage/dashboard?${params}`, { credentials: "include" })
			.then(async (response) => {
				if (!response.ok) throw new Error("Usage dashboard unavailable");
				setDashboard((await jsonOrNull<Dashboard>(response)) ?? null);
			})
			.catch((reason) =>
				setError(reason instanceof Error ? reason.message : String(reason)),
			);
	}, [identity, period]);
	// Under a cent keeps four decimals, so a cached call is not shown as free.
	const formatUsd = (micros: string) => {
		const amount = Number(micros);
		return new Intl.NumberFormat(undefined, {
			style: "currency",
			currency: "USD",
			...(amount > 0 && amount < 10_000
				? { minimumFractionDigits: 4, maximumFractionDigits: 4 }
				: {}),
		}).format(amount / 1_000_000);
	};
	const periodWords = {
		month: "Spend this month",
		"7": "Spend, last 7 days",
		"30": "Spend, last 30 days",
	}[period];
	const totalRequests = (dashboard?.breakdown ?? []).reduce(
		(sum, item) => sum + Number(item.requests),
		0,
	);
	const totalUnpriced = Number(dashboard?.totals.unpriced_requests ?? 0);
	const revokeHarness = async (id: string) => {
		if (!identity?.csrfToken) return;
		const response = await fetch(
			`/api/v1/harnesses/${encodeURIComponent(id)}`,
			{
				method: "DELETE",
				credentials: "include",
				headers: { "x-csrf-token": identity.csrfToken },
			},
		);
		if (!response.ok) {
			setError((await response.json()).error ?? "Harness revocation failed");
			return;
		}
		refresh();
	};

	const unreachable = healthChecked && !health;
	const connection: [string, string] = !healthChecked
		? ["", "Checking…"]
		: health?.status === "ok"
			? ["ok", "Online"]
			: ["bad", "Control plane unreachable"];
	const admin = Boolean(identity?.roles.includes("admin"));
	const topCost = Math.max(
		1,
		...(dashboard?.breakdown ?? []).map((item) => Number(item.cost_micros)),
	);
	const tokens = (value: string) =>
		new Intl.NumberFormat("en-US", { notation: "compact" }).format(
			Number(value),
		);

	return (
		<>
			<a className="skip" href="#main">
				Skip to content
			</a>
			<header className="top">
				<a className="brand" href="/">
					<img src="/hitchquill-mark.svg" alt="" width="30" height="30" />
					<span>HitchQuill</span>
				</a>
				<nav className="nav" aria-label="Sections">
					<a
						href="/"
						aria-current={isAdminPage || isArtifactsPage ? undefined : "page"}
					>
						Usage
					</a>
					<a
						href="/artifacts"
						aria-current={isArtifactsPage ? "page" : undefined}
					>
						Artifacts
					</a>
					{admin ? (
						<a href="/admin" aria-current={isAdminPage ? "page" : undefined}>
							Admin
						</a>
					) : null}
				</nav>
				<div className="account">
					<span className="chip" data-state={connection[0]} role="status">
						{connection[1]}
					</span>
					{identity ? (
						<>
							<span className="who" title={identity.userId}>
								{identity.name ?? identity.userId}
							</span>
							<button
								type="button"
								onClick={() => window.location.assign("/oauth2/logout")}
							>
								Sign out
							</button>
						</>
					) : null}
				</div>
			</header>
			<main id="main">
				{isAdminPage || isArtifactsPage ? null : (
					<div className="page-head">
						<h1>Your usage</h1>
						<p>What you have used with HitchQuill.</p>
						<label className="period-pick">
							<span>Period</span>
							<select
								value={period}
								onChange={(event) =>
									setPeriod(event.target.value as "month" | "7" | "30")
								}
							>
								<option value="month">This month</option>
								<option value="7">Last 7 days</option>
								<option value="30">Last 30 days</option>
							</select>
						</label>
					</div>
				)}
				{unreachable ? (
					<div className="notice" role="alert">
						<strong>Can't reach the control plane</strong>
						<p>
							Sign-in and usage need it. It may still be starting; try again in
							a minute. If this keeps happening, tell the HitchQuill team.
						</p>
					</div>
				) : error ? (
					<div className="notice" role="alert">
						<strong>Something went wrong</strong>
						<p>{error}</p>
					</div>
				) : null}
				{(isAdminPage || isArtifactsPage) &&
				!identityChecked &&
				!unreachable &&
				!error ? (
					<section className="panel">
						<SkeletonRows label="Checking your sign-in" rows={5} />
					</section>
				) : null}
				{isAdminPage && identity && !admin ? (
					<section className="panel">
						<h2>Administrator access required</h2>
						<p>The admin section is only for administrators.</p>
						<a className="btn" href="/">
							Back to your usage
						</a>
					</section>
				) : null}
				{isAdminPage && admin && identity ? (
					<AdminApp identity={identity} />
				) : null}
				{isArtifactsPage && identity ? (
					<ArtifactsPage csrfToken={identity.csrfToken} />
				) : null}
				{isAdminPage || isArtifactsPage ? null : (
					<>
						<InstallPanel />
						{!dashboard && !error && !unreachable ? (
							<>
								<SkeletonFigures count={4} />
								<section className="panel">
									<SkeletonRows label="Loading your usage" />
								</section>
							</>
						) : null}
						{dashboard ? (
							<>
								<section className="figures" aria-label={periodWords}>
									<div className="figure lead">
										<span>{periodWords}</span>
										<strong>
											{totalRequests > 0 && totalUnpriced >= totalRequests
												? "Price unavailable"
												: formatUsd(dashboard.totals.cost_micros)}
										</strong>
										{totalUnpriced > 0 && totalUnpriced < totalRequests ? (
											<small className="warn">
												At least this much: {totalUnpriced.toLocaleString()} of{" "}
												{totalRequests.toLocaleString()} calls have no price
												yet.
											</small>
										) : null}
									</div>
									<div className="figure">
										<span>Input tokens</span>
										<strong>{tokens(dashboard.totals.input_tokens)}</strong>
									</div>
									<div className="figure">
										<span>Output tokens</span>
										<strong>{tokens(dashboard.totals.output_tokens)}</strong>
									</div>
									<div className="figure">
										<span>Requests refused</span>
										<strong>{dashboard.denials}</strong>
									</div>
								</section>
								<section className="panel" aria-labelledby="models-title">
									<div className="panel-head">
										<h2 id="models-title">Spend by model</h2>
										<small>{dashboard.breakdown.length} models</small>
									</div>
									{dashboard.breakdown.length === 0 ? (
										<EmptyState title="Nothing spent yet">
											Spend by model shows up here once you use HitchQuill.
										</EmptyState>
									) : (
										<div className="rows">
											{dashboard.breakdown.map((item) => (
												<div
													className="row"
													key={`${item.provider_id}/${item.model_id}`}
												>
													<span className="name">
														<strong>{item.model_id}</strong>
														<small>
															{item.provider_id} · {item.requests} requests
														</small>
													</span>
													<span className="bar" aria-hidden="true">
														<i
															style={{
																width: `${Math.max(2, (Number(item.cost_micros) / topCost) * 100)}%`,
															}}
														/>
													</span>
													<span className="amount">
														{Number(item.unpriced_requests ?? 0) >=
														Number(item.requests) ? (
															<span className="muted">no price yet</span>
														) : (
															formatUsd(item.cost_micros)
														)}
														{Number(item.unpriced_requests ?? 0) > 0 &&
														Number(item.unpriced_requests ?? 0) <
															Number(item.requests) ? (
															<small className="muted">
																+ {Number(item.unpriced_requests)} with no price
															</small>
														) : null}
													</span>
												</div>
											))}
										</div>
									)}
								</section>
								<section className="panel" aria-labelledby="calls-title">
									<div className="panel-head">
										<h2 id="calls-title">Your recent activity</h2>
										<small>latest {ownCalls.length} model calls</small>
									</div>
									{ownCalls.length === 0 ? (
										<EmptyState title="No model calls yet">
											Your latest calls will be listed here.
										</EmptyState>
									) : (
										<div className="table-scroll">
											<table className="grid">
												<thead>
													<tr>
														<th>When</th>
														<th>Model</th>
														<th className="num">In / out</th>
														<th className="num">Cost</th>
														<th className="num">Time</th>
														<th>Notes</th>
													</tr>
												</thead>
												<tbody>
													{ownCalls.map((call) => (
														<tr
															key={`${call.at}/${call.modelId}/${call.costMicros}/${call.inputTokens}`}
														>
															<td>{new Date(call.at).toLocaleString()}</td>
															<td>{call.autoRouted ? "Auto" : call.modelId}</td>
															<td className="num">
																{tokens(String(call.inputTokens))} /{" "}
																{tokens(String(call.outputTokens))}
															</td>
															<td className="num">
																{call.priceUnavailable ? (
																	<span
																		className="muted"
																		title="This model has no price yet, so its cost is unknown."
																	>
																		no price
																	</span>
																) : (
																	formatUsd(call.costMicros)
																)}
															</td>
															<td className="num">
																{call.latencyMs === null
																	? "-"
																	: `${(call.latencyMs / 1000).toFixed(1)}s`}
															</td>
															<td>
																{call.failed ? (
																	<span className="tag" data-tone="bad">
																		Failed
																	</span>
																) : call.escalated ? (
																	<span className="tag">Retried</span>
																) : null}
															</td>
														</tr>
													))}
												</tbody>
											</table>
										</div>
									)}
								</section>
								{admin ? (
									<section className="panel" aria-labelledby="mine-title">
										<h2 id="mine-title">Your budget requests</h2>
										{ownBumps.length === 0 ? (
											<p className="empty">
												You haven't asked for more budget.
											</p>
										) : (
											ownBumps.map((request) => (
												<div className="item" key={request.id}>
													<div>
														<strong>
															{formatUsd(request.amount_micros)} ·{" "}
															<span className="tag">{request.status}</span>
														</strong>
														<p>{request.reason}</p>
														<small>
															{request.scope_type}/{request.scope_id} · version{" "}
															{request.version} · {request.actions.length}{" "}
															recorded actions
														</small>
														{request.actions.map((action) => (
															<small key={action.id}>
																{new Date(action.createdAt).toLocaleString()} ·{" "}
																{action.action} by {action.actorId}
																{action.comment ? ` · ${action.comment}` : ""}
															</small>
														))}
													</div>
												</div>
											))
										)}
									</section>
								) : null}
								<p className="privacy">{dashboard.privacy}</p>
							</>
						) : null}
						{identity && admin ? (
							<>
								<section className="panel" aria-labelledby="harness-title">
									<div className="panel-head">
										<h2 id="harness-title">Approved harnesses</h2>
										<small>
											Signed releases with fixed digests. Secret values are
											never shown.
										</small>
									</div>
									{harnesses.length === 0 ? (
										<p className="empty">No harness releases are published.</p>
									) : (
										harnesses.map((harness) => (
											<div className="item" key={harness.id}>
												<div>
													<strong>
														{harness.name} · {harness.version}{" "}
														<span
															className="tag"
															data-tone={harness.revoked ? "bad" : undefined}
														>
															{harness.revoked ? "revoked" : "active"}
														</span>
													</strong>
													<small>
														{harness.harnessId} · {harness.transportType} ·{" "}
														{harness.license}
													</small>
													<small>
														Can: {harness.capabilities.join(", ") || "nothing"}
														{" · "}Tools:{" "}
														{harness.brokeredTools.join(", ") || "none"}
													</small>
													<span className="meta">
														{harness.manifestDigest.slice(0, 16)}… · key{" "}
														{harness.signingKeyId}
													</span>
												</div>
												{admin && !harness.revoked ? (
													<button
														className="danger"
														type="button"
														onClick={() => revokeHarness(harness.id)}
													>
														Revoke
													</button>
												) : null}
											</div>
										))
									)}
								</section>
								<section className="panel" aria-labelledby="policy-title">
									<h2 id="policy-title">Harness policy</h2>
									{harnessPolicy ? (
										<>
											<p>
												Custom harnesses:{" "}
												<strong>{harnessPolicy.customHarnesses}</strong> ·
												Remote endpoints:{" "}
												<strong>
													{harnessPolicy.remoteEndpoints ? "allowed" : "denied"}
												</strong>
											</p>
											<div className="rows">
												{Object.entries(harnessPolicy.pinnedVersions).map(
													([id, version]) => (
														<div className="item" key={id}>
															<span>{id} (pinned)</span>
															<strong>{version}</strong>
														</div>
													),
												)}
												{Object.entries(
													harnessPolicy.minimumVersions ?? {},
												).map(([id, version]) => (
													<div className="item" key={`minimum:${id}`}>
														<span>{id} (lowest allowed)</span>
														<strong>{version}</strong>
													</div>
												))}
												{harnessPolicy.revokedDigests.map((digest) => (
													<div className="item" key={digest}>
														<span>Revoked digest</span>
														<span className="meta">{digest.slice(0, 16)}…</span>
													</div>
												))}
											</div>
										</>
									) : (
										<p className="empty">
											No harness policy has been published.
										</p>
									)}
								</section>
							</>
						) : null}
					</>
				)}
			</main>
		</>
	);
}

const root = document.getElementById("root");
if (!root) throw new Error("missing application root");

createRoot(root).render(
	<React.StrictMode>
		<App />
	</React.StrictMode>,
);
