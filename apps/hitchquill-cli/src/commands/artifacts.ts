import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import {
	basename,
	extname,
	isAbsolute,
	join,
	relative,
	resolve,
} from "node:path";
import { fileURLToPath } from "node:url";
import type { HitchQuillClient } from "@hitchquill/client";
import { flagText, table, type WorkHost } from "./host-work.js";

/**
 * `hqai artifacts` lists what a chat made for you (decks, documents,
 * canvases, pages) and what has been published, opens one, and publishes a page
 * to the HitchQuill server after you confirm. `hqai canvas run NAME` shows a
 * canvas in the browser, rendered in the same locked-down sandbox the app uses.
 */

export type ArtifactKind = "deck" | "doc" | "canvas" | "page";
const KINDS: ArtifactKind[] = ["deck", "doc", "canvas", "page"];

const BY_EXTENSION: Record<string, ArtifactKind> = {
	".pptx": "deck",
	".ppt": "deck",
	".key": "deck",
	".odp": "deck",
	".docx": "doc",
	".doc": "doc",
	".odt": "doc",
	".rtf": "doc",
	".md": "doc",
	".txt": "doc",
	".pdf": "doc",
	".xlsx": "doc",
	".xls": "doc",
	".csv": "doc",
	".html": "page",
	".htm": "page",
};

/** What kind of thing a file is, or nothing when it is code or data rather than something made for a person. */
export function kindOfFile(path: string): ArtifactKind | undefined {
	if (/\.canvas\.tsx?$/i.test(path)) return "canvas";
	return BY_EXTENSION[extname(path).toLowerCase()];
}

/** Folders that hold tools' own files or generated output, never things made for a person. */
const NOT_MADE = new Set([
	".hitchquill",
	".git",
	"node_modules",
	"dist",
	"build",
	".cache",
	"coverage",
]);

export function isMadeForPerson(path: string): boolean {
	const parts = path.replaceAll("\\", "/").split("/");
	const name = (parts.at(-1) ?? "").toLowerCase();
	return !(
		parts.slice(0, -1).some((part) => NOT_MADE.has(part)) ||
		["memory.md", "agents.md", "claude.md"].includes(name)
	);
}

function titleOf(path: string): string {
	const name = basename(path).replace(/\.canvas\.tsx?$/i, "");
	const stem = name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : name;
	const spaced = stem.replace(/[_-]+/g, " ").trim() || name;
	return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export type Item = {
	kind: ArtifactKind;
	title: string;
	path?: string;
	/** Where it is published, once it has been. */
	url?: string;
	artifactId?: string;
	visibility?: string;
	chat?: string;
	at?: string;
};

type Published = {
	id: string;
	url: string;
	title: string;
	visibility: string;
	updatedAt: string;
	path?: string;
};

/** A path from a run's artifact `uri` (a file link or a plain path). */
function pathOfUri(uri: string, workspace: string): string | undefined {
	let path = uri;
	if (/^file:/i.test(uri)) {
		try {
			path = fileURLToPath(uri);
		} catch {
			return undefined;
		}
	} else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(uri)) return undefined;
	return isAbsolute(path) ? path : resolve(workspace, path);
}

async function published(
	client: HitchQuillClient,
): Promise<Published[] | string> {
	try {
		const result = await client.listArtifacts({ limit: 100 });
		return result.items.map((item) => ({
			id: item.id,
			url: item.url,
			title: item.title,
			visibility: item.visibility,
			updatedAt: item.updatedAt,
			...(item.path ? { path: item.path } : {}),
		}));
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/** What one chat made, from the files its runs recorded, with published links added. */
export async function chatItems(
	client: HitchQuillClient,
	chat: string,
	workspace: string,
	links: Published[],
): Promise<Item[]> {
	const [runs, session] = await Promise.all([
		client.listRuns({ threadId: chat, limit: 200 }),
		client.getSession(chat),
	]);
	const savedRoot = session?.contextMetadata?.workspaceRoot;
	const root =
		session?.workLocation?.path ??
		(typeof savedRoot === "string" ? savedRoot : workspace);
	const byKey = new Map<string, Item>();
	for (const run of runs)
		for (const artifact of run.artifacts) {
			const path = pathOfUri(artifact.uri, root);
			const kind = path ? kindOfFile(path) : undefined;
			if (artifact.url && !path) {
				byKey.set(artifact.url, {
					kind: "page",
					title: artifact.label ?? artifact.url,
					url: artifact.url,
					chat,
					at: artifact.createdAt,
				});
				continue;
			}
			if (!path || !kind || !isMadeForPerson(relative(root, path))) continue;
			const match = links.find(
				(link) => link.path && resolve(workspace, link.path) === resolve(path),
			);
			const url = artifact.url ?? match?.url;
			byKey.set(path, {
				kind,
				title: artifact.label ?? titleOf(path),
				path,
				...(url ? { url } : {}),
				...(match
					? { artifactId: match.id, visibility: match.visibility }
					: {}),
				chat,
				at: artifact.createdAt,
			});
		}
	return [...byKey.values()].sort((a, b) =>
		(b.at ?? "").localeCompare(a.at ?? ""),
	);
}

function kindFilter(host: WorkHost): ArtifactKind | undefined {
	const kind = flagText(host.flags.kind);
	if (!kind) return undefined;
	if (!KINDS.includes(kind as ArtifactKind))
		throw host.usage(`--kind is one of: ${KINDS.join(", ")}.`);
	return kind as ArtifactKind;
}

export async function artifactsCommand(
	args: string[],
	host: WorkHost,
): Promise<number> {
	const action = args[0] ?? "list";
	const rest = args.slice(1);
	if (action === "list" || action === "ls") return listItems(host);
	if (action === "open") return openItem(rest, host);
	if (action === "publish") return publish(rest, host);
	throw host.usage(
		`unknown artifacts action: ${action}. Use list, open or publish.`,
	);
}

async function listItems(host: WorkHost): Promise<number> {
	const kind = kindFilter(host);
	const chat = flagText(host.flags.chat);
	const items = await host.withClient(async (client) => {
		const links = await published(client);
		const known = typeof links === "string" ? [] : links;
		let found: Item[];
		if (chat) found = await chatItems(client, chat, host.workspace, known);
		else
			found = known.map((link) => ({
				kind: link.path ? (kindOfFile(link.path) ?? "page") : "page",
				title: link.title,
				...(link.path ? { path: link.path } : {}),
				url: link.url,
				artifactId: link.id,
				visibility: link.visibility,
				at: link.updatedAt,
			}));
		return {
			found: kind ? found.filter((item) => item.kind === kind) : found,
			note:
				typeof links === "string"
					? `Published links are unavailable: ${links}`
					: undefined,
		};
	});
	host.out(
		{ items: items.found, ...(items.note ? { note: items.note } : {}) },
		items.found.length === 0
			? `${chat ? "That chat has made nothing yet." : "Nothing published yet."}${items.note ? `\n${items.note}` : ""}`
			: `${table(
					["KIND", "TITLE", "WHERE"],
					items.found.map((item) => [
						item.kind,
						item.title,
						item.url ?? (item.path ? relative(host.workspace, item.path) : "-"),
					]),
				)}${items.note ? `\n\n${items.note}` : ""}`,
	);
	return 0;
}

async function openItem(args: string[], host: WorkHost): Promise<number> {
	const target = args.join(" ").trim();
	if (!target)
		throw host.usage("Say what to open: a link, a file or an artifact id.");
	if (/^https:\/\//i.test(target)) {
		await host.openUrl(target);
		host.out({ opened: target }, `Opened ${target}`);
		return 0;
	}
	const file = resolve(host.workspace, target);
	if (
		await stat(file)
			.then((info) => info.isFile())
			.catch(() => false)
	) {
		if (kindOfFile(file) === "canvas")
			throw host.usage(
				`That is a canvas. Run it with: hqai canvas run ${basename(file).replace(/\.canvas\.tsx?$/i, "")}`,
			);
		await host.openUrl(file);
		host.out({ opened: file }, `Opened ${file}`);
		return 0;
	}
	const links = await host.withClient((client) => published(client));
	if (typeof links === "string") throw new Error(links);
	const match = links.find(
		(link) => link.id === target || link.id.startsWith(target),
	);
	if (!match) throw host.usage(`Nothing matches "${target}".`);
	await host.openUrl(match.url);
	host.out({ opened: match.url, id: match.id }, `Opened ${match.url}`);
	return 0;
}

async function publish(args: string[], host: WorkHost): Promise<number> {
	const target = args[0];
	if (!target) throw host.usage("Say which file to publish.");
	const file = resolve(host.workspace, target);
	const info = await stat(file).catch(() => undefined);
	if (!info?.isFile()) throw host.usage(`No file at ${file}.`);
	const kind = kindOfFile(file);
	if (kind === "canvas")
		throw host.usage(
			"A canvas is published from the HitchQuill app, which builds the page for it first. To share it from here, publish an HTML page.",
		);
	const visibility = flagText(host.flags.visibility) ?? "private";
	if (visibility !== "private" && visibility !== "org")
		throw host.usage("--visibility is private or org.");
	const title = flagText(host.flags.title);
	const id = flagText(host.flags.id);
	return host.withClient(async (client) => {
		const status = await client.artifactAuthStatus();
		const server = status.serverUrl;
		const who =
			visibility === "org"
				? "everyone in your organization"
				: "only you (private)";
		const question = `Publish ${relative(host.workspace, file) || basename(file)} to ${server}, visible to ${who}?`;
		if (!host.flags.yes && !(await host.confirm(question, false)))
			throw host.usage(
				"Publishing needs your confirmation. Run it in a terminal, or add --yes. Nothing was published.",
			);
		if (!status.signedIn) {
			const sign = await client.signInArtifacts();
			process.stderr.write(
				`Sign in to publish. If your browser does not open, go to:\n  ${sign.authorizeUrl}\n`,
			);
			await host.openUrl(sign.authorizeUrl);
			const until = Date.now() + 120_000;
			for (;;) {
				if (host.signal.aborted) throw new Error("interrupted");
				if ((await client.artifactAuthStatus()).signedIn) break;
				if (Date.now() > until)
					throw new Error("Sign-in did not finish. Nothing was published.");
				await new Promise((done) => setTimeout(done, 1500));
			}
		}
		const result = await client.publishArtifact({
			path: file,
			visibility,
			...(title ? { title } : {}),
			...(id ? { artifactId: id } : {}),
		});
		host.out(
			result,
			`${result.action === "updated" ? "Updated" : "Published"} "${result.title}" (version ${result.version}, ${result.visibility}):\n  ${result.url}`,
		);
		return 0;
	});
}

// ---- canvas -----------------------------------------------------------------

/** The page that runs a canvas: its source, the runtime and the worker, and a
 * policy that lets it do nothing but draw. It never gets the network. */
export function buildCanvasPage(input: {
	title: string;
	source: string;
	runtime: string;
	worker: string;
	css: string;
}): string {
	const data = (value: unknown) =>
		JSON.stringify(value)
			.replace(/</g, "\\u003c")
			.replaceAll("\u2028", "\\u2028")
			.replaceAll("\u2029", "\\u2029");
	const title = input.title
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
	const policy =
		"default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; worker-src blob:; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'";
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>${input.css}\nbody{margin:0}#root{padding:1rem;box-sizing:border-box}#status{padding:1rem;color:#b3261e}</style></head>
<body><div id="status" role="status" hidden></div><div id="root" aria-live="polite"></div>
<script>${input.runtime.replace(/<\/script/gi, "<\\/script")}</script>
<script>
(function () {
  var root = document.getElementById("root");
  var status = document.getElementById("status");
  root.addEventListener("hitchquill-canvas-error", function (event) {
    status.hidden = false;
    status.textContent = event instanceof CustomEvent ? String(event.detail) : "This canvas could not be shown.";
  });
  try {
    var workerSource = new TextDecoder().decode(Uint8Array.from(atob(${data(Buffer.from(input.worker, "utf8").toString("base64"))}), function (c) { return c.charCodeAt(0); }));
    globalThis.HitchQuillCanvasRuntime.mount(${data(input.source)}, root, {
      workerSource: workerSource,
      generation: 1,
      nonce: Math.random().toString(36).slice(2),
      timeoutMs: 5000
    });
  } catch (error) {
    status.hidden = false;
    status.textContent = error instanceof Error ? error.message : String(error);
  }
})();
</script></body></html>
`;
}

/** Where the canvas runtime files are: next to the built CLI, or in the repository while developing. */
export async function canvasMediaDir(
	env: NodeJS.ProcessEnv,
	here = fileURLToPath(new URL(".", import.meta.url)),
): Promise<string> {
	const candidates = [
		env.HITCHQUILL_CANVAS_MEDIA,
		join(here, "canvas"),
		resolve(here, "../../../hitchquill-code/extension/media"),
	].filter((entry): entry is string => Boolean(entry));
	for (const candidate of candidates) {
		const found = await stat(join(candidate, "runtime.js")).catch(
			() => undefined,
		);
		if (found) return candidate;
		const nested = await stat(join(candidate, "canvas", "runtime.js")).catch(
			() => undefined,
		);
		if (nested) return join(candidate, "canvas");
	}
	throw new Error(
		"The canvas runtime is missing from this install. Set HITCHQUILL_CANVAS_MEDIA to a folder holding runtime.js, worker.js and canvas.css.",
	);
}

/** The canvas file a name points to, looked for in the usual places. */
export async function findCanvas(
	workspace: string,
	name: string,
): Promise<string | undefined> {
	const bare = name.replace(/\.canvas\.tsx?$/i, "");
	const tries = [
		name,
		`${bare}.canvas.tsx`,
		join("canvases", `${bare}.canvas.tsx`),
		join("canvases", name),
	];
	for (const candidate of tries) {
		const path = resolve(workspace, candidate);
		if (
			/\.canvas\.tsx?$/i.test(path) &&
			(await stat(path)
				.then((info) => info.isFile())
				.catch(() => false))
		)
			return path;
	}
	return undefined;
}

export async function canvasCommand(
	args: string[],
	host: WorkHost,
): Promise<number> {
	const action = args[0] ?? "list";
	if (action === "list" || action === "ls") {
		const { readdir } = await import("node:fs/promises");
		const folder = join(host.workspace, "canvases");
		const names = (await readdir(folder).catch(() => [] as string[]))
			.filter((entry) => /\.canvas\.tsx?$/i.test(entry))
			.map((entry) => entry.replace(/\.canvas\.tsx?$/i, ""))
			.sort();
		host.out(
			{ canvases: names },
			names.length ? names.join("\n") : "No canvases in canvases/.",
		);
		return 0;
	}
	if (action !== "run")
		throw host.usage(`unknown canvas action: ${action}. Use run or list.`);
	const name = args[1];
	if (!name) throw host.usage("Name the canvas to run.");
	const path = await findCanvas(host.workspace, name);
	if (!path) throw host.usage(`No canvas named "${name}" in this project.`);
	// The daemon checks the file (inside the project, only imports React, within
	// its size limit) before it is run anywhere.
	const canvas = await host.withClient((client) =>
		client.getCanvas({ path: relative(host.workspace, path) }),
	);
	const media = await canvasMediaDir(host.env);
	const [runtime, worker, tokens, css] = await Promise.all([
		readFile(join(media, "runtime.js"), "utf8"),
		readFile(join(media, "worker.js"), "utf8"),
		readFile(join(media, "..", "tokens.css"), "utf8").catch(() =>
			readFile(join(media, "tokens.css"), "utf8").catch(() => ""),
		),
		readFile(join(media, "canvas.css"), "utf8"),
	]);
	const title = titleOf(path);
	const page = buildCanvasPage({
		title,
		source: canvas.source,
		runtime,
		worker,
		// The page may load nothing, fonts included: it uses the system's.
		css: `${tokens}\n${css}`.replace(/@font-face\s*\{[^}]*\}/g, ""),
	});
	const folder = join(
		host.env.HOME ?? homedir(),
		".hitchquill",
		"canvas-previews",
		createHash("sha1").update(path).digest("hex").slice(0, 12),
	);
	await mkdir(folder, { recursive: true });
	const out = join(
		folder,
		`${basename(path).replace(/\.canvas\.tsx?$/i, "")}.html`,
	);
	await writeFile(out, page);
	if (!host.flags["no-open"]) await host.openUrl(out);
	host.out(
		{
			canvas: relative(host.workspace, path),
			page: out,
			opened: !host.flags["no-open"],
		},
		`Canvas "${title}" is at ${out}${host.flags["no-open"] ? "" : " (opened in your browser)"}.`,
	);
	return 0;
}
