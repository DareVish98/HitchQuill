import { useState } from "react";
import { SkeletonRows } from "../ui";
import { api, type Identity } from "./api";
import {
	changeSummary,
	describeEffect,
	draftFromDoc,
	isDirty,
	type MemoryDraft,
	type MemoryPolicyDoc,
	savePayload,
} from "./memory-policy";
import { Failure, Segmented, useLoad } from "./shared";

const CHOICES: { id: "on" | "off"; label: string; off?: boolean }[] = [
	{ id: "on", label: "Allow" },
	{ id: "off", label: "Don't allow", off: true },
];

const saveError = (reason: unknown) => {
	const message = reason instanceof Error ? reason.message : String(reason);
	return /version conflict/.test(message)
		? "Someone else changed this. It has been reloaded, so look it over and save again."
		: message;
};

/** Whether HitchQuill may suggest what to remember from how people use it, set
 * separately for developers and business users, like the budgets. */
export function MemoryPolicy({ identity }: { identity: Identity }) {
	const doc = useLoad(
		() => api<MemoryPolicyDoc>("/v1/admin/memory-policy"),
		[],
	);
	const [draft, setDraft] = useState<MemoryDraft>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [note, setNote] = useState("");

	if (!doc.data)
		return (
			<>
				<Failure message={doc.error} onRetry={doc.reload} />
				{doc.error ? null : (
					<section className="panel">
						<SkeletonRows label="Loading memory settings" />
					</section>
				)}
			</>
		);

	const saved = doc.data;
	const current = draft ?? draftFromDoc(saved);
	const dirty = isDirty(current, saved);
	const changes = changeSummary(current, saved);
	const edit = (next: MemoryDraft) => {
		setNote("");
		setError("");
		setDraft(next);
	};
	const save = async () => {
		setBusy(true);
		setError("");
		setNote("");
		try {
			await api("/v1/admin/memory-policy", {
				method: "PUT",
				csrf: identity.csrfToken,
				body: savePayload(current, saved),
			});
			setDraft(undefined);
			setNote("Saved. Apps pick it up when they next sign in or refresh.");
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

	return (
		<section className="panel" aria-label="Memory">
			<div className="panel-head">
				<h2>Memory</h2>
				<small>
					Whether HitchQuill may suggest what to remember from how people use
					it. Nothing is used in a chat until the person accepts it.
				</small>
			</div>
			<Failure message={error} />
			{note ? (
				<p className="hint" role="status">
					{note}
				</p>
			) : null}

			<div className="switch-row">
				<div>
					<strong>Developers</strong>
					<p>
						People using the developer view. Without a decision this is on
						{saved.defaults.developer
							? ""
							: " only where the deployment allows it"}
						.
					</p>
				</div>
				<Segmented
					label="Suggested memory for developers"
					value={current.developer ? "on" : "off"}
					options={CHOICES}
					onChange={(next) => edit({ ...current, developer: next === "on" })}
				/>
			</div>

			<div className="switch-row">
				<div>
					<strong>Business users</strong>
					<p>
						People using the business view. Without a decision this is{" "}
						{saved.defaults.business ? "on" : "off"}, because HitchQuill reads
						their own messages from idle chats.
					</p>
				</div>
				<Segmented
					label="Suggested memory for business users"
					value={current.business ? "on" : "off"}
					options={CHOICES}
					onChange={(next) => edit({ ...current, business: next === "on" })}
				/>
			</div>

			<div className="access-foot">
				<ul className="access-changes" aria-label="What this means">
					{describeEffect(current).map((line) => (
						<li key={line}>{line}</li>
					))}
				</ul>
				{saved.version > 0 && saved.updatedBy ? (
					<p className="hint" role="status">
						Last saved by {saved.updatedBy}.
					</p>
				) : null}
				{changes.length ? (
					<ul className="access-changes" aria-label="Unsaved changes">
						{changes.map((line) => (
							<li key={line}>{line}</li>
						))}
					</ul>
				) : null}
				<div className="actions">
					<button
						type="button"
						className="primary"
						disabled={!dirty || busy}
						onClick={save}
					>
						{busy ? "Saving…" : "Save"}
					</button>
					<button
						type="button"
						disabled={!dirty || busy}
						onClick={() => {
							setDraft(undefined);
							setError("");
						}}
					>
						Discard
					</button>
				</div>
			</div>
		</section>
	);
}
