import { useState } from "react";
import { SkeletonRows } from "../ui";
import {
	addEmails,
	readEmails,
	removeEmail,
	savePayload,
} from "./admin-emails";
import { api, type Identity } from "./api";
import {
	type DevelopersDoc,
	developerChanges,
	MAX_DEVELOPERS,
} from "./developer-emails";
import { Failure, useLoad } from "./shared";

const saveError = (reason: unknown) => {
	const message = reason instanceof Error ? reason.message : String(reason);
	return /version conflict/.test(message)
		? "Someone else changed this list. It has been reloaded, so look it over and save again."
		: message;
};

const same = (a: string[], b: string[]) =>
	a.length === b.length &&
	[...a].sort().join("\n") === [...b].sort().join("\n");

/** Business users are decided by sign-in groups; this is the manual way round. */
export function DeveloperList({ identity }: { identity: Identity }) {
	const doc = useLoad(() => api<DevelopersDoc>("/v1/admin/developers"), []);
	const [draft, setDraft] = useState<string[] | undefined>();
	const [typed, setTyped] = useState("");
	const [typedError, setTypedError] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [note, setNote] = useState("");

	if (!doc.data)
		return (
			<>
				<Failure message={doc.error} onRetry={doc.reload} />
				{doc.error ? null : (
					<section className="panel">
						<SkeletonRows label="Loading developers" />
					</section>
				)}
			</>
		);

	const saved = doc.data;
	const list = draft ?? saved.emails;
	const dirty = !same(list, saved.emails);
	const changes = developerChanges(list, saved);
	const add = () => {
		const { good, bad } = readEmails(typed);
		if (bad.length)
			return setTypedError(
				`Not an email address: ${bad.slice(0, 3).join(", ")}${bad.length > 3 ? "…" : ""}`,
			);
		if (!good.length) return setTypedError("Type an email address.");
		const result = addEmails(list, good);
		if (result.list.length > MAX_DEVELOPERS)
			return setTypedError(
				`At most ${MAX_DEVELOPERS} people can be added here.`,
			);
		setTypedError("");
		setTyped("");
		setNote("");
		setError("");
		setDraft(result.list);
		if (result.added === 0) setTypedError("Already on the list.");
	};
	const discard = () => {
		setDraft(undefined);
		setTyped("");
		setTypedError("");
		setError("");
	};
	const save = async () => {
		setBusy(true);
		setError("");
		setNote("");
		try {
			await api("/v1/admin/developers", {
				method: "PUT",
				csrf: identity.csrfToken,
				body: savePayload(list, { ...saved, configured: [] }),
			});
			setDraft(undefined);
			setNote(
				"Saved. They get the developer edition the next time they sign in or restart HitchQuill.",
			);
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
		<section className="panel" aria-label="Developers">
			<div className="panel-head">
				<h2>Developers</h2>
				<small>
					Make someone a developer by hand, whatever their sign-in groups say.
				</small>
			</div>
			<Failure message={error} />
			{note ? (
				<p className="hint" role="status">
					{note}
				</p>
			) : null}
			<p className="hint">
				Members of the developer group already get the developer edition.
				Everyone else is a business user, so add a work email here to switch one
				person. It changes what their window shows, not what the agent may do.
				Everything you change is recorded.
			</p>

			<div className="access-add">
				<input
					value={typed}
					inputMode="email"
					autoComplete="off"
					aria-label="Email addresses to make developers"
					aria-invalid={Boolean(typedError) || undefined}
					placeholder="name@company.com"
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
					Add developer
				</button>
			</div>
			<p className="hint">
				{typedError || "Paste several, separated by commas or spaces."}
			</p>

			{list.length ? (
				<ul className="chips" aria-label="Developers added here">
					{list.map((email) => (
						<li className="limit-chip" key={email}>
							{email}
							<button
								type="button"
								aria-label={`Remove ${email} as a developer`}
								onClick={() => {
									setNote("");
									setError("");
									setDraft(removeEmail(list, email));
								}}
							>
								×
							</button>
						</li>
					))}
				</ul>
			) : (
				<p className="hint">No one has been added here yet.</p>
			)}

			<div className="access-foot">
				{saved.version > 0 && saved.updatedBy ? (
					<p className="hint">Last saved by {saved.updatedBy}.</p>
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
					<button type="button" disabled={!dirty || busy} onClick={discard}>
						Discard
					</button>
				</div>
			</div>
		</section>
	);
}
