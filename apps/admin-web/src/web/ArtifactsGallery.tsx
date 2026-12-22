import { useCallback, useEffect, useMemo, useState } from "react";
import { EmptyState, SkeletonRows } from "../ui";
import { Icon } from "./icons";
import { COLORS, Flat, Panel } from "./parts";

type Item = {
	id: string;
	url: string;
	title: string;
	description?: string;
	visibility: "private" | "org";
	version: number;
	owner: string;
	ownerId?: string;
	updatedAt: string;
	folder?: string;
};

type Version = {
	version: number;
	live: boolean;
	sizeBytes: number;
	createdAt: string;
};

/** "mine" is everything of yours, "public" is what anyone published, "none"
 * is yours with no folder; anything else is one of your folders. */
type Place = "mine" | "public" | "none" | `folder:${string}`;

const sizeLabel = (bytes: number) =>
	bytes >= 1_048_576
		? `${(bytes / 1_048_576).toFixed(1)} MB`
		: `${Math.max(1, Math.round(bytes / 1024))} KB`;

/** A steady number from an id, so an artifact keeps its cover and colour. */
function hash(id: string) {
	let value = 2166136261;
	for (const char of id)
		value = Math.imul(value ^ char.charCodeAt(0), 16777619);
	value = Math.imul(value ^ (value >>> 13), 0x5bd1e995);
	return (value ^ (value >>> 15)) >>> 0;
}

const BARS = [
	90, 170, 154, 317, 180, 40, 25, 145, 234, 175, 328, 263, 56, 38, 234, 370,
	308, 462, 220, 45, 28,
];

/** A drawn cover: bars, a page, a diagram or a stack, in the item's colour. */
export function Cover({ id }: { id: string }) {
	const seed = hash(id);
	const colour = COLORS[seed % COLORS.length];
	const kind = (seed >>> 8) % 4;
	return (
		<div className="wcover" style={{ "--c": colour } as React.CSSProperties}>
			<svg viewBox="0 0 200 120" fill="currentColor" aria-hidden="true">
				{kind === 0
					? BARS.map((bar, j) => (
							<rect
								// biome-ignore lint/suspicious/noArrayIndexKey: a fixed drawing
								key={j}
								x={12 + j * 9}
								y={94 - bar * 0.19}
								width="6"
								height={bar * 0.19}
								rx="1"
								opacity={0.4 + j * 0.03}
							/>
						))
					: null}
				{kind === 1 ? (
					<g transform="translate(59,10)">
						<rect
							x="15"
							width="80"
							height="92"
							rx="4"
							opacity=".32"
							transform="rotate(9 55 44)"
						/>
						<rect width="80" height="96" rx="4" />
						<path
							stroke="#151619"
							strokeWidth="4"
							d="M12 20h34M12 40h56M12 51h56M12 62h46M12 73h52"
						/>
					</g>
				) : null}
				{kind === 2 ? (
					<>
						<path
							stroke="currentColor"
							fill="none"
							strokeWidth="2"
							d="M30 60H64V26H165V60H30M64 60V94H165V60"
						/>
						{[
							[30, 60],
							[64, 26],
							[108, 60],
							[165, 26],
							[165, 94],
							[64, 94],
						].map(([x = 0, y = 0]) => (
							<rect
								key={`${x}-${y}`}
								x={x - 10}
								y={y - 10}
								width="20"
								height="20"
								rx="5"
							/>
						))}
					</>
				) : null}
				{kind === 3
					? Array.from({ length: 8 }, (_, j) => (
							<path
								// biome-ignore lint/suspicious/noArrayIndexKey: a fixed drawing
								key={j}
								opacity={1 - j * 0.09}
								d={`M100 ${5 + j * 9}l70 21-70 21-70-21Z`}
								stroke="#151518"
							/>
						))
					: null}
			</svg>
		</div>
	);
}

async function load<T>(path: string): Promise<T> {
	const response = await fetch(`/api${path}`, { credentials: "include" });
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	return (await response.json()) as T;
}

export function ArtifactsGallery({ csrfToken }: { csrfToken?: string }) {
	const [mine, setMine] = useState<Item[] | null>(null);
	const [shared, setShared] = useState<Item[]>([]);
	const [folders, setFolders] = useState<string[]>([]);
	const [place, setPlace] = useState<Place>("mine");
	const [chosen, setChosen] = useState<string | null>(null);
	const [versions, setVersions] = useState<Version[] | null>(null);
	const [query, setQuery] = useState("");
	const [creating, setCreating] = useState(false);
	const [draft, setDraft] = useState("");
	const [over, setOver] = useState<string | null>(null);
	const [error, setError] = useState("");

	const refresh = useCallback(async () => {
		try {
			const [own, everyone, tree] = await Promise.all([
				load<{ items: Item[] }>("/v1/artifacts?scope=mine&limit=100"),
				load<{ items: Item[] }>("/v1/artifacts?scope=public&limit=100"),
				load<{ folders: string[] }>("/v1/artifact-folders"),
			]);
			setMine(own.items);
			setShared(everyone.items);
			setFolders(tree.folders);
			setError("");
		} catch (reason) {
			setMine((current) => current ?? []);
			setError(reason instanceof Error ? reason.message : "Couldn't load");
		}
	}, []);
	useEffect(() => {
		void refresh();
	}, [refresh]);

	const send = async (path: string, method: string, body?: unknown) => {
		const response = await fetch(`/api${path}`, {
			method,
			credentials: "include",
			headers: {
				...(body === undefined ? {} : { "content-type": "application/json" }),
				"x-csrf-token": csrfToken ?? "",
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		if (!response.ok) {
			let message = `HTTP ${response.status}`;
			try {
				message =
					((await response.json()) as { error?: string }).error ?? message;
			} catch {
				// Keep the status.
			}
			throw new Error(message);
		}
	};
	const act = async (work: () => Promise<void>) => {
		try {
			await work();
			await refresh();
		} catch (reason) {
			setError(reason instanceof Error ? reason.message : "That didn't work");
		}
	};
	const move = (id: string, folder: string | null) =>
		act(() =>
			send(`/v1/artifacts/${encodeURIComponent(id)}/folder`, "PATCH", {
				folder,
			}),
		);

	const ownIds = useMemo(() => new Set((mine ?? []).map((i) => i.id)), [mine]);
	const all = useMemo(() => {
		const seen = new Map<string, Item>();
		// Your own copy last: only it carries the folder.
		for (const item of [...shared, ...(mine ?? [])]) seen.set(item.id, item);
		return seen;
	}, [mine, shared]);
	const item = chosen ? all.get(chosen) : undefined;
	const owned = item ? ownIds.has(item.id) : false;

	// Versions load when an item opens. A late answer for an item that is no
	// longer open is dropped.
	useEffect(() => {
		setVersions(null);
		if (!chosen || !owned) return;
		let live = true;
		load<{ versions: Version[] }>(
			`/v1/artifacts/${encodeURIComponent(chosen)}/versions`,
		)
			.then((body) => live && setVersions(body.versions))
			.catch(() => live && setVersions([]));
		return () => {
			live = false;
		};
	}, [chosen, owned]);

	const inPlace = (entry: Item) =>
		place === "public"
			? entry.visibility === "org"
			: place === "mine"
				? true
				: place === "none"
					? !entry.folder
					: entry.folder === place.slice(7) ||
						(entry.folder ?? "").startsWith(`${place.slice(7)}/`);
	const list = (place === "public" ? shared : (mine ?? [])).filter(
		(entry) =>
			inPlace(entry) &&
			(!query ||
				[entry.title, entry.description, entry.owner, entry.folder]
					.filter(Boolean)
					.join(" ")
					.toLowerCase()
					.includes(query.toLowerCase())),
	);

	const places: Array<[Place, string, "file" | "globe" | "folder", number]> = [
		["mine", "Your artifacts", "file", 0],
		["public", "Public artifacts", "globe", 0],
		["none", "No folder", "folder", 0],
		...folders
			.slice()
			.sort()
			.map(
				(path) =>
					[
						`folder:${path}` as Place,
						path.split("/").pop() ?? path,
						"folder" as const,
						path.split("/").length - 1,
					] as [Place, string, "folder", number],
			),
	];
	const placeName = places.find(([key]) => key === place)?.[1] ?? "";
	const dropFolder = (key: Place): string | null | undefined =>
		key === "none"
			? null
			: key.startsWith("folder:")
				? key.slice(7)
				: undefined;

	const createFolder = () =>
		act(async () => {
			const name = draft.trim();
			if (!name) return;
			const parent = place.startsWith("folder:") ? place.slice(7) : "";
			const path = parent ? `${parent}/${name}` : name;
			await send("/v1/artifact-folders", "POST", { path });
			setDraft("");
			setCreating(false);
			setPlace(`folder:${path}`);
		});

	const opened = (entry: Item) => {
		setChosen(entry.id);
		window.scrollTo(0, 0);
	};

	return (
		<>
			{error ? (
				<div className="notice" role="alert">
					<strong>Something went wrong</strong>
					<p>{error}</p>
				</div>
			) : null}
			{item ? null : (
				<button
					type="button"
					className="wprimary"
					onClick={() => setCreating(true)}
				>
					<Icon name="plus" />
					New folder
				</button>
			)}
			{creating && !item ? (
				<form
					className="wrow wpanel wnew-folder"
					onSubmit={(event) => {
						event.preventDefault();
						void createFolder();
					}}
				>
					<input
						// biome-ignore lint/a11y/noAutofocus: the form opens to take a name
						autoFocus
						required
						maxLength={60}
						placeholder={
							place.startsWith("folder:")
								? `Folder name (inside ${placeName})`
								: "Folder name"
						}
						value={draft}
						onChange={(event) => setDraft(event.target.value)}
					/>
					<button type="submit">Create</button>
					<button type="button" onClick={() => setCreating(false)}>
						Cancel
					</button>
				</form>
			) : null}
			<div className="wlayout">
				<aside aria-label="Folders">
					{places.map(([key, name, icon, depth]) => {
						const target = dropFolder(key);
						return (
							<button
								type="button"
								key={key}
								className={`${place === key ? "on" : ""}${over === key ? " over" : ""}`}
								style={depth ? { paddingLeft: 13 + depth * 14 } : undefined}
								onClick={() => {
									setPlace(key);
									setChosen(null);
								}}
								onDragOver={
									target === undefined
										? undefined
										: (event) => {
												event.preventDefault();
												setOver(key);
											}
								}
								onDragLeave={() =>
									setOver((current) => (current === key ? null : current))
								}
								onDrop={
									target === undefined
										? undefined
										: (event) => {
												event.preventDefault();
												setOver(null);
												const id = event.dataTransfer.getData("text/plain");
												if (id && ownIds.has(id)) void move(id, target);
											}
								}
							>
								<Icon name={icon} />
								{name}
							</button>
						);
					})}
				</aside>
				<label className="wcompact-nav">
					Browse
					<select
						value={place}
						onChange={(event) => {
							setPlace(event.target.value as Place);
							setChosen(null);
						}}
					>
						{places.map(([key, name, , depth]) => (
							<option key={key} value={key}>
								{"  ".repeat(depth)}
								{name}
							</option>
						))}
					</select>
				</label>
				<div className="wmin">
					{item ? (
						<Panel
							title={item.title}
							right={
								<Flat icon="undo" onClick={() => setChosen(null)}>
									Back
								</Flat>
							}
						>
							<a
								className="wcover-link"
								aria-label={`Open ${item.title}`}
								href={item.url}
								target="_blank"
								rel="noreferrer"
							>
								<Cover id={item.id} />
							</a>
							<p>
								v{item.version} ·{" "}
								{item.visibility === "org" ? "Public" : "Private"}
								{item.description ? ` · ${item.description}` : ""}
							</p>
							<div className="wrow wwrap">
								<a
									className="wbutton"
									href={item.url}
									target="_blank"
									rel="noreferrer"
								>
									<Icon name="external" />
									Open
								</a>
							</div>
							{owned ? (
								<>
									<details className="wdetails winner">
										<summary>Versions</summary>
										{versions === null ? (
											<SkeletonRows label="Loading versions" rows={2} />
										) : versions.length === 0 ? (
											<p>No earlier versions.</p>
										) : (
											versions.map((version) => (
												<div
													className="wline wrow between"
													key={version.version}
												>
													<span>
														v{version.version} · {sizeLabel(version.sizeBytes)}{" "}
														· {new Date(version.createdAt).toLocaleString()}
													</span>
													{version.live ? (
														<b className="wgreen">Live</b>
													) : (
														<button
															type="button"
															onClick={() =>
																void act(async () => {
																	await send(
																		`/v1/artifacts/${encodeURIComponent(item.id)}/live`,
																		"POST",
																		{ version: version.version },
																	);
																	setVersions(
																		(current) =>
																			current?.map((v) => ({
																				...v,
																				live: v.version === version.version,
																			})) ?? null,
																	);
																})
															}
														>
															Make live
														</button>
													)}
												</div>
											))
										)}
									</details>
									<div className="wrow between wwrap">
										<label className="wrow">
											Folder
											<select
												value={item.folder ?? ""}
												onChange={(event) =>
													void move(item.id, event.target.value || null)
												}
											>
												<option value="">No folder</option>
												{folders
													.slice()
													.sort()
													.map((path) => (
														<option key={path} value={path}>
															{path}
														</option>
													))}
											</select>
										</label>
										<button
											type="button"
											className="wbutton"
											onClick={() =>
												void act(() =>
													send(
														`/v1/artifacts/${encodeURIComponent(item.id)}/visibility`,
														"PATCH",
														{
															visibility:
																item.visibility === "org" ? "private" : "org",
														},
													),
												)
											}
										>
											<Icon name="globe" />
											{item.visibility === "org"
												? "Make private"
												: "Publish to everyone"}
										</button>
									</div>
								</>
							) : (
								<p>Shared by {item.owner}</p>
							)}
						</Panel>
					) : (
						<>
							<div className="wrow between wtitle">
								<h2>{placeName}</h2>
								<input
									type="search"
									aria-label="Search artifacts"
									placeholder="Search artifacts"
									value={query}
									onChange={(event) => setQuery(event.target.value)}
								/>
							</div>
							{mine === null ? (
								<section className="wpanel">
									<SkeletonRows label="Loading artifacts" />
								</section>
							) : list.length === 0 ? (
								<EmptyState
									title={query ? "Nothing matches" : "No artifacts here"}
								>
									{query
										? "Try other words."
										: place === "public"
											? "Nothing has been published to everyone yet."
											: place.startsWith("folder:") || place === "none"
												? "Drag an artifact onto a folder on the left to file it."
												: "Artifacts you publish from HitchQuill show up here."}
								</EmptyState>
							) : (
								<div className="wcards">
									{list.map((entry) => (
										<button
											type="button"
											className="wcard"
											key={entry.id}
											draggable={ownIds.has(entry.id)}
											onDragStart={(event) => {
												event.dataTransfer.setData("text/plain", entry.id);
												event.dataTransfer.effectAllowed = "move";
											}}
											onClick={() => opened(entry)}
										>
											<Cover id={entry.id} />
											<div>
												{entry.title}
												<small>
													v{entry.version} ·{" "}
													{entry.visibility === "org" ? "Public" : "Private"} ·{" "}
													{new Date(entry.updatedAt).toLocaleDateString()}
													{place === "public" && !ownIds.has(entry.id)
														? ` · ${entry.owner}`
														: ""}
												</small>
											</div>
										</button>
									))}
								</div>
							)}
						</>
					)}
				</div>
			</div>
		</>
	);
}
