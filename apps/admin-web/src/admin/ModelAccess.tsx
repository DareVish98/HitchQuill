import { useState } from "react";
import { SkeletonRows } from "../ui";
import { api, type Identity } from "./api";
import {
	addEntry,
	type CatalogRow,
	changeSummary,
	checkEntry,
	customEntries,
	type Draft,
	describeWhy,
	draftFromDoc,
	familyState,
	isDirty,
	type ModelControlsDoc,
	offCount,
	removeEntry,
	savePayload,
	setGroupOff,
	setModelOff,
	turnsOffEverything,
	UMBRELLA,
	whyOff,
} from "./model-access";
import { Failure, Segmented, useLoad } from "./shared";

const saveError = (reason: unknown) => {
	const message = reason instanceof Error ? reason.message : String(reason);
	return /version conflict/.test(message)
		? "Someone else changed this list. It has been reloaded, so look it over and save again."
		: message;
};

export function ModelAccess({ identity }: { identity: Identity }) {
	const doc = useLoad(
		() => api<ModelControlsDoc>("/v1/admin/model-controls"),
		[],
	);
	const [draft, setDraft] = useState<Draft | undefined>();
	const [typed, setTyped] = useState("");
	const [typedError, setTypedError] = useState("");
	const [sure, setSure] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [note, setNote] = useState("");

	if (!doc.data)
		return (
			<>
				<Failure message={doc.error} onRetry={doc.reload} />
				{doc.error ? null : (
					<section className="panel">
						<SkeletonRows label="Loading model access" />
					</section>
				)}
			</>
		);

	const saved = doc.data;
	const current = draft ?? draftFromDoc(saved);
	const dirty = isDirty(current, saved);
	const everything = turnsOffEverything(current, saved);
	const changes = changeSummary(current, saved);
	const edit = (next: Draft) => {
		setNote("");
		setError("");
		setSure(false);
		setDraft(next);
	};
	const discard = () => {
		setDraft(undefined);
		setTyped("");
		setTypedError("");
		setError("");
		setSure(false);
	};
	const add = () => {
		const result = checkEntry(typed, current);
		if ("error" in result) return setTypedError(result.error);
		setTypedError("");
		setTyped("");
		edit(addEntry(current, result.entry));
	};
	const save = async () => {
		setBusy(true);
		setError("");
		setNote("");
		try {
			await api("/v1/admin/model-controls", {
				method: "PUT",
				csrf: identity.csrfToken,
				body: savePayload(current, saved),
			});
			setDraft(undefined);
			setSure(false);
			setNote("Saved. Apps pick the change up within a few minutes.");
			doc.reload();
		} catch (reason) {
			setError(saveError(reason));
			if (reason instanceof Error && /version conflict/.test(reason.message)) {
				setDraft(undefined);
				doc.reload();
			}
		} finally {
			setBusy(false);
		}
	};

	const families = saved.groups.filter((group) => !group.umbrella);
	const umbrella = saved.groups.find((group) => group.umbrella);
	const rows: CatalogRow[] = [...saved.catalog].sort(
		(a, b) => b.calls - a.calls,
	);
	const extra = customEntries(current, saved.catalog);
	const off = offCount(current, saved);

	return (
		<section className="panel" aria-label="Model access">
			<div className="panel-head">
				<h2>Model access</h2>
				<small>
					Choose which models people can use in HitchQuill, whatever Databricks
					offers.
				</small>
			</div>
			<Failure message={error} />
			{note ? (
				<p className="hint" role="status">
					{note}
				</p>
			) : null}
			<p className="hint">
				A model that is off disappears from the model picker and is refused if
				someone still asks for it, in the app and in cloud tasks. It stays
				available in your Databricks workspace. In the app this keeps honest
				people on the list; it is not a lock.
			</p>

			<div className="access-families">
				{families.map((group) => {
					const state = familyState(group, current);
					return (
						<div className="switch-row" key={group.key}>
							<div>
								<strong>{group.label}</strong>
								<p>
									{group.description}
									{state === "off-by-umbrella"
										? ". Off because all open-source is off."
										: ""}
								</p>
							</div>
							<Segmented
								label={`${group.label} models`}
								value={state === "on" ? "on" : "off"}
								options={[
									{ id: "on", label: "On" },
									{ id: "off", label: "Off", off: true },
								]}
								onChange={(next) =>
									edit(setGroupOff(current, group.key, next === "off"))
								}
							/>
						</div>
					);
				})}
				{umbrella ? (
					<div className="switch-row">
						<div>
							<strong>{umbrella.label}</strong>
							<p>{umbrella.description}</p>
						</div>
						<Segmented
							label="All open-source models"
							value={current.groups.includes(UMBRELLA) ? "off" : "on"}
							options={[
								{ id: "on", label: "On" },
								{ id: "off", label: "Off", off: true },
							]}
							onChange={(next) =>
								edit(setGroupOff(current, UMBRELLA, next === "off"))
							}
						/>
					</div>
				) : null}
			</div>

			<h3 className="access-sub">Models in use</h3>
			{rows.length === 0 ? (
				<p className="hint">
					No model calls in the last 90 days. Add a name below to turn one off
					before anyone uses it.
				</p>
			) : (
				<div className="table-scroll">
					<table className="grid">
						<thead>
							<tr>
								<th scope="col">Model</th>
								<th scope="col">Family</th>
								<th scope="col" className="num">
									Calls (90 days)
								</th>
								<th scope="col">Access</th>
							</tr>
						</thead>
						<tbody>
							{rows.map((row) => {
								const why = whyOff(row, current, saved.groups);
								const explicit = why?.kind === "model";
								const label =
									saved.groups.find((group) => group.key === row.group)
										?.label ?? row.group;
								return (
									<tr key={row.model} className={why ? "is-off" : undefined}>
										<td>{row.model}</td>
										<td>{label}</td>
										<td className="num">{row.calls.toLocaleString()}</td>
										<td>
											<Segmented
												label={`${row.model} access`}
												value={why ? "off" : "on"}
												options={[
													{ id: "on", label: "On" },
													{ id: "off", label: "Off", off: true },
												]}
												onChange={(next) =>
													edit(setModelOff(current, row.model, next === "off"))
												}
											/>
											{why && !explicit ? (
												<small className="access-why">{describeWhy(why)}</small>
											) : null}
										</td>
									</tr>
								);
							})}
						</tbody>
					</table>
				</div>
			)}

			<h3 className="access-sub">Turn off by name or pattern</h3>
			<div className="access-add">
				<input
					value={typed}
					aria-label="Model name or pattern"
					aria-invalid={Boolean(typedError) || undefined}
					placeholder="claude-opus-* or gpt-5.6-sol"
					onChange={(event) => {
						setTyped(event.target.value);
						setTypedError("");
					}}
					onKeyDown={(event) => {
						if (event.key === "Enter") {
							event.preventDefault();
							add();
						}
					}}
				/>
				<button type="button" onClick={add}>
					Turn off
				</button>
			</div>
			<p className="hint">
				{typedError ||
					"Spelling and the Databricks prefix do not matter. A * stands for any run of characters."}
			</p>
			{extra.length ? (
				<div className="chips">
					{extra.map((entry) => (
						<span className="limit-chip" key={entry}>
							{entry}
							<button
								type="button"
								aria-label={`Turn ${entry} back on`}
								onClick={() => edit(removeEntry(current, entry))}
							>
								×
							</button>
						</span>
					))}
				</div>
			) : null}

			<div className="access-foot">
				<p className="hint" role="status">
					{off === 0
						? "Every model in use is on."
						: `${off} of ${saved.catalog.length} models in use are off.`}
					{saved.version > 0 && saved.updatedBy
						? ` Last saved by ${saved.updatedBy}.`
						: ""}
				</p>
				{changes.length ? (
					<ul className="access-changes" aria-label="Unsaved changes">
						{changes.map((line) => (
							<li key={line}>{line}</li>
						))}
					</ul>
				) : null}
				{everything ? (
					<div className="limit-notice" role="alert">
						<strong>This turns off every model people have used.</strong> Nobody
						will be able to chat until you turn one back on.
						<label className="field check">
							<input
								type="checkbox"
								checked={sure}
								onChange={(event) => setSure(event.target.checked)}
							/>
							<span>I understand, save it anyway</span>
						</label>
					</div>
				) : null}
				<div className="actions">
					<button
						type="button"
						className="primary"
						disabled={!dirty || busy || (everything && !sure)}
						onClick={save}
					>
						{busy ? "Saving…" : "Save"}
					</button>
					<button type="button" disabled={!dirty || busy} onClick={discard}>
						Discard
					</button>
				</div>
			</div>
		</section>
	);
}
