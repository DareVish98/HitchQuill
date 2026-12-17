import { useState } from "react";
import { SkeletonRows } from "../ui";
import { api, type Identity } from "./api";
import {
	addEntries,
	type CloudPolicyDoc,
	COMMON_COMMANDS,
	type CommandsMode,
	changeSummary,
	describeEffect,
	draftFromDoc,
	isDirty,
	LOG_RETENTION_CHOICES,
	MAX_COMMANDS,
	parseEntries,
	removeEntry,
	retentionLabel,
	savePayload,
	setLogRetention,
	setMode,
} from "./cloud-policy";
import { Failure, Segmented, useLoad } from "./shared";

const saveError = (reason: unknown) => {
	const message = reason instanceof Error ? reason.message : String(reason);
	return /version conflict/.test(message)
		? "Someone else changed this. It has been reloaded, so look it over and save again."
		: message;
};

const MODES: { id: CommandsMode; label: string; off?: boolean }[] = [
	{ id: "default", label: "Deployment's setting" },
	{ id: "allow", label: "Allow" },
	{ id: "deny", label: "Don't allow", off: true },
];

const LOG_CHOICES: { id: string; label: string; off?: boolean }[] =
	LOG_RETENTION_CHOICES.map((days) => ({
		id: String(days),
		label: days === 0 ? "Don't keep" : retentionLabel(days),
		...(days === 0 ? { off: true } : {}),
	}));

/** What cloud tasks may run, for everyone: whether commands run at all, and
 * which commands are available in the pods. Applies to the next task. */
export function CloudTasks({ identity }: { identity: Identity }) {
	const doc = useLoad(
		() => api<CloudPolicyDoc>("/v1/admin/remote-task-policy"),
		[],
	);
	const [draft, setDraft] = useState<ReturnType<typeof draftFromDoc>>();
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
						<SkeletonRows label="Loading cloud task settings" />
					</section>
				)}
			</>
		);

	const saved = doc.data;
	const current = draft ?? draftFromDoc(saved);
	const dirty = isDirty(current, saved);
	const changes = changeSummary(current, saved);
	const edit = (next: typeof current) => {
		setNote("");
		setError("");
		setDraft(next);
	};
	const add = (text: string) => {
		const { entries, invalid } = parseEntries(text);
		if (invalid.length) {
			setTypedError(
				`Not a command name: ${invalid.slice(0, 3).join(", ")}. Use letters, digits and . _ + @ - (up to 64).`,
			);
			if (entries.length === 0) return;
		} else setTypedError("");
		setTyped(invalid.join(" "));
		if (entries.length) edit(addEntries(current, entries));
	};
	const save = async () => {
		setBusy(true);
		setError("");
		setNote("");
		try {
			await api("/v1/admin/remote-task-policy", {
				method: "PUT",
				csrf: identity.csrfToken,
				body: savePayload(current, saved),
			});
			setDraft(undefined);
			setNote("Saved. It applies to the next cloud task people start.");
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
		<section className="panel" aria-label="Cloud tasks">
			<div className="panel-head">
				<h2>Cloud tasks</h2>
				<small>
					What tasks running in the cloud may do, for everyone. A change applies
					to the next task, not to ones already running.
				</small>
			</div>
			<Failure message={error} />
			{note ? (
				<p className="hint" role="status">
					{note}
				</p>
			) : null}
			{saved.remoteTasksEnabled ? null : (
				<p className="hint">
					Cloud tasks are not switched on for this deployment, so these settings
					have no effect yet.
				</p>
			)}

			<div className="switch-row">
				<div>
					<strong>Keeping task logs</strong>
					<p>
						How long a task's log is kept after it finishes: what its pod wrote
						(as kubectl logs shows) and what the agent did and its commands
						printed. It can be looked back at even once the machine is gone.
						Only the person who started the task can read it, and the agent in
						that person's chat.
					</p>
				</div>
				<Segmented
					label="Keeping task logs"
					value={String(current.logRetentionDays)}
					options={LOG_CHOICES}
					onChange={(next) => edit(setLogRetention(current, Number(next)))}
				/>
			</div>

			<div className="switch-row">
				<div>
					<strong>Commands in cloud tasks</strong>
					<p>
						Whether a task can run builds, tests and other commands as well as
						edit files. Overrides the deployment's own setting for every person.
					</p>
				</div>
				<Segmented
					label="Commands in cloud tasks"
					value={current.commands}
					options={MODES}
					onChange={(next) => edit(setMode(current, next))}
				/>
			</div>

			<h3 className="access-sub">Commands available in pods</h3>
			<p className="hint">
				Leave this empty for no list. With a list, tasks can run only these
				commands and anything else is refused, whatever you chose above.
			</p>
			<div className="access-add">
				<input
					value={typed}
					aria-label="Command names"
					aria-invalid={Boolean(typedError) || undefined}
					placeholder="git pnpm node make"
					onChange={(event) => {
						setTyped(event.target.value);
						setTypedError("");
					}}
					onKeyDown={(event) => {
						if (event.key === "Enter") {
							event.preventDefault();
							add(typed);
						}
					}}
				/>
				<button type="button" onClick={() => add(typed)}>
					Add
				</button>
				<button
					type="button"
					onClick={() => edit(addEntries(current, COMMON_COMMANDS))}
				>
					Add common tools
				</button>
			</div>
			<p className="hint">
				{typedError ||
					`Separate names with spaces or commas. ${current.programs.length} of ${MAX_COMMANDS} used.`}
			</p>
			{current.programs.length ? (
				<div className="chips">
					{current.programs.map((name) => (
						<span className="limit-chip" key={name}>
							{name}
							<button
								type="button"
								aria-label={`Remove ${name}`}
								onClick={() => edit(removeEntry(current, name))}
							>
								×
							</button>
						</span>
					))}
				</div>
			) : null}

			<div className="access-foot">
				<ul className="access-changes" aria-label="What this means">
					{describeEffect(current, saved).map((line) => (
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
							setTyped("");
							setTypedError("");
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
