import { useCallback, useEffect, useMemo, useState } from "react";
import { SkeletonRows } from "./ui";

type ArtifactItem = {
	id: string;
	url: string;
	title: string;
	description?: string;
	visibility: "private" | "org";
	version: number;
	/** The highest version number; the live one may be older. */
	latestVersion?: number;
	owner: string;
	updatedAt: string;
	/** Your own folder for it ("A/B"); only present on your own list. */
	folder?: string;
};

type VersionInfo = {
	version: number;
	live: boolean;
	sizeBytes: number;
	createdAt: string;
};

const sizeLabel = (bytes: number) =>
	bytes >= 1_048_576
		? `${(bytes / 1_048_576).toFixed(1)} MB`
		: `${Math.max(1, Math.round(bytes / 1024))} KB`;

type Listing = {
	items: ArtifactItem[];
	error?: string;
	loading: boolean;
};

async function load(path: string): Promise<unknown> {
	const response = await fetch(`/api${path}`, { credentials: "include" });
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	return response.json();
}

function usePublic(version: number): Listing {
	const [state, setState] = useState<Listing>({ items: [], loading: true });
	// biome-ignore lint/correctness/useExhaustiveDependencies: version only asks for a reload
	useEffect(() => {
		let cancelled = false;
		load("/v1/artifacts?scope=public&limit=100")
			.then((body) => {
				if (!cancelled)
					setState({
						items: (body as { items: ArtifactItem[] }).items,
						loading: false,
					});
			})
			.catch((reason) => {
				if (!cancelled)
					setState({
						items: [],
						loading: false,
						error: reason instanceof Error ? reason.message : "Couldn't load",
					});
			});
		return () => {
			cancelled = true;
		};
	}, [version]);
	return state;
}

const matches = (item: ArtifactItem, query: string) =>
	!query ||
	[item.title, item.description, item.owner, item.folder]
		.filter(Boolean)
		.join(" ")
		.toLowerCase()
		.includes(query);

const nameOf = (path: string) => path.split("/").pop() ?? path;
const parentOf = (path: string) => path.split("/").slice(0, -1).join("/");
const inside = (folder: string | undefined, path: string) =>
	folder !== undefined && (folder === path || folder.startsWith(`${path}/`));

function ArtifactRow({
	item,
	folders,
	onMove,
	onVisibility,
	onLoadVersions,
	onSetLive,
	showFolder,
}: {
	item: ArtifactItem;
	folders: string[];
	onMove: (id: string, folder: string | null) => void;
	onVisibility: (id: string, visibility: "private" | "org") => void;
	onLoadVersions: (id: string) => Promise<VersionInfo[]>;
	onSetLive: (id: string, version: number) => Promise<void>;
	showFolder: boolean;
}) {
	const isPublic = item.visibility === "org";
	const [versions, setVersions] = useState<VersionInfo[] | undefined>();
	const toggleVersions = async () => {
		if (versions) return setVersions(undefined);
		setVersions(await onLoadVersions(item.id));
	};
	return (
		// biome-ignore lint/a11y/useSemanticElements: a draggable row; the Move select is the keyboard route
		<div
			className="item artifact-row"
			role="group"
			aria-label={item.title}
			draggable
			onDragStart={(event) => {
				event.dataTransfer.setData("text/plain", item.id);
				event.dataTransfer.effectAllowed = "move";
			}}
		>
			<div>
				<a
					className="link"
					href={item.url}
					target="_blank"
					rel="noopener noreferrer"
				>
					{item.title}
				</a>
				<small>
					{item.visibility === "org" ? "Public" : "Private"} · v{item.version}
					{item.latestVersion && item.latestVersion !== item.version
						? ` (latest v${item.latestVersion})`
						: ""}{" "}
					· {new Date(item.updatedAt).toLocaleDateString()}
					{showFolder && item.folder ? ` · in ${item.folder}` : ""}
				</small>
			</div>
			<div className="artifact-actions">
				<button
					type="button"
					className="btn"
					title={
						isPublic
							? "Only you can open it again. Links others have stop working for them."
							: "Anyone at the company can find and open it. The content stays as published."
					}
					onClick={() => onVisibility(item.id, isPublic ? "private" : "org")}
				>
					{isPublic ? "Make private" : "Make public"}
				</button>
				<button
					type="button"
					className="btn"
					aria-expanded={versions !== undefined}
					title="Choose which version people see. Going back keeps the newer ones."
					onClick={() => void toggleVersions()}
				>
					Versions
				</button>
				<label className="field inline">
					<span className="sr-only">Move {item.title} to</span>
					<select
						value={item.folder ?? ""}
						onChange={(event) => onMove(item.id, event.target.value || null)}
					>
						<option value="">No folder</option>
						{folders.map((path) => (
							<option key={path} value={path}>
								{path}
							</option>
						))}
					</select>
				</label>
			</div>
			{versions ? (
				<ul
					className="artifact-versions"
					aria-label={`Versions of ${item.title}`}
				>
					{versions.map((entry) => (
						<li key={entry.version}>
							v{entry.version} · {sizeLabel(entry.sizeBytes)} ·{" "}
							{new Date(entry.createdAt).toLocaleString()}{" "}
							{entry.live ? (
								<strong>Live</strong>
							) : (
								<button
									type="button"
									className="btn"
									onClick={() =>
										void onSetLive(item.id, entry.version).then(() =>
											setVersions(undefined),
										)
									}
								>
									Make live
								</button>
							)}
						</li>
					))}
				</ul>
			) : null}
		</div>
	);
}

function YourArtifacts({
	csrfToken,
	query,
	onVisibilityChanged,
}: {
	csrfToken?: string;
	query: string;
	/** Called after something was made public or private, so the public list can follow. */
	onVisibilityChanged: () => void;
}) {
	const [items, setItems] = useState<ArtifactItem[]>([]);
	const [folders, setFolders] = useState<string[]>([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState("");
	const [open, setOpen] = useState<Set<string>>(new Set());
	const [selected, setSelected] = useState("");
	const [creating, setCreating] = useState(false);
	const [draft, setDraft] = useState("");
	const [over, setOver] = useState<string | null>(null);

	const refresh = useCallback(async () => {
		try {
			const [list, tree] = await Promise.all([
				load("/v1/artifacts?scope=mine&limit=100"),
				load("/v1/artifact-folders"),
			]);
			setItems((list as { items: ArtifactItem[] }).items);
			setFolders((tree as { folders: string[] }).folders);
			setError("");
		} catch (reason) {
			setError(reason instanceof Error ? reason.message : "Couldn't load");
		} finally {
			setLoading(false);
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
			const text = await response.text();
			let message = `HTTP ${response.status}`;
			try {
				message = (JSON.parse(text) as { error?: string }).error ?? message;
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
	const setVisibility = (id: string, visibility: "private" | "org") =>
		act(async () => {
			await send(
				`/v1/artifacts/${encodeURIComponent(id)}/visibility`,
				"PATCH",
				{
					visibility,
				},
			);
			onVisibilityChanged();
		});
	const loadVersions = async (id: string): Promise<VersionInfo[]> => {
		try {
			const response = await fetch(
				`/api/v1/artifacts/${encodeURIComponent(id)}/versions`,
				{ credentials: "include" },
			);
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			return ((await response.json()) as { versions: VersionInfo[] }).versions;
		} catch (reason) {
			setError(reason instanceof Error ? reason.message : "That didn't work");
			return [];
		}
	};
	const setLive = (id: string, version: number) =>
		act(async () => {
			await send(`/v1/artifacts/${encodeURIComponent(id)}/live`, "POST", {
				version,
			});
			onVisibilityChanged();
		});
	const createFolder = () =>
		act(async () => {
			const name = draft.trim();
			if (!name) return;
			const path = selected ? `${selected}/${name}` : name;
			await send("/v1/artifact-folders", "POST", { path });
			setOpen((current) => new Set(current).add(selected).add(path));
			setDraft("");
			setCreating(false);
		});
	const removeFolder = (path: string) =>
		act(async () => {
			await send(
				`/v1/artifact-folders?path=${encodeURIComponent(path)}`,
				"DELETE",
			);
			if (selected === path) setSelected("");
		});
	const dropOn = (folder: string | null) => (event: React.DragEvent) => {
		event.preventDefault();
		setOver(null);
		const id = event.dataTransfer.getData("text/plain");
		if (id) void move(id, folder);
	};
	const dropTarget = (key: string, folder: string | null) => ({
		onDragOver: (event: React.DragEvent) => {
			event.preventDefault();
			event.dataTransfer.dropEffect = "move";
			setOver(key);
		},
		onDragLeave: () => setOver((current) => (current === key ? null : current)),
		onDrop: dropOn(folder),
	});

	const searching = query.length > 0;
	const found = useMemo(
		() => items.filter((item) => matches(item, query)),
		[items, query],
	);
	const count = (path: string) =>
		items.filter((i) => inside(i.folder, path)).length;

	const renderFolder = (path: string, depth: number) => {
		const isOpen = open.has(path);
		const empty =
			count(path) === 0 && !folders.some((f) => f.startsWith(`${path}/`));
		return (
			<div key={path} className="folder">
				<div
					className={`folder-row${over === path ? " drop-over" : ""}${selected === path ? " selected" : ""}`}
					style={{ paddingLeft: depth * 18 }}
					{...dropTarget(path, path)}
				>
					<button
						type="button"
						className="link"
						aria-expanded={isOpen}
						onClick={() => {
							setSelected(path);
							setOpen((current) => {
								const next = new Set(current);
								if (next.has(path)) next.delete(path);
								else next.add(path);
								return next;
							});
						}}
					>
						{isOpen ? "▾" : "▸"} {nameOf(path)}
					</button>
					<small>{count(path)}</small>
					{empty ? (
						<button
							type="button"
							className="link"
							aria-label={`Delete folder ${path}`}
							onClick={() => void removeFolder(path)}
						>
							Delete
						</button>
					) : null}
				</div>
				{isOpen ? (
					<div>
						{folders
							.filter((candidate) => parentOf(candidate) === path)
							.map((child) => renderFolder(child, depth + 1))}
						{items
							.filter((item) => item.folder === path)
							.map((item) => (
								<div key={item.id} style={{ paddingLeft: (depth + 1) * 18 }}>
									<ArtifactRow
										item={item}
										folders={folders}
										onMove={move}
										onVisibility={setVisibility}
										onLoadVersions={loadVersions}
										onSetLive={setLive}
										showFolder={false}
									/>
								</div>
							))}
					</div>
				) : null}
			</div>
		);
	};

	return (
		<section className="panel" aria-label="Your artifacts">
			<div className="panel-head">
				<h2>Your artifacts</h2>
				<span className="actions">
					<button type="button" onClick={() => setCreating((value) => !value)}>
						New folder
					</button>
				</span>
			</div>
			{creating ? (
				<form
					className="folder-new"
					onSubmit={(event) => {
						event.preventDefault();
						void createFolder();
					}}
				>
					<label className="field inline">
						<span>
							{selected ? `New folder inside ${selected}` : "New folder"}
						</span>
						<input
							value={draft}
							onChange={(event) => setDraft(event.target.value)}
							maxLength={60}
							placeholder="Folder name"
						/>
					</label>
					<button
						type="submit"
						className="btn primary"
						disabled={!draft.trim()}
					>
						Create
					</button>
					<button type="button" onClick={() => setCreating(false)}>
						Cancel
					</button>
				</form>
			) : null}
			{error ? (
				<div className="notice" role="alert">
					<strong>Something went wrong</strong>
					<p>{error}</p>
				</div>
			) : null}
			{loading ? (
				<SkeletonRows label="Loading your artifacts" />
			) : items.length === 0 && folders.length === 0 ? (
				<p className="empty">
					You haven't published anything yet. Ask HitchQuill to publish a page
					or file, or use Publish in Made for you.
				</p>
			) : searching ? (
				found.length === 0 ? (
					<p className="empty">Nothing of yours matches “{query}”.</p>
				) : (
					found.map((item) => (
						<ArtifactRow
							key={item.id}
							item={item}
							folders={folders}
							onMove={move}
							onVisibility={setVisibility}
							onLoadVersions={loadVersions}
							onSetLive={setLive}
							showFolder
						/>
					))
				)
			) : (
				<div className="tree">
					<p className="empty">
						Drag an artifact onto a folder to file it, or onto “No folder” to
						take it out. Folders are only visible to you.
					</p>
					{folders
						.filter((path) => parentOf(path) === "")
						.map((path) => renderFolder(path, 0))}
					<div
						className={`folder-row${over === "" ? " drop-over" : ""}`}
						{...dropTarget("", null)}
					>
						<button
							type="button"
							className="link"
							onClick={() => setSelected("")}
							aria-pressed={selected === ""}
						>
							No folder
						</button>
						<small>{items.filter((item) => !item.folder).length}</small>
					</div>
					{items
						.filter((item) => !item.folder)
						.map((item) => (
							<ArtifactRow
								key={item.id}
								item={item}
								folders={folders}
								onMove={move}
								onVisibility={setVisibility}
								onLoadVersions={loadVersions}
								onSetLive={setLive}
								showFolder={false}
							/>
						))}
				</div>
			)}
		</section>
	);
}

/** The ids of what you published, to tell yours apart in the public list. */
function useMineIds(version: number): Set<string> {
	const [ids, setIds] = useState<Set<string>>(new Set());
	// biome-ignore lint/correctness/useExhaustiveDependencies: version only asks for a reload
	useEffect(() => {
		let cancelled = false;
		load("/v1/artifacts?scope=mine&limit=100")
			.then((body) => {
				if (!cancelled)
					setIds(
						new Set(
							(body as { items: ArtifactItem[] }).items.map((item) => item.id),
						),
					);
			})
			.catch(() => undefined);
		return () => {
			cancelled = true;
		};
	}, [version]);
	return ids;
}

function PublicArtifacts({
	query,
	version,
}: {
	query: string;
	version: number;
}) {
	const listing = usePublic(version);
	const mineIds = useMineIds(version);
	const rows = listing.items.filter((item) => matches(item, query));
	const yours = rows.filter((item) => mineIds.has(item.id));
	const others = rows.filter((item) => !mineIds.has(item.id));
	// Yours first under their own heading, then everyone else's. With none of
	// yours there is nothing to tell apart, so it stays one plain list.
	const groups: Array<{ label?: string; items: ArtifactItem[] }> =
		yours.length > 0
			? [
					{ label: "Yours", items: yours },
					...(others.length > 0
						? [{ label: "Everyone else", items: others }]
						: []),
				]
			: [{ items: others }];
	return (
		<section className="panel" aria-label="Public artifacts">
			<div className="panel-head">
				<h2>Public artifacts</h2>
				<small>Published by anyone for everyone at the company.</small>
			</div>
			{listing.error ? (
				<div className="notice" role="alert">
					<strong>Something went wrong</strong>
					<p>{listing.error}</p>
				</div>
			) : listing.loading ? (
				<SkeletonRows label="Loading public artifacts" />
			) : rows.length === 0 ? (
				<p className="empty">
					{query
						? `Nothing public matches “${query}”.`
						: "Nothing has been published for everyone yet."}
				</p>
			) : (
				<table className="grid">
					<thead>
						<tr>
							<th scope="col">Title</th>
							<th scope="col">Published by</th>
							<th scope="col" className="num">
								Version
							</th>
							<th scope="col">Updated</th>
						</tr>
					</thead>
					{groups.map((group) => (
						<tbody key={group.label ?? "all"}>
							{group.label ? (
								<tr className="group-row">
									<th scope="colgroup" colSpan={4}>
										{group.label}
									</th>
								</tr>
							) : null}
							{group.items.map((item) => (
								<tr key={item.id}>
									<th scope="row">
										<a
											className="link"
											href={item.url}
											target="_blank"
											rel="noopener noreferrer"
										>
											{item.title}
										</a>
										{item.description ? (
											<small>{item.description}</small>
										) : null}
									</th>
									<td>{item.owner}</td>
									<td className="num">{item.version}</td>
									<td>{new Date(item.updatedAt).toLocaleDateString()}</td>
								</tr>
							))}
						</tbody>
					))}
				</table>
			)}
		</section>
	);
}

/** What you published (with your own folders), and everything published for everyone. */
export function ArtifactsPage({ csrfToken }: { csrfToken?: string }) {
	const [search, setSearch] = useState("");
	// Bumped when something is made public or private, so the public list reloads.
	const [publicVersion, setPublicVersion] = useState(0);
	const query = search.trim().toLowerCase();
	return (
		<>
			<div className="page-head">
				<h1>Artifacts</h1>
				<p>
					Pages and documents published from HitchQuill. Yours are private until
					you choose to publish them for everyone.
				</p>
			</div>
			<label className="field">
				<span className="sr-only">Search artifacts</span>
				<input
					type="search"
					value={search}
					onChange={(event) => setSearch(event.target.value)}
					placeholder="Search your artifacts and the public directory"
				/>
			</label>
			<YourArtifacts
				csrfToken={csrfToken}
				query={query}
				onVisibilityChanged={() => setPublicVersion((value) => value + 1)}
			/>
			<PublicArtifacts query={query} version={publicVersion} />
		</>
	);
}
