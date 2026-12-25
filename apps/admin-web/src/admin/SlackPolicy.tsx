import { useState } from "react";
import { SkeletonRows } from "../ui";
import { api, type Identity } from "./api";
import { Failure, Segmented, useLoad } from "./shared";
import {
	changeSummary,
	draftFromDoc,
	isConnected,
	isDefault,
	isDirty,
	LABELS,
	normaliseDoc,
	type SlackSwitches,
	savePayload,
	setSwitch,
} from "./slack-policy";

const CHOICES: { id: "on" | "off"; label: string; off?: boolean }[] = [
	{ id: "on", label: "Allow" },
	{ id: "off", label: "Don't allow", off: true },
];

type PartKey = Exclude<keyof SlackSwitches, "enabled">;

const PARTS: { key: PartKey; about: string }[] = [
	{ key: "asks", about: "Anyone tags @HQ to run a task on a merge request." },
	{
		key: "notifications",
		about: "DMs when a chat finishes, fails or needs someone.",
	},
	{ key: "approvals", about: "Approve and Deny buttons in those DMs." },
	{
		key: "remoteControl",
		about: "People see, stop and message their chats from Slack.",
	},
	{ key: "startChats", about: "Remote control may start new chats." },
];

const isConflict = (reason: unknown) =>
	reason instanceof Error && /version conflict/.test(reason.message);

const saveError = (reason: unknown) =>
	isConflict(reason)
		? "Someone else changed this. It has been reloaded, so look it over and save again."
		: reason instanceof Error
			? reason.message
			: String(reason);

const savedWhen = (at?: string) => {
	if (!at) return "";
	const date = new Date(at);
	return Number.isNaN(date.getTime()) ? "" : ` on ${date.toLocaleString()}`;
};

/** What HitchQuill may do in Slack, for the whole team. */
export function SlackPolicy({ identity }: { identity: Identity }) {
	const doc = useLoad(
		async () => normaliseDoc(await api<unknown>("/v1/admin/slack-policy")),
		[],
	);
	const [draft, setDraft] = useState<SlackSwitches>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [note, setNote] = useState("");

	if (!doc.data)
		return (
			<>
				<Failure message={doc.error} onRetry={doc.reload} />
				{doc.error ? null : (
					<section className="panel">
						<SkeletonRows label="Loading Slack settings" />
					</section>
				)}
			</>
		);

	const saved = doc.data;
	const current = draft ?? draftFromDoc(saved);
	const dirty = isDirty(current, saved);
	const changes = changeSummary(current, saved);
	const edit = (next: SlackSwitches) => {
		setNote("");
		setError("");
		setDraft(next);
	};
	const save = async () => {
		setBusy(true);
		setError("");
		setNote("");
		try {
			await api("/v1/admin/slack-policy", {
				method: "PUT",
				csrf: identity.csrfToken,
				body: savePayload(current, saved),
			});
			setDraft(undefined);
			setNote("Saved.");
			doc.reload();
		} catch (reason) {
			setError(saveError(reason));
			if (isConflict(reason)) {
				setDraft(undefined);
				doc.reload();
			}
		} finally {
			setBusy(false);
		}
	};

	return (
		<section className="panel" aria-label="Slack">
			<h2>Slack</h2>
			<p className="hint" role="status">
				{isConnected(saved)
					? "Connected to Slack"
					: "Not set up: the server has no Slack tokens yet"}
			</p>
			<Failure message={error} />
			{note ? (
				<p className="hint" role="status">
					{note}
				</p>
			) : null}

			<div className="switch-row">
				<div>
					<strong>{LABELS.enabled}</strong>
					<p>
						{current.enabled
							? "People can use the parts allowed below."
							: "Nothing reaches Slack, and Slack can't reach HitchQuill."}
					</p>
				</div>
				<Segmented
					label={LABELS.enabled}
					value={current.enabled ? "on" : "off"}
					options={CHOICES}
					onChange={(next) =>
						edit(setSwitch(current, "enabled", next === "on"))
					}
				/>
			</div>

			<fieldset
				className="field"
				disabled={!current.enabled}
				aria-label="Parts of Slack"
			>
				{PARTS.map(({ key, about }) => {
					const off =
						!current.enabled ||
						(key === "startChats" && !current.remoteControl);
					return (
						<div className="switch-row" key={key}>
							<div>
								<strong>{LABELS[key]}</strong>
								<p>
									{about}
									{key === "startChats" && !current.remoteControl
										? " Needs remote control."
										: ""}
								</p>
							</div>
							<fieldset className="field" disabled={off}>
								<Segmented
									label={LABELS[key]}
									value={current[key] ? "on" : "off"}
									options={CHOICES}
									onChange={(next) =>
										edit(setSwitch(current, key, next === "on"))
									}
								/>
							</fieldset>
						</div>
					);
				})}
			</fieldset>

			<div className="access-foot">
				{saved.version > 0 && saved.updatedBy ? (
					<p className="hint" role="status">
						Last saved by {saved.updatedBy}
						{savedWhen(saved.updatedAt)}.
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
					<button
						type="button"
						disabled={busy || isDefault(current, saved)}
						onClick={() => edit({ ...saved.defaults })}
					>
						Reset to defaults
					</button>
				</div>
			</div>
		</section>
	);
}
