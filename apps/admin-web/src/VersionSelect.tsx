import { useState } from "react";

export type ArtifactVersion = {
	version: number;
	live: boolean;
	sizeBytes: number;
	createdAt: string;
};

/**
 * An artifact's live version as a dropdown: it reads "v9" (or "v9 of 10"
 * when an older one is live) and choosing another version makes that one
 * live. The list loads when the pointer or focus first reaches it; until
 * then it offers the versions the item's numbers imply.
 */
export function VersionSelect({
	title,
	version,
	latestVersion,
	versions: given,
	onLoad,
	onSetLive,
}: {
	title: string;
	version: number;
	latestVersion?: number;
	/** Already loaded by the caller (the Gallery loads them when an item opens). */
	versions?: ArtifactVersion[] | null;
	onLoad?: () => Promise<ArtifactVersion[]>;
	onSetLive: (version: number) => Promise<void>;
}) {
	const [loaded, setLoaded] = useState<ArtifactVersion[] | undefined>();
	const [busy, setBusy] = useState(false);
	const list = given ?? loaded;
	const latest = Math.max(
		latestVersion ?? version,
		version,
		...(list ?? []).map((entry) => entry.version),
	);
	const live = list?.find((entry) => entry.live)?.version ?? version;
	const load = () => {
		if (given || loaded || !onLoad) return;
		setLoaded([]);
		void onLoad().then(
			(versions) => setLoaded(versions),
			() => setLoaded(undefined),
		);
	};
	const options =
		list && list.length > 0
			? list.map((entry) => ({
					version: entry.version,
					label: `v${entry.version} · ${new Date(entry.createdAt).toLocaleDateString()}`,
				}))
			: Array.from({ length: Math.min(latest, 10) }, (_, index) => ({
					version: latest - index,
					label: `v${latest - index}`,
				}));
	return (
		<label
			className="version-select"
			title="Choose which version the link shows"
		>
			<span className="sr-only">Live version of {title}</span>
			<select
				value={live}
				disabled={busy}
				onPointerEnter={load}
				onFocus={load}
				onChange={(event) => {
					const next = Number(event.target.value);
					if (!next || next === live) return;
					setBusy(true);
					void onSetLive(next)
						.then(() =>
							setLoaded((current) =>
								current?.map((entry) => ({
									...entry,
									live: entry.version === next,
								})),
							),
						)
						.finally(() => setBusy(false));
				}}
			>
				{options.map((option) => (
					<option key={option.version} value={option.version}>
						{option.label}
					</option>
				))}
			</select>
			{latest !== live ? <span className="version-of">of {latest}</span> : null}
		</label>
	);
}
