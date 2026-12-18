import * as vscode from "vscode";
import type { DaemonClient } from "./rpc";

export const DEFAULT_ARTIFACT_SERVER_URL = "http://localhost:4310";

/** A server URL typed into the Library: https, or http on localhost for a
 * local server. Returns the normalised value, or what to fix. */
export function parseArtifactServerUrl(
	input: string,
): { ok: true; url: string } | { ok: false; error: string } {
	const text = input.trim();
	if (!text) return { ok: false, error: "Enter the server's address." };
	let url: URL;
	try {
		url = new URL(
			/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`,
		);
	} catch {
		return {
			ok: false,
			error: "That isn't a web address. Try https://hitchquill.example.com.",
		};
	}
	const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	if (url.protocol !== "https:" && !(local && url.protocol === "http:"))
		return {
			ok: false,
			error: local
				? "Use http or https."
				: "Use https. Plain http is only allowed for localhost.",
		};
	if (url.username || url.password)
		return {
			ok: false,
			error: "Leave the username and password out of the address.",
		};
	return { ok: true, url: url.toString().replace(/\/$/, "") };
}

/**
 * Whether this install has a HitchQuill server. With none (the setting left empty,
 * the default) HitchQuill runs on its own: chats, memory, skills, scheduled tasks
 * and usage stay on this computer, nothing asks the person to sign in, and
 * what only a server can do (publishing, cloud tasks, feedback, the team
 * dashboard) is hidden.
 */
export function serverConfigured(): boolean {
	return (
		vscode.workspace
			.getConfiguration("hitchquill.artifacts")
			.get<string>("serverUrl", "")
			.trim().length > 0
	);
}

/** The artifact server HitchQuill publishes to (`hitchquill.artifacts.serverUrl`). */
export function artifactServerUrl(): string {
	const configured = vscode.workspace
		.getConfiguration("hitchquill.artifacts")
		.get<string>("serverUrl", DEFAULT_ARTIFACT_SERVER_URL)
		.trim();
	try {
		const url = new URL(configured);
		if (url.protocol === "https:" || url.hostname === "localhost")
			return url.toString().replace(/\/$/, "");
	} catch {
		// Fall through to the default for an unparsable setting.
	}
	return DEFAULT_ARTIFACT_SERVER_URL;
}

export type ArtifactVisibility = "private" | "org";

export type PublishedArtifact = {
	id: string;
	url: string;
	title: string;
	version: number;
	/** Above `version` when the owner went back to an older one. */
	latestVersion?: number;
	visibility: ArtifactVisibility;
	updatedAt: string;
	path?: string;
	/** Size of the source file when it was published. */
	sourceSizeBytes?: number;
	sourceModifiedAt?: string;
	sourceSha256?: string;
	firstPublishedAt?: string;
	description?: string;
	owner?: string;
};

export type ArtifactPublishRequest = {
	path: string;
	/** The file `path` was generated from (an exported canvas). */
	sourcePath?: string;
	title?: string;
	visibility?: ArtifactVisibility;
	artifactId?: string;
};

export type ArtifactPublishOutcome = {
	action?: "published" | "updated";
	artifactId: string;
	url: string;
	version: number;
	visibility: ArtifactVisibility;
	title: string;
	path?: string;
	publishedAt?: string;
	/** Files the page names that were left out, each with the reason. */
	skipped?: string[];
};

export type ArtifactVersionList = {
	live: number;
	latest: number;
	versions: Array<{
		version: number;
		live: boolean;
		sizeBytes: number;
		fileCount: number;
		createdAt: string;
	}>;
};

type ArtifactMethods = {
	listArtifacts?: (params?: {
		cursor?: string;
		limit?: number;
	}) => Promise<{ items: PublishedArtifact[] } | PublishedArtifact[]>;
	publishArtifact?: (
		params: ArtifactPublishRequest,
	) => Promise<ArtifactPublishOutcome>;
	deleteArtifact?: (id: string) => Promise<unknown>;
	listArtifactVersions?: (id: string) => Promise<ArtifactVersionList>;
	setArtifactLiveVersion?: (id: string, version: number) => Promise<unknown>;
	setArtifactVisibility?: (
		id: string,
		visibility: ArtifactVisibility,
	) => Promise<unknown>;
};

/**
 * The daemon's artifact methods, when this build has them. They are being
 * added to the shared client alongside this UI, so every caller feature-checks
 * instead of assuming them; the DaemonClient wrapper is preferred and the raw
 * protocol client behind it is the fallback.
 */
function methods(daemon: DaemonClient, name: keyof ArtifactMethods) {
	const direct = daemon as unknown as ArtifactMethods;
	if (typeof direct[name] === "function") return direct;
	const inner = (daemon as unknown as { client?: ArtifactMethods }).client;
	if (inner && typeof inner[name] === "function") return inner;
	return undefined;
}

export function artifactsSupported(daemon: DaemonClient): boolean {
	return Boolean(methods(daemon, "listArtifacts"));
}

/** Whether Publish is offered: the daemon can publish and there is a server
 * to publish to. */
export function artifactPublishingSupported(daemon: DaemonClient): boolean {
	return Boolean(methods(daemon, "publishArtifact")) && serverConfigured();
}

const UNSUPPORTED =
	"This HitchQuill build can't publish artifacts yet. Update HitchQuill, then restart the agent daemon.";

export async function listArtifacts(
	daemon: DaemonClient,
): Promise<PublishedArtifact[]> {
	const target = methods(daemon, "listArtifacts");
	if (!target?.listArtifacts) throw new Error(UNSUPPORTED);
	const result = await target.listArtifacts.call(target, { limit: 100 });
	const items = Array.isArray(result) ? result : (result?.items ?? []);
	return items
		.filter((item) => isHttpsUrl(item.url))
		.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

const artifactsChanged = new vscode.EventEmitter<void>();
/** Fires after this window publishes, updates or deletes an artifact, so any
 * list of published artifacts can refresh itself instead of waiting for a click. */
export const onArtifactsChanged = artifactsChanged.event;

export async function publishArtifact(
	daemon: DaemonClient,
	request: ArtifactPublishRequest,
): Promise<ArtifactPublishOutcome> {
	const target = methods(daemon, "publishArtifact");
	if (!target?.publishArtifact) throw new Error(UNSUPPORTED);
	const result = await target.publishArtifact.call(target, request);
	if (!isHttpsUrl(result.url))
		throw new Error("The artifact server returned an invalid link.");
	artifactsChanged.fire();
	return result;
}

/** What identifies the published list's visible state; equal signatures mean
 * nothing the Canvases tab shows has changed. */
export function artifactsSignature(
	items: ReadonlyArray<{
		id?: string;
		url?: string;
		version?: number;
		updatedAt?: string;
		visibility?: string;
		title?: string;
	}>,
): string {
	return JSON.stringify(
		items.map((item) => [
			item.id,
			item.url,
			item.version,
			item.updatedAt,
			item.visibility,
			item.title,
		]),
	);
}

/** Makes a published artifact public to the organization, or private again. */
export async function setArtifactVisibility(
	daemon: DaemonClient,
	id: string,
	visibility: ArtifactVisibility,
): Promise<void> {
	const target = methods(daemon, "setArtifactVisibility");
	if (!target?.setArtifactVisibility) throw new Error(UNSUPPORTED);
	await target.setArtifactVisibility.call(target, id, visibility);
	artifactsChanged.fire();
}

/** The versions of one artifact the owner can still go back to, newest first. */
export async function listArtifactVersions(
	daemon: DaemonClient,
	id: string,
): Promise<ArtifactVersionList> {
	const target = methods(daemon, "listArtifactVersions");
	if (!target?.listArtifactVersions) throw new Error(UNSUPPORTED);
	return target.listArtifactVersions.call(target, id);
}

/** Makes a kept version the live one: what people open. Publishes nothing. */
export async function setArtifactLiveVersion(
	daemon: DaemonClient,
	id: string,
	version: number,
): Promise<void> {
	const target = methods(daemon, "setArtifactLiveVersion");
	if (!target?.setArtifactLiveVersion) throw new Error(UNSUPPORTED);
	await target.setArtifactLiveVersion.call(target, id, version);
	artifactsChanged.fire();
}

export async function deleteArtifact(
	daemon: DaemonClient,
	id: string,
): Promise<void> {
	const target = methods(daemon, "deleteArtifact");
	if (!target?.deleteArtifact) throw new Error(UNSUPPORTED);
	await target.deleteArtifact.call(target, id);
	artifactsChanged.fire();
}

export function isHttpsUrl(value: unknown): value is string {
	if (typeof value !== "string") return false;
	try {
		return new URL(value).protocol === "https:";
	} catch {
		return false;
	}
}

export type ArtifactAuth = {
	serverUrl: string;
	signedIn: boolean;
	expiresAt?: string;
};

/** Sign-in state for the artifact server, or undefined on an older daemon. */
export async function artifactAuth(
	daemon: DaemonClient,
): Promise<ArtifactAuth | undefined> {
	const target = daemon as unknown as {
		artifactAuthStatus?: () => Promise<ArtifactAuth>;
	};
	if (typeof target.artifactAuthStatus !== "function" || !daemon.running)
		return undefined;
	try {
		return await target.artifactAuthStatus();
	} catch {
		return undefined;
	}
}

export function visibilityLabel(visibility: ArtifactVisibility): string {
	return visibility === "org" ? "Organization" : "Private";
}
