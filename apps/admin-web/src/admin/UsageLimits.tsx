import { useState } from "react";
import { EmptyState, SkeletonRows } from "../ui";
import {
	api,
	type BudgetBump,
	type Identity,
	type PersonLimit,
	type PersonLimitEntry,
	rangeQuery,
	type UserRow,
	usd,
} from "./api";
import { Failure, Segmented, useLoad } from "./shared";
import {
	checkForm,
	checkPersonLimit,
	checkShared,
	dollarsToMicros,
	EDITION_LABEL,
	type Edition,
	type EditionForm,
	formatDollars,
	isDirty,
	MAX_AMOUNTS,
	microsToDollars,
	offerRows,
	type SharedForm,
	sharedDirty,
	toForm,
	toSharedForm,
	type UsageLimitsDoc,
} from "./usage-limits";

const EDITIONS: Edition[] = ["developer", "business"];

/** A conflict means someone saved first; say so plainly. */
function saveError(reason: unknown): string {
	const message = reason instanceof Error ? reason.message : String(reason);
	return /version conflict/.test(message)
		? "Someone else changed these settings. They have been reloaded, so look them over and save again."
		: message;
}

function Dollars({
	id,
	label,
	value,
	invalid,
	onChange,
}: {
	id: string;
	label: string;
	value: string;
	invalid?: boolean;
	onChange: (value: string) => void;
}) {
	return (
		<span className="money">
			$
			<input
				id={id}
				value={value}
				inputMode="decimal"
				aria-label={label}
				aria-invalid={invalid || undefined}
				onChange={(event) => onChange(event.target.value)}
			/>
		</span>
	);
}

export function UsageLimitsPanels({ identity }: { identity: Identity }) {
	const doc = useLoad(() => api<UsageLimitsDoc>("/v1/admin/usage-limits"), []);
	const [edition, setEdition] = useState<Edition>("developer");
	// What has been typed and not saved, per edition. Absent means "as saved".
	const [drafts, setDrafts] = useState<Partial<Record<Edition, EditionForm>>>(
		{},
	);
	const [sharedDraft, setSharedDraft] = useState<SharedForm | undefined>();
	const [adding, setAdding] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [note, setNote] = useState("");

	if (!doc.data)
		return (
			<>
				<Failure message={doc.error} onRetry={doc.reload} />
				{doc.error ? null : (
					<section className="panel">
						<SkeletonRows label="Loading usage limits" />
					</section>
				)}
			</>
		);

	const saved = doc.data[edition];
	const form = drafts[edition] ?? toForm(saved);
	const check = checkForm(form, saved);
	const dirty = isDirty(form, saved);
	const label = EDITION_LABEL[edition];
	const edit = (patch: Partial<EditionForm>) => {
		setNote("");
		setDrafts({ ...drafts, [edition]: { ...form, ...patch } });
	};
	const discard = () => {
		setError("");
		setNote("");
		setAdding("");
		setDrafts({ ...drafts, [edition]: undefined });
	};
	const addAmount = () => {
		const text = adding.trim();
		if (!text) return;
		const micros = dollarsToMicros(text);
		// The same amount twice is never wanted; a typo is left for the check to explain.
		const already =
			micros !== undefined &&
			form.amounts.some((amount) => dollarsToMicros(amount) === micros);
		// Keep the list smallest to largest; something that is not a dollar amount
		// stays at the end, where the check explains what is wrong with it.
		const order = (amount: string) => {
			const value = dollarsToMicros(amount);
			return value === undefined
				? Number.POSITIVE_INFINITY
				: Number(BigInt(value));
		};
		if (!already)
			edit({
				amounts: [...form.amounts, text].sort((a, b) => order(a) - order(b)),
			});
		setAdding("");
	};
	const reloadAfterConflict = (reason: unknown) => {
		setError(saveError(reason));
		if (reason instanceof Error && /version conflict/.test(reason.message)) {
			setDrafts({});
			setSharedDraft(undefined);
			doc.reload();
		}
	};
	const saveEdition = async () => {
		if (!check.payload) return;
		setBusy(true);
		setError("");
		setNote("");
		try {
			await api("/v1/admin/usage-limits", {
				method: "PUT",
				csrf: identity.csrfToken,
				body: { [edition]: check.payload },
			});
			setDrafts({ ...drafts, [edition]: undefined });
			setNote(`${label} settings saved.`);
			doc.reload();
		} catch (reason) {
			reloadAfterConflict(reason);
		} finally {
			setBusy(false);
		}
	};

	const shared = doc.data.shared;
	const sharedForm = sharedDraft ?? toSharedForm(shared);
	const sharedCheck = checkShared(sharedForm, shared);
	const sharedChanged = sharedDirty(sharedForm, shared);
	const saveShared = async () => {
		if (!sharedCheck.payload) return;
		setBusy(true);
		setError("");
		setNote("");
		try {
			await api("/v1/admin/usage-limits", {
				method: "PUT",
				csrf: identity.csrfToken,
				body: { shared: sharedCheck.payload },
			});
			setSharedDraft(undefined);
			setNote("Warnings saved.");
			doc.reload();
		} catch (reason) {
			reloadAfterConflict(reason);
		} finally {
			setBusy(false);
		}
	};

	const rows = offerRows(form);
	const firstGroup = rows[0]?.fromMicros;

	return (
		<>
			<Failure message={error} />
			{note ? (
				<p className="hint" role="status">
					{note}
				</p>
			) : null}

			<section className="panel" aria-label="Usage limits by edition">
				<div className="panel-head">
					<h2>Usage limits</h2>
					<small>
						Developer and Business each have their own limit, amounts and rules.
					</small>
				</div>
				<div className="edbar">
					<span>Settings for</span>
					<Segmented
						label="Edition"
						value={edition}
						options={EDITIONS.map((id) => ({ id, label: EDITION_LABEL[id] }))}
						onChange={(next) => {
							setEdition(next);
							setError("");
							setNote("");
							setAdding("");
						}}
					/>
				</div>
				<div className="switch-row">
					<div>
						<strong>
							Limits are {form.enabled ? "on" : "off"} for {label}
						</strong>
						<p>
							{form.enabled
								? "Everyone gets a monthly limit. People can ask for more, and you decide what is approved."
								: "Nobody has a limit."}
							{form.enabled !== saved.enabled ? " Not saved yet." : ""}
						</p>
					</div>
					<Segmented
						label="Usage limits"
						value={form.enabled ? "on" : "off"}
						options={[
							{ id: "on", label: "On" },
							{ id: "off", label: "Off", off: true },
						]}
						onChange={(next) => edit({ enabled: next === "on" })}
					/>
				</div>
				{form.enabled ? null : (
					<div className="limit-notice" role="status">
						<strong>Usage will be unlimited for {label}.</strong> Nobody will
						have a limit, so nobody sees a banner or a Request usage button, and
						no request can be made. Spend is still recorded and shown on the
						Usage pages. The settings below are kept and apply again when you
						turn limits back on.
					</div>
				)}
			</section>

			<div className={form.enabled ? undefined : "dim"}>
				<section className="panel" aria-label="Limit and requests">
					<div className="panel-head">
						<h2>
							Limit and requests <span className="ed-tag">{label}</span>
						</h2>
						<small>
							Limits reset on the 1st of each month. A bump lasts until the end
							of that month.
						</small>
					</div>
					<div className="form">
						<label className="field" htmlFor="limit-starting">
							<span>Starting limit for everyone, per month</span>
							<Dollars
								id="limit-starting"
								label="Starting monthly limit in dollars"
								value={form.startingLimit}
								invalid={Boolean(check.errors.startingLimit)}
								onChange={(startingLimit) => edit({ startingLimit })}
							/>
							<span className="hint">
								{check.errors.startingLimit ??
									"A person can have their own on the Users page."}
							</span>
						</label>
						<label className="field" htmlFor="limit-ceiling">
							<span>Approve at once when the new limit is at most</span>
							<Dollars
								id="limit-ceiling"
								label="Approve-at-once line in dollars"
								value={form.ceiling}
								invalid={Boolean(check.errors.ceiling)}
								onChange={(ceiling) => edit({ ceiling })}
							/>
							<span className="hint">
								{check.errors.ceiling ??
									"Up to and including this. Above it, a request goes to the approvers."}
							</span>
						</label>
					</div>
					<fieldset className="field" style={{ margin: "14px 0" }}>
						<legend>Amounts people can request</legend>
						<div className="chips">
							{form.amounts.map((amount, index) => (
								<span className="limit-chip" key={amount}>
									${amount}
									<button
										type="button"
										aria-label={`Remove $${amount}`}
										onClick={() =>
											edit({
												amounts: form.amounts.filter((_, at) => at !== index),
											})
										}
									>
										×
									</button>
								</span>
							))}
							{form.amounts.length < MAX_AMOUNTS ? (
								<>
									<Dollars
										id="limit-add"
										label="Add an amount in dollars"
										value={adding}
										onChange={setAdding}
									/>
									<button
										type="button"
										onClick={addAmount}
										disabled={!adding.trim()}
									>
										Add
									</button>
								</>
							) : null}
						</div>
						<span className="hint">
							{check.errors.amounts ??
								"People pick one of these. They cannot type their own amount."}
						</span>
					</fieldset>
					<div className="form">
						<label className="field" htmlFor="limit-min">
							<span>Open requests once a person has used</span>
							<span className="money">
								<input
									id="limit-min"
									value={form.minPercent}
									inputMode="numeric"
									aria-invalid={check.errors.minPercent ? true : undefined}
									onChange={(event) => edit({ minPercent: event.target.value })}
								/>{" "}
								%
							</span>
							<span className="hint">
								{check.errors.minPercent ??
									"Below this, a request is refused because they still have usage left."}
							</span>
						</label>
					</div>
					{check.warnings.map((warning) => (
						<p className="hint" key={warning} role="status">
							{warning}
						</p>
					))}
					<div className="actions" style={{ justifyContent: "flex-start" }}>
						<button
							type="button"
							className="primary"
							disabled={busy || !dirty || !check.payload}
							onClick={saveEdition}
						>
							Save {label} settings
						</button>
						<button type="button" disabled={busy || !dirty} onClick={discard}>
							Revert
						</button>
					</div>
				</section>

				<section className="panel" aria-label="What a person will be offered">
					<div className="panel-head">
						<h2>
							What a person will be offered{" "}
							<span className="ed-tag">{label}</span>
						</h2>
						<small>
							{rows.length
								? "Someone who starts here and keeps asking. This follows the form above."
								: "Fix the settings above to see this."}
						</small>
					</div>
					{rows.length ? (
						<div className="table-wrap">
							<table className="preview-table">
								<thead>
									<tr>
										<th scope="col">Their limit</th>
										<th scope="col">They request</th>
										<th scope="col">New limit</th>
										<th scope="col">What happens</th>
									</tr>
								</thead>
								<tbody>
									{rows.map((row) => (
										<tr
											key={`${row.fromMicros}-${row.amountMicros}`}
											data-group={
												row.fromMicros === firstGroup ? "start" : "top"
											}
										>
											<td>{usd(row.fromMicros)}</td>
											<td>+{usd(row.amountMicros)}</td>
											<td>{usd(row.newLimitMicros)}</td>
											<td>
												<span className={row.instant ? "pill ok" : "pill wait"}>
													{row.instant
														? "Approved at once"
														: "Goes to approvers"}
												</span>
											</td>
										</tr>
									))}
								</tbody>
							</table>
						</div>
					) : null}
				</section>
			</div>

			<section className="panel" aria-label="Warnings">
				<div className="panel-head">
					<h2>Warnings</h2>
					<small>
						Shared by Developer and Business. One strip above the chat box at
						each level, with Request usage and Dismiss.
					</small>
				</div>
				<div className="form">
					<label className="field" htmlFor="warn-first">
						<span>First warning</span>
						<span className="money">
							<input
								id="warn-first"
								value={sharedForm.first}
								inputMode="numeric"
								aria-invalid={sharedCheck.errors.first ? true : undefined}
								onChange={(event) =>
									setSharedDraft({ ...sharedForm, first: event.target.value })
								}
							/>{" "}
							%
						</span>
						<span className="hint">
							{sharedCheck.errors.first ?? "Blank turns it off."}
						</span>
					</label>
					<label className="field" htmlFor="warn-second">
						<span>Second warning</span>
						<span className="money">
							<input
								id="warn-second"
								value={sharedForm.second}
								inputMode="numeric"
								aria-invalid={sharedCheck.errors.second ? true : undefined}
								onChange={(event) =>
									setSharedDraft({ ...sharedForm, second: event.target.value })
								}
							/>{" "}
							%
						</span>
						<span className="hint">
							{sharedCheck.errors.second ?? "Blank turns it off."}
						</span>
					</label>
					<label className="field" htmlFor="warn-limit">
						<span>At the limit</span>
						<span className="money">
							<input
								id="warn-limit"
								value="100"
								disabled
								aria-label="At-limit percent"
							/>{" "}
							%
						</span>
						<span className="hint">Always on.</span>
					</label>
				</div>
				<label className="field check" htmlFor="warn-request">
					<input
						id="warn-request"
						type="checkbox"
						checked={sharedForm.showRequestAction}
						onChange={(event) =>
							setSharedDraft({
								...sharedForm,
								showRequestAction: event.target.checked,
							})
						}
					/>
					<span>Show the Request usage button</span>
				</label>
				<p className="hint">
					Turn the button off if limits are managed outside HitchQuill. People
					then see the warnings but cannot ask from the app.
				</p>
				<div className="actions" style={{ justifyContent: "flex-start" }}>
					<button
						type="button"
						className="primary"
						disabled={busy || !sharedChanged || !sharedCheck.payload}
						onClick={saveShared}
					>
						Save warnings
					</button>
					<button
						type="button"
						disabled={busy || !sharedChanged}
						onClick={() => {
							setError("");
							setSharedDraft(undefined);
						}}
					>
						Revert
					</button>
				</div>
			</section>
		</>
	);
}

// ---- the approval queue ---------------------------------------------------

const when = (iso?: string) =>
	iso
		? new Date(iso).toLocaleDateString(undefined, {
				month: "short",
				day: "numeric",
			})
		: "";

/** Who decided and what they said, from the request's own history. */
function decision(request: BudgetBump, nameOf: (id: string) => string) {
	const last = [...(request.actions ?? [])]
		.reverse()
		.find(
			(action) => action.action !== "request" && action.action !== "comment",
		);
	if (!last) return null;
	const who =
		last.actorRole === "service"
			? "Approved automatically"
			: nameOf(last.actorId);
	const verb: Record<string, string> = {
		approve: last.actorRole === "service" ? "" : "approved",
		deny: "denied",
		cancel: "withdrawn",
		expire: "expired",
	};
	return {
		text: `${who}${verb[last.action] ? ` ${verb[last.action]}` : ""} · ${when(last.createdAt)}`,
		comment: last.comment && last.actorRole !== "service" ? last.comment : "",
	};
}

/** Sent after a request is decided, so the waiting count can refresh. */
export const WAITING_CHANGED = "hitchquill:budget-requests-changed";

export function BudgetQueue({ identity }: { identity: Identity }) {
	const [filter, setFilter] = useState<"pending" | "all">("pending");
	const queue = useLoad(
		() => api<{ requests: BudgetBump[] }>(`/v1/budget-bumps?status=${filter}`),
		[filter],
	);
	// Names are a convenience; without them the id is shown.
	const people = useLoad(
		() => api<{ users: UserRow[] }>(`/v1/admin/usage/users?${rangeQuery(90)}`),
		[],
	);
	const names = new Map(
		(people.data?.users ?? []).map((user) => [
			user.userId,
			user.name ?? user.userId,
		]),
	);
	const nameOf = (id: string) => names.get(id) ?? id;
	const [notes, setNotes] = useState<Record<string, string>>({});
	const [error, setError] = useState("");

	const act = async (request: BudgetBump, action: "approve" | "deny") => {
		setError("");
		try {
			await api(`/v1/budget-bumps/${request.id}/actions`, {
				method: "POST",
				csrf: identity.csrfToken,
				body: {
					action,
					expectedVersion: request.version,
					...(notes[request.id]?.trim()
						? { comment: notes[request.id]?.trim() }
						: {}),
				},
			});
		} catch (reason) {
			setError(
				reason instanceof Error && /version/.test(reason.message)
					? "This request changed. The queue has been refreshed."
					: reason instanceof Error
						? reason.message
						: String(reason),
			);
		}
		queue.reload();
		// The count on the Budgets tab follows.
		window.dispatchEvent(new Event(WAITING_CHANGED));
	};

	return (
		<>
			<Failure message={queue.error || error} />
			<section className="panel" aria-label="Budget requests">
				<div className="panel-head">
					<h2>
						{filter === "pending" ? "Waiting for a decision" : "All requests"}
					</h2>
					<small>
						{filter === "pending"
							? "Approve or deny against the version shown. You can't approve your own request."
							: "Waiting requests first, then the most recent 200."}
					</small>
				</div>
				<div className="edbar">
					<Segmented
						label="Which requests"
						value={filter}
						options={[
							{ id: "pending", label: "Waiting" },
							{ id: "all", label: "All" },
						]}
						onChange={setFilter}
					/>
				</div>
				{!queue.data ? (
					queue.error ? null : (
						<SkeletonRows label="Loading requests" />
					)
				) : queue.data.requests.length === 0 ? (
					<EmptyState title="No requests are waiting">
						Budget requests from people will show up here.
					</EmptyState>
				) : (
					queue.data.requests.map((request) => {
						const waiting =
							request.status === undefined || request.status === "pending";
						const context = request.context;
						const who = nameOf(request.requester_id);
						const outcome = waiting ? null : decision(request, nameOf);
						return (
							<div className="item" key={request.id}>
								<div>
									<strong>
										{context
											? `Raise limit to ${usd(context.newLimitMicros)} for ${who}`
											: request.scope_type === "user"
												? `+${usd(request.amount_micros)} for ${nameOf(request.scope_id)}`
												: `${usd(request.amount_micros)} for ${request.scope_type}/${request.scope_id}`}
										{request.edition ? (
											<span className="ed-tag">
												{EDITION_LABEL[request.edition as Edition] ??
													request.edition}
											</span>
										) : null}
										{waiting ? null : (
											<span className="ed-tag" data-status={request.status}>
												{request.status}
											</span>
										)}
									</strong>
									<p style={{ margin: 0 }}>
										{context
											? `+${usd(request.amount_micros)} on top of ${usd(context.limitMicros)}. `
											: ""}
										{request.reason}
									</p>
									<div className="ctx">
										{context ? (
											<>
												<span>
													Used{" "}
													<b>
														{usd(context.usedMicros)} of{" "}
														{usd(context.limitMicros)}
													</b>{" "}
													({context.usedPercent}%)
												</span>
												<span>
													Earlier this month{" "}
													<b>
														{context.earlierApprovedMicros.length
															? `${context.earlierApprovedMicros.map((amount) => `+${usd(amount)}`).join(", ")} approved`
															: "nothing"}
													</b>
												</span>
												<span>
													Lasts until <b>{when(context.resetsAt)}</b>
												</span>
											</>
										) : (
											<span>
												From {who}
												{request.edition
													? request.expires_at
														? ` · lasts until ${when(request.expires_at)}`
														: ""
													: ` · ${request.period_type}${
															request.expires_at
																? ` · expires ${new Date(request.expires_at).toLocaleString()}`
																: " · no expiry"
														}`}
											</span>
										)}
										{waiting ? (
											<span>
												stage {request.current_stage} of{" "}
												{request.required_stages}
											</span>
										) : (
											<span>{when(request.created_at)}</span>
										)}
									</div>
									{outcome ? (
										<div className="ctx">
											<span>{outcome.text}</span>
											{outcome.comment ? (
												<span>“{outcome.comment}”</span>
											) : null}
										</div>
									) : null}
								</div>
								{waiting ? (
									<div className="decide">
										<input
											value={notes[request.id] ?? ""}
											placeholder="Note to them (optional)"
											aria-label={`Note for ${who}`}
											maxLength={2000}
											onChange={(event) =>
												setNotes({ ...notes, [request.id]: event.target.value })
											}
										/>
										<div className="actions">
											<button
												type="button"
												className="primary"
												onClick={() => act(request, "approve")}
											>
												Approve
											</button>
											<button
												type="button"
												className="danger"
												onClick={() => act(request, "deny")}
											>
												Deny
											</button>
										</div>
									</div>
								) : null}
							</div>
						);
					})
				)}
			</section>
		</>
	);
}

// ---- one person's own limit -------------------------------------------------

/**
 * On a person's page: what their monthly limit is this month, whether it is
 * their own or their edition's, and a way to give them their own or put them
 * back on their edition's. Only the limit changes; the rest of their policy
 * (if an admin set one elsewhere) is kept.
 */
export function PersonLimitCard({
	userId,
	identity,
}: {
	userId: string;
	identity: Identity;
}) {
	const person = useLoad(
		() =>
			api<PersonLimit>(
				`/v1/admin/usage-limits/people/${encodeURIComponent(userId)}`,
			),
		[userId],
	);
	const [draft, setDraft] = useState<string | undefined>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [note, setNote] = useState("");

	if (!person.data)
		return (
			<>
				<Failure message={person.error} onRetry={person.reload} />
				{person.error ? null : <SkeletonRows label="Loading limit" />}
			</>
		);
	const info = person.data;
	const label = EDITION_LABEL[info.edition];
	const own = info.personalLimitMicros !== null;
	const text =
		draft ?? (own ? microsToDollars(info.personalLimitMicros ?? "") : "");
	const check = checkPersonLimit(text, info.autoApproveMaxLimitMicros);
	const changed =
		draft !== undefined &&
		(!own || dollarsToMicros(draft) !== info.personalLimitMicros);

	const save = async (limitMicros: string | null) => {
		setBusy(true);
		setError("");
		setNote("");
		try {
			await api(`/v1/admin/usage-limits/people/${encodeURIComponent(userId)}`, {
				method: "PUT",
				csrf: identity.csrfToken,
				body: { limitMicros, expectedVersion: info.version },
			});
			setDraft(undefined);
			setNote(
				limitMicros === null
					? `Back on the ${label} limit.`
					: "Their own limit is saved.",
			);
			person.reload();
		} catch (reason) {
			const message = reason instanceof Error ? reason.message : String(reason);
			if (/version conflict/.test(message)) {
				setDraft(undefined);
				setError(
					"Someone else changed this limit. It has been reloaded, so look it over and try again.",
				);
				person.reload();
			} else setError(message);
		} finally {
			setBusy(false);
		}
	};

	return (
		<section className="person-limit" aria-label="Monthly limit">
			<div className="person-limit-head">
				<h3>Monthly limit</h3>
				<span className="ed-tag" data-status={own ? "personal" : undefined}>
					{own ? "Their own" : `${label} limit`}
				</span>
			</div>
			<Failure message={error} />
			<p className="person-limit-now">
				<strong>{formatDollars(info.limitMicros)}</strong> this month · used{" "}
				{formatDollars(info.usedMicros)} ({info.usedPercent}%)
				{BigInt(info.approvedBumpMicros) > 0n
					? ` · includes ${formatDollars(info.approvedBumpMicros)} approved on request`
					: ""}
			</p>
			{info.limitsEnabled ? null : (
				<p className="hint" role="status">
					Limits are off for {label}, so this has no effect until they are
					turned back on.
				</p>
			)}
			<div className="person-limit-form">
				<label className="field" htmlFor={`person-limit-${userId}`}>
					<span>
						Their own starting limit, per month (the {label} limit is{" "}
						{formatDollars(info.editionStartingLimitMicros)})
					</span>
					<span className="money">
						$
						<input
							id={`person-limit-${userId}`}
							value={text}
							inputMode="decimal"
							placeholder={microsToDollars(info.editionStartingLimitMicros)}
							aria-invalid={
								draft !== undefined && check.error ? true : undefined
							}
							onChange={(event) => {
								setNote("");
								setDraft(event.target.value);
							}}
						/>
					</span>
					<span className="hint">
						{draft !== undefined && check.error
							? check.error
							: "Replaces the starting limit. Anything approved on request is added on top."}
					</span>
				</label>
				{draft !== undefined && !check.error
					? check.warnings.map((warning) => (
							<p className="hint" key={warning} role="status">
								{warning}
							</p>
						))
					: null}
				<div className="actions" style={{ justifyContent: "flex-start" }}>
					<button
						type="button"
						className="primary"
						disabled={busy || !changed || Boolean(check.error)}
						onClick={() => save(check.limitMicros ?? null)}
					>
						{own ? "Save their limit" : "Give them their own limit"}
					</button>
					{own ? (
						<button type="button" disabled={busy} onClick={() => save(null)}>
							Use the {label} limit
						</button>
					) : null}
					{draft !== undefined ? (
						<button
							type="button"
							disabled={busy}
							onClick={() => setDraft(undefined)}
						>
							Revert
						</button>
					) : null}
				</div>
			</div>
			{note ? (
				<p className="hint" role="status">
					{note}
				</p>
			) : null}
		</section>
	);
}

/** Everyone with a limit of their own, on the Budgets page, so none is forgotten. */
export function PeopleWithOwnLimit({ identity }: { identity: Identity }) {
	const list = useLoad(
		() => api<{ people: PersonLimitEntry[] }>("/v1/admin/usage-limits/people"),
		[],
	);
	const names = useLoad(
		() => api<{ users: UserRow[] }>(`/v1/admin/usage/users?${rangeQuery(90)}`),
		[],
	);
	const nameOf = new Map(
		(names.data?.users ?? []).map((user) => [
			user.userId,
			user.name ?? user.userId,
		]),
	);
	const [error, setError] = useState("");
	const clear = async (entry: PersonLimitEntry) => {
		setError("");
		try {
			await api(
				`/v1/admin/usage-limits/people/${encodeURIComponent(entry.userId)}`,
				{
					method: "PUT",
					csrf: identity.csrfToken,
					body: { limitMicros: null, expectedVersion: entry.version },
				},
			);
		} catch (reason) {
			setError(
				reason instanceof Error && /version conflict/.test(reason.message)
					? "That limit changed. The list has been refreshed."
					: reason instanceof Error
						? reason.message
						: String(reason),
			);
		}
		list.reload();
	};
	return (
		<>
			<Failure message={list.error || error} onRetry={list.reload} />
			<section className="panel" aria-label="People with their own limit">
				<div className="panel-head">
					<h2>People with their own limit</h2>
					<small>
						These follow their own limit, not their edition's. Open a person on
						the Users page to give someone one.
					</small>
				</div>
				{!list.data ? (
					list.error ? null : (
						<SkeletonRows label="Loading people" />
					)
				) : list.data.people.length === 0 ? (
					<p className="hint">
						Nobody has their own limit. Everyone follows their edition.
					</p>
				) : (
					list.data.people.map((entry) => (
						<div className="item" key={entry.userId}>
							<div>
								<strong title={entry.userId}>
									{nameOf.get(entry.userId) ?? entry.userId}
								</strong>
								<small>
									{formatDollars(entry.limitMicros)} a month · set{" "}
									{new Date(entry.updatedAt).toLocaleDateString()}
								</small>
							</div>
							<div className="actions">
								<button type="button" onClick={() => clear(entry)}>
									Use the edition limit
								</button>
							</div>
						</div>
					))
				)}
			</section>
		</>
	);
}
