import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdir, open, realpath, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import type {
	ClientDiagnostic,
	ClientRecentEdit,
	ContextAttachment,
	ContextKind,
	ContextResult,
	ImageAttachment,
	PromptParams,
} from "@hitchquill/protocol";
import * as vscode from "vscode";
import {
	type AttachmentLimits,
	type AttachmentView,
	attachmentView,
	binaryPathReason,
	DEFAULT_INLINE_TOKENS,
	DEFAULT_PAGE_LINES,
	decodeTextBytes,
	documentText,
	documentView,
	formatBytes,
	languageForPath,
	notebookToText,
	secretPathReason,
	sha256,
	type TextEncodingName,
} from "./attachmentContent";
import { showModalWarning } from "./dialogs";
import { documentKind, extractDocumentUnits } from "./documentText";
import type { DaemonClient } from "./rpc";

export type ContextEntryKind =
	| "file"
	| "folder"
	| "symbol"
	| "selection"
	| "terminal"
	| "codebase";

export interface PinnedContext {
	attachment: ContextAttachment;
	query: string;
	recentEdits: ClientRecentEdit[];
	resource?: {
		uri: vscode.Uri;
		displayPath: string;
		workspace: boolean;
	};
}

/** An attachment the user asked for that is not in the prompt, with why and
 * how to fix it. Shown as a chip; nothing is dropped without one. */
export interface AttachmentFailure {
	id: string;
	label: string;
	path: string;
	code:
		| "needs-consent"
		| "secret"
		| "binary"
		| "unreadable"
		| "missing"
		| "limit"
		| "unsupported"
		| "empty"
		| "image";
	reason: string;
	fix?: {
		action: "allow" | "retry" | "settings";
		label: string;
		setting?: string;
	};
	uris?: string[];
}

export interface ResolvedPromptContext extends ContextResult {
	items: ContextAttachment[];
	/** Attachments that could not be read at send time (now failure chips). */
	failed: AttachmentFailure[];
}

export interface AddResourcesResult {
	added: number;
	skipped: number;
	warnings: string[];
	failures: AttachmentFailure[];
	/** Dropped/picked images, for the caller to attach as images. */
	imageUris: vscode.Uri[];
}

/** One prompt context item for the daemon, carrying the read grant for an
 * attachment the agent may need to page through. */
export function promptContextItem(
	attachment: ContextAttachment,
): PromptParams["context"][number] {
	const grant = attachment.metadata.grantReadPath;
	return {
		id: attachment.id,
		path: attachment.provenance.path,
		content: attachment.content,
		reason: attachment.provenance.reason,
		source: attachment.provenance.source,
		freshness: attachment.provenance.freshness,
		contentHash: attachment.provenance.contentHash,
		...(typeof grant === "string" && grant ? { grantReadPath: grant } : {}),
	};
}

let sidecarRoot = join(homedir(), ".hitchquill", "attachments");
/** Where the readable full text of transformed attachments (documents,
 * notebooks, non-UTF-8 files, unsaved buffers, pasted text) is written so the
 * agent can page through it with read_file. */
export function setAttachmentSidecarRoot(path: string): void {
	sidecarRoot = path;
}

const IMAGE_EXTENSIONS = /\.(?:png|jpe?g|gif|webp)$/i;
/** Files above this are not loaded whole: the first page comes from a bounded
 * prefix and the line count / hash from a streaming pass. */
const WHOLE_READ_BYTES = 32_000_000;
const PREFIX_READ_BYTES = 4_000_000;

export class ContextCollector implements vscode.Disposable {
	private readonly pinned = new Map<string, PinnedContext>();
	private readonly persistent = new Set<string>();
	private readonly failed = new Map<string, AttachmentFailure>();
	private readonly recentEdits: ClientRecentEdit[] = [];
	private readonly subscriptions: vscode.Disposable[] = [];
	/** Consent prompts run one at a time: two quick drops used to raise two
	 * modals and the second answer could apply to the wrong batch. */
	private consentQueue: Promise<unknown> = Promise.resolve();

	constructor(initial: ContextAttachment[] = []) {
		for (const attachment of initial) {
			const resourceUri = attachment.metadata.resourceUri;
			let resource: PinnedContext["resource"];
			if (typeof resourceUri === "string") {
				try {
					const uri = vscode.Uri.parse(resourceUri, true);
					if (uri.scheme === "file") {
						resource = {
							uri,
							displayPath: attachment.provenance.path,
							workspace: attachment.metadata.resourceScope === "workspace",
						};
					}
				} catch {
					// Reported as a failure chip below.
				}
			}
			if (resourceUri && !resource) {
				this.addFailure({
					id: failureId(String(resourceUri)),
					label: attachment.label,
					path: attachment.provenance.path,
					code: "missing",
					reason:
						"Couldn't restore this attachment: its saved location is invalid",
				});
				continue;
			}
			const persistent =
				attachment.kind === "chat" || attachment.metadata.pinned === true;
			this.pinned.set(attachment.id, {
				attachment: persistent
					? {
							...attachment,
							metadata: { ...attachment.metadata, pinned: true },
						}
					: attachment,
				query: attachment.provenance.path,
				recentEdits: [],
				resource,
			});
			if (persistent) this.persistent.add(attachment.id);
		}
		this.subscriptions.push(
			vscode.workspace.onDidChangeTextDocument(
				({ document, contentChanges }) => {
					if (document.isUntitled || contentChanges.length === 0) return;
					const change = contentChanges.at(-1);
					this.rememberEdit({
						path: vscode.workspace.asRelativePath(document.uri),
						content: change?.text,
						range: change
							? {
									startLine: change.range.start.line + 1,
									startColumn: change.range.start.character,
									endLine: change.range.end.line + 1,
									endColumn: change.range.end.character,
								}
							: undefined,
						editedAt: new Date().toISOString(),
					});
				},
			),
		);
	}

	get count(): number {
		return this.pinned.size;
	}

	get attachments(): ContextAttachment[] {
		return [...this.pinned.values()].map(({ attachment }) => attachment);
	}

	get failures(): AttachmentFailure[] {
		return [...this.failed.values()];
	}

	failure(id: string): AttachmentFailure | undefined {
		return this.failed.get(id);
	}

	addFailure(failure: AttachmentFailure): void {
		this.failed.set(failure.id, failure);
	}

	dismissFailure(id: string): boolean {
		return this.failed.delete(id);
	}

	remove(id: string): boolean {
		this.persistent.delete(id);
		return this.pinned.delete(id);
	}

	setPersistent(id: string, value: boolean): boolean {
		const pinned = this.pinned.get(id);
		if (!pinned) return false;
		if (value) this.persistent.add(id);
		else this.persistent.delete(id);
		pinned.attachment = {
			...pinned.attachment,
			metadata: { ...pinned.attachment.metadata, pinned: value },
		};
		return true;
	}

	/** The full text behind a pasted-text chip, for "expand to edit". */
	async pastedText(id: string): Promise<string | undefined> {
		const pinned = this.pinned.get(id);
		if (!pinned || pinned.attachment.metadata.pastedText !== true)
			return undefined;
		const sidecar = pinned.attachment.metadata.sidecarPath;
		if (typeof sidecar === "string") {
			try {
				return await vscode.workspace.fs
					.readFile(vscode.Uri.file(sidecar))
					.then((bytes) => new TextDecoder().decode(bytes));
			} catch {
				// Fall back to what the chip holds.
			}
		}
		const full = pinned.attachment.metadata.fullText;
		return typeof full === "string" ? full : pinned.attachment.content;
	}

	/** Re-check restored file attachments (e.g. from a saved draft) so a file
	 * that moved or was deleted shows a failure chip right away instead of
	 * silently vanishing from the next prompt. */
	async revalidate(): Promise<boolean> {
		let changed = false;
		for (const [id, pinned] of [...this.pinned]) {
			if (!pinned.resource) continue;
			try {
				await stat(pinned.resource.uri.fsPath);
			} catch (error) {
				this.pinned.delete(id);
				this.persistent.delete(id);
				this.addFailure(
					readFailure(pinned.resource, pinned.attachment.label, error),
				);
				changed = true;
			}
		}
		return changed;
	}

	async refresh(id: string, daemon: DaemonClient): Promise<boolean> {
		const pinned = this.pinned.get(id);
		if (!pinned) return false;
		let attachment: ContextAttachment | undefined;
		if (pinned.resource) {
			const result = await resolveResourceAttachment(
				pinned.attachment,
				pinned.resource,
			);
			if (!result.ok) {
				this.pinned.delete(id);
				this.persistent.delete(id);
				this.addFailure(result.failure);
				return true;
			}
			attachment = result.attachment;
		} else {
			const result = await daemon.resolveContext({
				query: pinned.query || pinned.attachment.provenance.path,
				limit: 100,
				exclusions: [],
				includeGitState: pinned.attachment.kind === "git-state",
				diagnostics: this.diagnostics(),
				recentEdits: [...pinned.recentEdits, ...this.recentEdits],
				ids: [pinned.attachment.id],
				tokenBudget: vscode.workspace
					.getConfiguration("hitchquill.context")
					.get("tokenBudget", 16_000),
				perItemTokenBudget: inlineTokenLimit(),
			});
			attachment =
				result.items.find((item) => item.id === pinned.attachment.id) ??
				result.items[0];
		}
		if (!attachment) return false;
		pinned.attachment = {
			...attachment,
			metadata: {
				...attachment.metadata,
				pinned: this.persistent.has(id),
			},
		};
		return true;
	}

	async addResourceUris(
		rawUris: readonly string[],
		alreadyApproved = false,
	): Promise<AddResourcesResult> {
		const roots: Array<{
			uri: vscode.Uri;
			type: vscode.FileType;
			workspace: boolean;
			raw: string;
		}> = [];
		const warnings: string[] = [];
		const failures: AttachmentFailure[] = [];
		const imageUris: vscode.Uri[] = [];
		const fail = (failure: AttachmentFailure) => {
			failures.push(failure);
			this.addFailure(failure);
			warnings.push(`${failure.path}: ${failure.reason}`);
		};
		let added = 0;
		const seenRoots = new Set<string>();
		for (const raw of [...new Set(rawUris)]) {
			let parsed: vscode.Uri;
			try {
				parsed =
					raw.startsWith("/") || /^[A-Za-z]:[\\/]/.test(raw)
						? vscode.Uri.file(raw)
						: vscode.Uri.parse(raw, true);
			} catch {
				fail({
					id: failureId(raw),
					label: raw,
					path: raw,
					code: "unsupported",
					reason: "Not a file path or URI, not attached",
				});
				continue;
			}
			if (parsed.scheme !== "file") {
				// Untitled or other in-memory editors (e.g. dragged from an
				// editor tab): attach the buffer itself.
				const document = vscode.workspace.textDocuments?.find(
					(candidate) => candidate.uri.toString() === parsed.toString(),
				);
				if (document) {
					const result = this.attachEditorBuffer(document);
					if (result.added) added++;
					else if (result.failure) fail(result.failure);
					continue;
				}
				fail({
					id: failureId(raw),
					label: basename(parsed.path) || raw,
					path: raw,
					code: "unsupported",
					reason: `Only local files can be attached (${parsed.scheme}: is not a file)`,
				});
				continue;
			}
			try {
				const uri = vscode.Uri.file(await realpath(parsed.fsPath));
				if (seenRoots.has(uri.fsPath)) continue;
				const stat = await vscode.workspace.fs.stat(uri);
				seenRoots.add(uri.fsPath);
				if (
					(stat.type & vscode.FileType.Directory) === 0 &&
					IMAGE_EXTENSIONS.test(uri.fsPath)
				) {
					imageUris.push(uri);
					continue;
				}
				roots.push({
					uri,
					type: stat.type,
					workspace: Boolean(vscode.workspace.getWorkspaceFolder(uri)),
					raw,
				});
			} catch (error) {
				fail(
					readFailure(
						{
							uri: parsed,
							displayPath: parsed.fsPath,
							workspace: false,
						},
						basename(parsed.fsPath) || raw,
						error,
					),
				);
			}
		}
		if (roots.length === 0)
			return {
				added,
				skipped: rawUris.length - added - imageUris.length,
				warnings,
				failures,
				imageUris,
			};
		const limits = resourceLimits();
		// Workspace files are already readable by the agent; only resources
		// outside the workspace, or folders to enumerate, ask first.
		const gated = roots.filter(
			(root) =>
				!root.workspace || (root.type & vscode.FileType.Directory) !== 0,
		);
		let approved = alreadyApproved || gated.length === 0;
		if (!approved) {
			const external = gated.filter((root) => !root.workspace).length;
			const folders = gated.filter(
				(root) => (root.type & vscode.FileType.Directory) !== 0,
			).length;
			const ask = () =>
				showModalWarning(
					[
						`Attach ${gated.length} dropped resource${gated.length === 1 ? "" : "s"} to this HitchQuill chat?`,
						external
							? `${external} external resource${external === 1 ? " is" : "s are"} outside the workspace and may be sent to the configured model provider. The agent may read ${external === 1 ? "it" : "them"} for this chat.`
							: undefined,
						folders
							? `Folders are enumerated only after approval, up to ${limits.maxFiles} text files.`
							: undefined,
					]
						.filter(Boolean)
						.join(" "),
					{ modal: true },
					"Attach Resources",
				);
			const answer = this.consentQueue.then(ask, ask);
			this.consentQueue = answer.catch(() => undefined);
			approved = (await answer) === "Attach Resources";
		}
		const accepted = approved
			? roots
			: roots.filter((root) => !gated.includes(root));
		if (!approved)
			for (const root of gated)
				fail({
					id: failureId(root.uri.toString()),
					label: basename(root.uri.fsPath),
					path: root.workspace
						? vscode.workspace.asRelativePath(root.uri, false)
						: root.uri.fsPath,
					code: "needs-consent",
					reason: root.workspace
						? "Folder not attached: you didn't approve it"
						: "Outside this workspace",
					fix: { action: "allow", label: "Allow" },
					uris: [root.uri.toString()],
				});
		const candidates: Array<{
			uri: vscode.Uri;
			displayPath: string;
			workspace: boolean;
			explicit: boolean;
		}> = [];
		for (const root of accepted) {
			if ((root.type & vscode.FileType.SymbolicLink) !== 0) {
				warnings.push(`${root.uri.fsPath}: symbolic links are not followed`);
				continue;
			}
			if ((root.type & vscode.FileType.Directory) !== 0) {
				try {
					await this.enumerateFolder(
						root.uri,
						root.uri,
						root.workspace,
						candidates,
						warnings,
					);
				} catch (error) {
					fail(
						readFailure(
							{
								uri: root.uri,
								displayPath: root.uri.fsPath,
								workspace: root.workspace,
							},
							basename(root.uri.fsPath),
							error,
						),
					);
				}
			} else {
				candidates.push({
					uri: root.uri,
					displayPath: resourceDisplayPath(root.uri, root.uri, root.workspace),
					workspace: root.workspace,
					explicit: true,
				});
			}
		}
		let totalBytes = 0;
		let fileCount = 0;
		for (const [index, candidate] of candidates.entries()) {
			const label = basename(candidate.uri.fsPath);
			const base = {
				id: failureId(candidate.uri.toString()),
				label,
				path: candidate.displayPath,
				uris: [candidate.uri.toString()],
			};
			if (fileCount >= limits.maxFiles) {
				const rest = candidates.length - index;
				fail({
					...base,
					id: failureId(`limit:${candidate.uri.toString()}`),
					label: `${rest} more file${rest === 1 ? "" : "s"}`,
					code: "limit",
					reason: `Not attached: stopped at the ${limits.maxFiles}-file limit`,
					fix: {
						action: "settings",
						label: "Change limit",
						setting: "hitchquill.context.drop.maxFiles",
					},
					uris: candidates.slice(index).map((item) => item.uri.toString()),
				});
				break;
			}
			const secret = secretPathReason(candidate.uri.fsPath);
			if (secret) {
				fail({ ...base, code: "secret", reason: secret, uris: undefined });
				continue;
			}
			if (binaryPathReason(candidate.uri.fsPath)) {
				fail({
					...base,
					code: "binary",
					reason: "Binary file, not attached",
					uris: undefined,
				});
				continue;
			}
			if (configuredExclusion(candidate.uri)) {
				fail({
					...base,
					code: "limit",
					reason: "Excluded by your attachment exclude patterns",
					fix: {
						action: "settings",
						label: "Edit exclusions",
						setting: "hitchquill.context.drop.exclude",
					},
				});
				continue;
			}
			let size = 0;
			try {
				size = (await vscode.workspace.fs.stat(candidate.uri)).size;
			} catch (error) {
				fail(readFailure(candidate, label, error));
				continue;
			}
			if (limits.maxFileBytes > 0 && size > limits.maxFileBytes) {
				fail({
					...base,
					code: "limit",
					reason: `Larger than your ${formatBytes(limits.maxFileBytes)} per-file limit`,
					fix: {
						action: "settings",
						label: "Change limit",
						setting: "hitchquill.context.drop.maxFileBytes",
					},
				});
				continue;
			}
			if (
				limits.maxTotalBytes > 0 &&
				totalBytes + size > limits.maxTotalBytes
			) {
				fail({
					...base,
					code: "limit",
					reason: `Over your ${formatBytes(limits.maxTotalBytes)} total attachment limit`,
					fix: {
						action: "settings",
						label: "Change limit",
						setting: "hitchquill.context.drop.maxTotalBytes",
					},
				});
				continue;
			}
			const id = `resource:${createHash("sha256").update(candidate.uri.toString()).digest("hex")}`;
			const draft: ContextAttachment = {
				id,
				kind: "file",
				label,
				content:
					"Content is loaded from this approved URI only when the prompt is sent.",
				provenance: {
					path: candidate.displayPath,
					source: candidate.workspace
						? "hitchquill-drop-workspace"
						: "hitchquill-drop-external",
					reason: "user-dropped-resource",
					freshness: new Date().toISOString(),
					contentHash: "",
				},
				sensitivity: "normal",
				estimatedTokens: Math.ceil(size / 4),
				score: 1,
				truncated: false,
				metadata: {
					resourceUri: candidate.uri.toString(),
					resourceScope: candidate.workspace ? "workspace" : "external",
					persistedContent: false,
				},
			};
			const resource = {
				uri: candidate.uri,
				displayPath: candidate.displayPath,
				workspace: candidate.workspace,
			};
			// Read now so the chip shows the real state (whole, first page, or
			// why it failed) before the prompt is sent.
			const result = await resolveResourceAttachment(draft, resource);
			if (!result.ok) {
				fail(result.failure);
				continue;
			}
			totalBytes += size;
			fileCount++;
			this.failed.delete(base.id);
			this.pinned.set(id, {
				attachment: {
					...draft,
					provenance: result.attachment.provenance,
					estimatedTokens: result.attachment.estimatedTokens,
					originalEstimatedTokens: result.attachment.originalEstimatedTokens,
					truncated: result.attachment.truncated,
					metadata: {
						...result.attachment.metadata,
						persistedContent: false,
					},
				},
				query: candidate.displayPath,
				recentEdits: [],
				resource,
			});
			added++;
		}
		return {
			added,
			skipped: Math.max(0, rawUris.length - added - imageUris.length),
			warnings,
			failures,
			imageUris,
		};
	}

	pin(
		attachment: ContextAttachment,
		query: string,
		recentEdits: ClientRecentEdit[] = [],
	): void {
		const persistent =
			attachment.kind === "chat" || attachment.metadata.pinned === true;
		this.pinned.set(attachment.id, {
			attachment: persistent
				? {
						...attachment,
						metadata: { ...attachment.metadata, pinned: true },
					}
				: attachment,
			query,
			recentEdits,
		});
		if (persistent) this.persistent.add(attachment.id);
		else this.persistent.delete(attachment.id);
	}

	/** Text with no file behind it: a pasted file, a big paste from the
	 * composer, or a browser drop. The whole text is kept; if it is too big
	 * to inline, the first page goes in the prompt and the full text is
	 * written to a readable sidecar the agent pages through. */
	attachPastedText(
		name: string,
		text: string,
		originalBytes?: number,
		options: { pastedText?: boolean; encoding?: TextEncodingName } = {},
	): {
		added: boolean;
		truncated?: boolean;
		reason?: string;
		id?: string;
		failure?: AttachmentFailure;
	} {
		const limits = resourceLimits();
		const bytes = Buffer.byteLength(text, "utf8");
		const label = options.pastedText
			? `Pasted text · +${countLines(text).toLocaleString("en-US")} lines`
			: name || "Pasted file";
		if (limits.maxFileBytes > 0 && bytes > limits.maxFileBytes) {
			const failure: AttachmentFailure = {
				id: failureId(`pasted:${name}:${bytes}`),
				label,
				path: name || "pasted-file",
				code: "limit",
				reason: `Larger than your ${formatBytes(limits.maxFileBytes)} per-file limit`,
				fix: {
					action: "settings",
					label: "Change limit",
					setting: "hitchquill.context.drop.maxFileBytes",
				},
			};
			this.addFailure(failure);
			return { added: false, reason: `${name} ${failure.reason}`, failure };
		}
		if (!text.trim()) {
			const failure: AttachmentFailure = {
				id: failureId(`pasted:${name}:empty`),
				label,
				path: name || "pasted-file",
				code: "empty",
				reason: "Empty file, nothing to attach",
			};
			this.addFailure(failure);
			return { added: false, reason: failure.reason, failure };
		}
		const digest = sha256(text);
		const displayPath = options.pastedText
			? "pasted-text"
			: name || "pasted-file";
		const partial = (originalBytes ?? bytes) > bytes;
		let view = attachmentView(
			text,
			{
				displayPath,
				sizeBytes: originalBytes ?? bytes,
				sha256: digest,
				language: languageForPath(name),
				encoding: options.encoding,
				note: partial
					? `only the first ${formatBytes(bytes)} could be read`
					: undefined,
			},
			attachmentLimits(),
		);
		let sidecarPath: string | undefined;
		if (view.state === "paged") {
			sidecarPath = writeSidecarSync(digest, name || "pasted-text", text);
			if (sidecarPath)
				view = attachmentView(
					text,
					{
						displayPath,
						readPath: sidecarPath,
						sizeBytes: originalBytes ?? bytes,
						sha256: digest,
						language: languageForPath(name),
						encoding: options.encoding,
					},
					attachmentLimits(),
				);
		}
		const id = `pasted:${createHash("sha256").update(name).update(text).digest("hex")}`;
		const attachment: ContextAttachment = {
			id,
			kind: "file",
			label,
			content: view.content,
			provenance: {
				path: displayPath,
				source: "hitchquill-paste",
				reason: options.pastedText ? "user-pasted-text" : "user-pasted-file",
				freshness: new Date().toISOString(),
				contentHash: digest,
			},
			sensitivity: "normal",
			estimatedTokens: view.estimatedTokens,
			originalEstimatedTokens: Math.ceil((originalBytes ?? bytes) / 4),
			score: 1,
			truncated: view.state === "paged" || partial,
			metadata: {
				persistedContent: true,
				...viewMetadata(view, originalBytes ?? bytes, options.encoding),
				...(options.pastedText ? { pastedText: true } : {}),
				...(sidecarPath
					? { sidecarPath, grantReadPath: sidecarPath }
					: options.pastedText
						? { fullText: text }
						: {}),
			},
		};
		this.pinned.set(id, { attachment, query: name, recentEdits: [] });
		return { added: true, truncated: attachment.truncated, id };
	}

	/** Bytes with no path (paste, browser drop): route by type and decode,
	 * reporting a failure chip for anything that cannot be attached. */
	async attachFileBytes(
		name: string,
		bytes: Uint8Array,
	): Promise<{
		added: boolean;
		truncated?: boolean;
		failure?: AttachmentFailure;
	}> {
		const fail = (
			code: AttachmentFailure["code"],
			reason: string,
		): { added: false; failure: AttachmentFailure } => {
			const failure: AttachmentFailure = {
				id: failureId(`bytes:${name}:${sha256(bytes)}`),
				label: name || "file",
				path: name || "file",
				code,
				reason,
			};
			this.addFailure(failure);
			return { added: false, failure };
		};
		const secret = secretPathReason(name);
		if (secret) return fail("secret", secret);
		if (documentKind(name)) {
			const result = await this.attachDocumentBytes(name, bytes);
			return result.added
				? { added: true, truncated: result.truncated }
				: { added: false, failure: result.failure };
		}
		if (binaryPathReason(name))
			return fail("binary", "Binary file, not attached");
		const decoded = decodeTextBytes(bytes);
		if (!decoded.ok) return fail("binary", decoded.reason);
		const text = /\.ipynb$/i.test(name)
			? (notebookToText(decoded.text) ?? decoded.text)
			: decoded.text;
		const result = this.attachPastedText(name, text, undefined, {
			encoding: decoded.encoding,
		});
		return result.added
			? { added: true, truncated: result.truncated }
			: { added: false, failure: result.failure };
	}

	async attachDocumentBytes(
		name: string,
		bytes: Uint8Array,
	): Promise<{
		added: boolean;
		truncated?: boolean;
		reason?: string;
		failure?: AttachmentFailure;
	}> {
		const kind = documentKind(name);
		const digest = sha256(bytes);
		const failWith = (reason: string, code: AttachmentFailure["code"]) => {
			const failure: AttachmentFailure = {
				id: failureId(`document:${digest}`),
				label: name,
				path: name,
				code,
				reason,
			};
			this.addFailure(failure);
			return { added: false, reason: `${name}: ${reason}`, failure };
		};
		if (!kind) return failWith("Unsupported document type", "unsupported");
		try {
			const extracted = await extractDocumentUnits(bytes, kind);
			const view = await documentAttachmentView(
				extracted,
				{
					displayPath: name,
					sizeBytes: bytes.length,
					sha256: digest,
					language: languageForPath(name),
				},
				name,
			);
			const id = `document:${digest}`;
			this.failed.delete(failureId(`document:${digest}`));
			this.pinned.set(id, {
				attachment: {
					id,
					kind: "file",
					label: name,
					content: view.view.content,
					provenance: {
						path: name,
						source: "hitchquill-paste",
						reason: "user-attached-document",
						freshness: new Date().toISOString(),
						contentHash: digest,
					},
					sensitivity: "normal",
					estimatedTokens: view.view.estimatedTokens,
					originalEstimatedTokens: Math.ceil(
						documentText(extracted.units, extracted.unit).length / 4,
					),
					score: 1,
					truncated: view.view.state === "paged",
					metadata: {
						persistedContent: true,
						...viewMetadata(view.view, bytes.length),
						...(view.sidecarPath
							? {
									sidecarPath: view.sidecarPath,
									grantReadPath: view.sidecarPath,
								}
							: {}),
					},
				},
				query: name,
				recentEdits: [],
			});
			return { added: true, truncated: view.view.state === "paged" };
		} catch (error) {
			return failWith(
				`Couldn't read: ${error instanceof Error ? error.message : String(error)}`,
				"unreadable",
			);
		}
	}

	attachSkill(skill: {
		id: string;
		name: string;
		content: string;
		version: string;
		path: string;
		manifestDigest: string;
		resources: string[];
	}): { added: boolean; reason?: string } {
		const limits = resourceLimits();
		if (
			limits.maxFileBytes > 0 &&
			Buffer.byteLength(skill.content, "utf8") > limits.maxFileBytes
		)
			return { added: false, reason: "skill exceeds the context size limit" };
		const attachment: ContextAttachment = {
			id: `skill:${skill.id}:${skill.manifestDigest}`,
			kind: "skill",
			label: `Skill: ${skill.name}`,
			content: skill.content,
			provenance: {
				path: skill.path,
				source: "hitchquill-skill",
				reason: "explicit-skill",
				freshness: new Date().toISOString(),
				contentHash: skill.manifestDigest,
			},
			sensitivity: "normal",
			estimatedTokens: Math.ceil(skill.content.length / 4),
			score: 1,
			truncated: false,
			metadata: {
				persistedContent: true,
				skillId: skill.id,
				version: skill.version,
				resources: skill.resources,
				manifestDigest: skill.manifestDigest,
			},
		};
		this.pinned.set(attachment.id, {
			attachment,
			query: skill.id,
			recentEdits: [],
		});
		return { added: true };
	}

	async addSelection(
		daemon: DaemonClient,
	): Promise<ContextAttachment | undefined> {
		const editor = vscode.window.activeTextEditor;
		if (!editor || editor.selection.isEmpty) return undefined;
		const selectedContent = editor.document.getText(editor.selection);
		const edit: ClientRecentEdit = {
			path: vscode.workspace.asRelativePath(editor.document.uri),
			content: selectedContent,
			range: {
				startLine: editor.selection.start.line + 1,
				startColumn: editor.selection.start.character,
				endLine: editor.selection.end.line + 1,
				endColumn: editor.selection.end.character,
			},
			editedAt: new Date().toISOString(),
		};
		const query = `${edit.path} ${selectedContent.slice(0, 120)}`.trim();
		const result = await this.search(daemon, "selection", query, [edit]);
		const attachment =
			result.find(
				(item) =>
					item.kind === "recent-edit" &&
					item.provenance.path === edit.path &&
					item.provenance.range?.startLine === edit.range?.startLine,
			) ?? result[0];
		if (attachment) this.pin(attachment, query, [edit]);
		return attachment;
	}

	async addTerminal(
		daemon: DaemonClient,
	): Promise<ContextAttachment | undefined> {
		const terminal = vscode.window.activeTerminal;
		if (!terminal) return undefined;
		// Stable editor APIs intentionally do not expose terminal scrollback.
		const edit: ClientRecentEdit = {
			path: `terminal:${terminal.name}`,
			content: `Active terminal: ${terminal.name}\nShell integration: ${terminal.shellIntegration ? "available" : "unavailable"}`,
			editedAt: new Date().toISOString(),
		};
		const result = await this.search(daemon, "terminal", edit.path, [edit]);
		const attachment =
			result.find(
				(item) =>
					item.kind === "recent-edit" && item.provenance.path === edit.path,
			) ?? result[0];
		if (attachment) this.pin(attachment, edit.path, [edit]);
		return attachment;
	}

	async search(
		daemon: DaemonClient,
		kind: ContextEntryKind,
		query: string,
		extraRecentEdits: ClientRecentEdit[] = [],
	): Promise<ContextAttachment[]> {
		const result = await daemon.searchContext({
			query: query.trim() || kind,
			limit: 100,
			exclusions: [],
			includeGitState: kind === "codebase",
			diagnostics: this.diagnostics(),
			recentEdits: [...extraRecentEdits, ...this.recentEdits],
		});
		return filterKind(result.items, kind, query);
	}

	async addTests(daemon: DaemonClient): Promise<number> {
		const diagnostics = this.diagnostics().filter((diagnostic) =>
			/test|spec|assert/i.test(`${diagnostic.path} ${diagnostic.message}`),
		);
		let count = 0;
		for (const diagnostic of diagnostics) {
			const result = await daemon.searchContext({
				query: `${diagnostic.path} ${diagnostic.message}`,
				limit: 20,
				exclusions: [],
				includeGitState: false,
				diagnostics: [diagnostic],
				recentEdits: [],
			});
			const attachment = result.items.find(
				(item) =>
					item.kind === "diagnostic" &&
					item.provenance.path === diagnostic.path,
			);
			if (attachment) {
				this.pin(attachment, `${diagnostic.path} ${diagnostic.message}`);
				count++;
			}
		}
		return count;
	}

	async resolve(
		daemon: DaemonClient,
		prompt: string,
		options: { skipAutomaticSearch?: boolean } = {},
	): Promise<ResolvedPromptContext> {
		const tokenBudget = vscode.workspace
			.getConfiguration("hitchquill.context")
			.get("tokenBudget", 16_000);
		const perItemTokenBudget = inlineTokenLimit();
		const diagnostics = this.diagnostics();
		const recentEdits = [...this.recentEdits];
		const requests: Array<Promise<ContextResult>> = [];
		const userItems: ContextAttachment[] = [];
		const failed: AttachmentFailure[] = [];
		for (const [id, pinned] of [...this.pinned]) {
			if (pinned.resource) {
				const result = await resolveResourceAttachment(
					pinned.attachment,
					pinned.resource,
				);
				if (result.ok) userItems.push(result.attachment);
				else {
					// Never drop silently: the attachment becomes a failure chip
					// with the reason and a retry.
					this.pinned.delete(id);
					this.persistent.delete(id);
					this.addFailure(result.failure);
					failed.push(result.failure);
				}
				continue;
			}
			// Chat, pasted-text, and skill attachments already carry their
			// canonical content. They do not exist in the daemon's repository
			// context index, so trying to resolve their synthetic id there drops
			// them silently from the prompt.
			if (
				pinned.attachment.kind === "chat" ||
				pinned.attachment.metadata.persistedContent === true
			) {
				userItems.push(pinned.attachment);
				continue;
			}
			requests.push(
				daemon.resolveContext({
					query: pinned.query,
					limit: 100,
					exclusions: [],
					includeGitState: false,
					diagnostics,
					recentEdits: [...pinned.recentEdits, ...recentEdits],
					ids: [pinned.attachment.id],
					tokenBudget: Math.max(tokenBudget, perItemTokenBudget),
					perItemTokenBudget,
				}),
			);
		}
		const pinnedRequests = requests.length;
		const config = vscode.workspace.getConfiguration("hitchquill.context");
		let query = prompt;
		if (config.get("includeActiveEditor", true)) {
			const editor = vscode.window.activeTextEditor;
			if (editor && !editor.document.isUntitled)
				query = `${query} ${vscode.workspace.asRelativePath(editor.document.uri)}`;
		}
		// A short, conversational prompt ("Hi there!", "thanks") carries no real
		// search signal — searching the whole workspace for it (falling back to
		// the generic "workspace" query when it's empty) tends to surface
		// arbitrary top-N files rather than nothing, which then get attached as
		// if they were relevant. Skip the automatic search in that case; @mentions
		// and pinned context still work as normal. Same reasoning applies
		// unconditionally when skipAutomaticSearch is set (the native harness
		// has full file.read/terminal tool access and discovers what it needs
		// on demand — pre-guessing "relevant" files by lexically scoring the
		// whole workspace against the prompt text just adds noise and, on a
		// large repo, can burn the entire attachment budget on irrelevant
		// matches before the model even gets a turn).
		if (!options.skipAutomaticSearch && !isConversationalPrompt(prompt)) {
			requests.push(
				daemon.resolveContext({
					query: query.trim() || "workspace",
					limit: 100,
					exclusions: [],
					includeGitState: true,
					diagnostics,
					recentEdits,
					ids: [],
					tokenBudget,
					perItemTokenBudget,
				}),
			);
		}
		const resolved = await Promise.all(requests);
		const items: ContextAttachment[] = [];
		const seen = new Set<string>();
		let estimatedTokens = 0;
		// What the user attached always goes to the daemon, which fits it to
		// the model's real budget with explicit markers. Only automatically
		// found context is capped by tokenBudget here; it used to share that
		// cap, so one large attachment could push the others out unseen.
		const userAttached = [
			...userItems,
			...resolved.slice(0, pinnedRequests).flatMap((result) => result.items),
		];
		for (const item of userAttached) {
			if (seen.has(item.id)) continue;
			seen.add(item.id);
			items.push(item);
			estimatedTokens += item.estimatedTokens;
		}
		const omitted = resolved.flatMap((result) => result.omitted);
		let automaticTokens = 0;
		for (const item of resolved
			.slice(pinnedRequests)
			.flatMap((result) => result.items)) {
			if (seen.has(item.id)) continue;
			seen.add(item.id);
			if (automaticTokens + item.estimatedTokens > tokenBudget) {
				omitted.push({
					id: item.id,
					reason: "global-budget",
					estimatedTokens: item.estimatedTokens,
				});
				continue;
			}
			items.push(item);
			automaticTokens += item.estimatedTokens;
			estimatedTokens += item.estimatedTokens;
		}
		for (const id of [...this.pinned.keys()]) {
			if (!this.persistent.has(id)) this.pinned.delete(id);
		}
		return {
			items,
			omitted,
			estimatedTokens,
			tokenBudget,
			failed,
		};
	}

	dispose(): void {
		for (const subscription of this.subscriptions) subscription.dispose();
	}

	/** An open editor's in-memory text (untitled, or with unsaved edits). */
	private attachEditorBuffer(document: vscode.TextDocument): {
		added: boolean;
		failure?: AttachmentFailure;
	} {
		const name = document.isUntitled
			? basename(document.uri.path) || "Untitled"
			: basename(document.uri.fsPath);
		const result = this.attachPastedText(name, document.getText());
		if (!result.added || !result.id) return result;
		const pinned = this.pinned.get(result.id);
		if (pinned)
			pinned.attachment = {
				...pinned.attachment,
				provenance: {
					...pinned.attachment.provenance,
					source: "hitchquill-editor-buffer",
					reason: "user-attached-unsaved-editor",
				},
				metadata: { ...pinned.attachment.metadata, unsaved: true },
			};
		return result;
	}

	private diagnostics(): ClientDiagnostic[] {
		return vscode.languages.getDiagnostics().flatMap(([uri, diagnostics]) =>
			diagnostics.map((diagnostic) => ({
				path: vscode.workspace.asRelativePath(uri),
				message: diagnostic.message,
				severity: diagnosticSeverity(diagnostic.severity),
				range: {
					startLine: diagnostic.range.start.line + 1,
					startColumn: diagnostic.range.start.character,
					endLine: diagnostic.range.end.line + 1,
					endColumn: diagnostic.range.end.character,
				},
				updatedAt: new Date().toISOString(),
			})),
		);
	}

	private rememberEdit(edit: ClientRecentEdit): void {
		this.recentEdits.unshift(edit);
		if (this.recentEdits.length > 30) this.recentEdits.length = 30;
	}

	private async enumerateFolder(
		root: vscode.Uri,
		current: vscode.Uri,
		workspace: boolean,
		output: Array<{
			uri: vscode.Uri;
			displayPath: string;
			workspace: boolean;
			explicit: boolean;
		}>,
		warnings: string[],
	): Promise<void> {
		// Enumerate a little past the limit so the limit chip can say how many
		// files were left out.
		const ceiling = resourceLimits().maxFiles * 4;
		if (output.length >= ceiling) return;
		const entries = await vscode.workspace.fs.readDirectory(current);
		for (const [name, type] of entries.sort(([a], [b]) => a.localeCompare(b))) {
			if (output.length >= ceiling) return;
			const uri = vscode.Uri.joinPath(current, name);
			if (ignoredResource(uri)) continue;
			if ((type & vscode.FileType.SymbolicLink) !== 0) {
				warnings.push(`${name}: symbolic links are not followed`);
				continue;
			}
			if ((type & vscode.FileType.Directory) !== 0) {
				await this.enumerateFolder(root, uri, workspace, output, warnings);
			} else if ((type & vscode.FileType.File) !== 0) {
				output.push({
					uri,
					displayPath: resourceDisplayPath(root, uri, workspace),
					workspace,
					explicit: false,
				});
			}
		}
	}
}

/** Attached images, separate from ContextCollector's file/folder/selection
 * attachments — they carry base64 image bytes, not textual content, and are
 * sent to the provider as their own content parts rather than folded into a
 * `--- path (reason) ---` context block. */
export class ImageCollector {
	private readonly pinned = new Map<string, ImageAttachment>();

	get attachments(): ImageAttachment[] {
		return [...this.pinned.values()];
	}

	remove(id: string): boolean {
		return this.pinned.delete(id);
	}

	clear(): void {
		this.pinned.clear();
	}

	attachBase64(
		name: string | undefined,
		mimeType: string,
		dataBase64: string,
	): { added: boolean; reason?: string } {
		const limits = imageLimits();
		if (this.pinned.size >= limits.maxImages) {
			return {
				added: false,
				reason: `Not attached: already at the ${limits.maxImages}-image limit`,
			};
		}
		if (!SUPPORTED_IMAGE_MIME_TYPES.has(mimeType)) {
			return {
				added: false,
				reason: `Not attached: ${mimeType || "this image type"} isn't supported (use PNG, JPEG, GIF or WebP)`,
			};
		}
		const sizeBytes = Math.ceil((dataBase64.length * 3) / 4);
		if (sizeBytes > limits.maxImageBytes) {
			return {
				added: false,
				reason: `Not attached: ${formatBytes(sizeBytes)} is over the ${formatBytes(limits.maxImageBytes)} per-image limit`,
			};
		}
		const id = `image:${createHash("sha256").update(mimeType).update(dataBase64).digest("hex")}`;
		this.pinned.set(id, {
			id,
			mimeType: mimeType as ImageAttachment["mimeType"],
			dataBase64,
			name,
			sizeBytes,
		});
		return { added: true };
	}
}

const SUPPORTED_IMAGE_MIME_TYPES = new Set([
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
]);

/**
 * The pictures a page says a queued message should end with, checked the way
 * the composer checks an attachment: a supported type, under the size limit,
 * no more than the allowed number, each once. Anything else is left out, so a
 * page cannot put something into the queue the composer would have refused.
 * Undefined (not an empty list) when the page did not send any, which means
 * "leave the message's pictures as they are".
 */
export function queuedImagesFrom(raw: unknown): ImageAttachment[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const { maxImages, maxImageBytes } = imageLimits();
	const seen = new Set<string>();
	const kept: ImageAttachment[] = [];
	for (const entry of raw) {
		if (kept.length >= maxImages) break;
		if (!entry || typeof entry !== "object") continue;
		const { id, name, mimeType, dataBase64 } = entry as Record<string, unknown>;
		if (typeof dataBase64 !== "string" || !dataBase64) continue;
		if (
			mimeType !== "image/png" &&
			mimeType !== "image/jpeg" &&
			mimeType !== "image/gif" &&
			mimeType !== "image/webp"
		)
			continue;
		const sizeBytes = Math.ceil((dataBase64.length * 3) / 4);
		if (sizeBytes > maxImageBytes || seen.has(dataBase64)) continue;
		seen.add(dataBase64);
		kept.push({
			id:
				typeof id === "string" && id
					? id
					: `image:${createHash("sha256").update(dataBase64).digest("hex")}`,
			mimeType,
			dataBase64,
			...(typeof name === "string" && name ? { name } : {}),
			sizeBytes,
		});
	}
	return kept;
}

function imageLimits(): { maxImages: number; maxImageBytes: number } {
	const config = vscode.workspace.getConfiguration("hitchquill.context.images");
	return {
		maxImages: config.get("maxImages", 5),
		maxImageBytes: config.get("maxImageBytes", 5_000_000),
	};
}

function diagnosticSeverity(
	severity: vscode.DiagnosticSeverity,
): ClientDiagnostic["severity"] {
	if (severity === vscode.DiagnosticSeverity.Error) return "error";
	if (severity === vscode.DiagnosticSeverity.Warning) return "warning";
	if (severity === vscode.DiagnosticSeverity.Information) return "information";
	return "hint";
}

function filterKind(
	items: ContextAttachment[],
	kind: ContextEntryKind,
	query: string,
): ContextAttachment[] {
	if (kind === "selection" || kind === "terminal")
		return items.filter((item) => item.kind === "recent-edit");
	if (kind === "symbol") return items.filter((item) => item.kind === "symbol");
	if (kind === "file") return items.filter((item) => item.kind === "file");
	if (kind === "folder") {
		const folder = query.trim().replace(/\/+$/, "");
		return items.filter(
			(item) =>
				item.kind === "file" &&
				(!folder || item.provenance.path.startsWith(`${folder}/`)),
		);
	}
	if (kind === "codebase")
		return items.filter((item) =>
			(["file", "symbol", "git-state"] as ContextKind[]).includes(item.kind),
		);
	return items;
}

function resourceLimits(): {
	maxFiles: number;
	maxFileBytes: number;
	maxTotalBytes: number;
} {
	const config = vscode.workspace.getConfiguration("hitchquill.context.drop");
	return {
		maxFiles: config.get("maxFiles", 50),
		maxFileBytes: config.get("maxFileBytes", 0),
		maxTotalBytes: config.get("maxTotalBytes", 0),
	};
}

/** Tokens of one attachment included whole (hitchquill.context.perItemTokenBudget,
 * also bounded by hitchquill.context.maxCharactersPerItem). */
function inlineTokenLimit(): number {
	const config = vscode.workspace.getConfiguration("hitchquill.context");
	return Math.max(
		250,
		Math.min(
			config.get("perItemTokenBudget", DEFAULT_INLINE_TOKENS),
			Math.floor(config.get("maxCharactersPerItem", 100_000) / 4),
		),
	);
}

function attachmentLimits(): AttachmentLimits {
	return {
		inlineTokens: inlineTokenLimit(),
		pageLines: Math.max(
			1,
			vscode.workspace
				.getConfiguration("hitchquill.context")
				.get("attachmentPageLines", DEFAULT_PAGE_LINES),
		),
	};
}

function viewMetadata(
	view: AttachmentView,
	sizeBytes: number,
	encoding?: TextEncodingName,
): Record<string, unknown> {
	return {
		attachmentState: view.state,
		unit: view.unit,
		totalUnits: view.totalUnits,
		shownUnits: view.shownUnits,
		totalLines: view.totalLines,
		shownLines: view.shownLines,
		sizeBytes,
		...(encoding && encoding !== "utf-8" ? { encoding } : {}),
	};
}

function isConversationalPrompt(prompt: string): boolean {
	const trimmed = prompt.trim().replace(/[!?.,]+$/, "");
	if (!trimmed) return true;
	const words = trimmed.split(/\s+/);
	if (words.length > 6) return false;
	// A path, identifier, or symbol-like token (contains ./_- or camelCase)
	// is a real search signal even in a short prompt — don't skip those.
	return !/[./_-]|[a-z][A-Z]/.test(trimmed);
}

/** Skipped while enumerating a dropped folder. A file dropped or picked
 * explicitly is attached even from build/ or dist/ (secrets and binaries are
 * still refused, with a chip saying why). */
function ignoredResource(uri: vscode.Uri): boolean {
	const path = uri.path.toLowerCase();
	const segments = path.split("/").filter(Boolean);
	const base = segments.at(-1) ?? "";
	const blockedSegments = new Set([
		".git",
		".hg",
		".svn",
		"node_modules",
		".venv",
		"dist",
		"build",
		"coverage",
	]);
	if (segments.some((segment) => blockedSegments.has(segment))) return true;
	if (
		secretPathReason(base) ||
		binaryPathReason(base) ||
		IMAGE_EXTENSIONS.test(base)
	)
		return true;
	return configuredExclusion(uri);
}

function configuredExclusion(uri: vscode.Uri): boolean {
	const path = uri.path.toLowerCase();
	const configured = vscode.workspace
		.getConfiguration("hitchquill.context.drop")
		.get<string[]>("exclude", []);
	return configured.some((pattern) => simpleGlob(path, pattern.toLowerCase()));
}

function simpleGlob(path: string, pattern: string): boolean {
	const escaped = pattern
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replaceAll("**", "\0")
		.replaceAll("*", "[^/]*")
		.replaceAll("\0", ".*")
		.replaceAll("?", ".");
	return new RegExp(`(?:^|/)${escaped}(?:$|/)`).test(path);
}

function resourceDisplayPath(
	root: vscode.Uri,
	uri: vscode.Uri,
	workspace: boolean,
): string {
	if (workspace) return vscode.workspace.asRelativePath(uri, false);
	const child = relative(root.fsPath, uri.fsPath).split(sep).join("/");
	return `external/${basename(root.fsPath)}${child ? `/${child}` : ""}`;
}

function failureId(key: string): string {
	return `failure:${createHash("sha256").update(key).digest("hex").slice(0, 24)}`;
}

function countLines(text: string): number {
	if (!text) return 0;
	let lines = 1;
	for (let index = 0; index < text.length; index++)
		if (text.charCodeAt(index) === 10) lines++;
	return text.endsWith("\n") ? lines - 1 : lines;
}

function readFailure(
	resource: NonNullable<PinnedContext["resource"]>,
	label: string,
	error: unknown,
): AttachmentFailure {
	const code = (error as NodeJS.ErrnoException)?.code;
	const message = error instanceof Error ? error.message : String(error);
	const missing =
		code === "ENOENT" ||
		code === "FileNotFound" ||
		/ENOENT|not found|nonexistent|does not exist/i.test(message);
	const denied =
		code === "EACCES" ||
		code === "EPERM" ||
		code === "NoPermissions" ||
		/EACCES|EPERM|permission/i.test(message);
	return {
		id: failureId(resource.uri.toString()),
		label,
		path: resource.displayPath,
		code: missing ? "missing" : "unreadable",
		reason: missing
			? "Couldn't read: the file no longer exists"
			: denied
				? "Couldn't read: permission denied"
				: `Couldn't read: ${message}`,
		fix: { action: "retry", label: "Retry" },
		uris: [resource.uri.toString()],
	};
}

/** Writes `text` to a sidecar the agent may read; undefined if it can't. */
function writeSidecarSync(
	digest: string,
	name: string,
	text: string,
): string | undefined {
	const path = sidecarPathFor(digest, name);
	try {
		mkdirSync(join(sidecarRoot, digest.slice(0, 16)), { recursive: true });
		if (!existsSync(path)) writeFileSync(path, text);
		return path;
	} catch {
		return undefined;
	}
}

async function writeSidecar(
	digest: string,
	name: string,
	text: string,
): Promise<string | undefined> {
	const path = sidecarPathFor(digest, name);
	try {
		await mkdir(join(sidecarRoot, digest.slice(0, 16)), { recursive: true });
		await writeFile(path, text, { flag: "wx" }).catch((error) => {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		});
		return path;
	} catch {
		return undefined;
	}
}

function sidecarPathFor(digest: string, name: string): string {
	const safe =
		basename(name)
			.replace(/[^A-Za-z0-9._-]+/g, "-")
			.slice(0, 80) || "attachment";
	return join(sidecarRoot, digest.slice(0, 16), `${safe}.txt`);
}

async function documentAttachmentView(
	extracted: Awaited<ReturnType<typeof extractDocumentUnits>>,
	info: Parameters<typeof documentView>[2],
	name: string,
): Promise<{ view: AttachmentView; sidecarPath?: string }> {
	const limits = attachmentLimits();
	const first = documentView(extracted.units, extracted.unit, info, limits);
	if (first.state !== "paged") return { view: first };
	const sidecarPath = await writeSidecar(
		info.sha256,
		`${name}.${extracted.unit}`,
		documentText(extracted.units, extracted.unit),
	);
	return {
		view: documentView(
			extracted.units,
			extracted.unit,
			{ ...info, readPath: sidecarPath },
			limits,
		),
		sidecarPath,
	};
}

type ResourceResult =
	| { ok: true; attachment: ContextAttachment }
	| { ok: false; failure: AttachmentFailure };

async function resolveResourceAttachment(
	attachment: ContextAttachment,
	resource: NonNullable<PinnedContext["resource"]>,
): Promise<ResourceResult> {
	const label = attachment.label;
	try {
		const canonical = vscode.Uri.file(await realpath(resource.uri.fsPath));
		if (canonical.fsPath !== resource.uri.fsPath)
			return {
				ok: false,
				failure: {
					id: failureId(resource.uri.toString()),
					label,
					path: resource.displayPath,
					code: "unreadable",
					reason:
						"Couldn't read: the path now points somewhere else (it became a link)",
					fix: { action: "retry", label: "Attach again" },
					uris: [canonical.toString()],
				},
			};
		const limits = resourceLimits();
		const fileStat = await vscode.workspace.fs.stat(canonical);
		if (limits.maxFileBytes > 0 && fileStat.size > limits.maxFileBytes)
			return {
				ok: false,
				failure: {
					id: failureId(resource.uri.toString()),
					label,
					path: resource.displayPath,
					code: "limit",
					reason: `Larger than your ${formatBytes(limits.maxFileBytes)} per-file limit`,
					fix: {
						action: "settings",
						label: "Change limit",
						setting: "hitchquill.context.drop.maxFileBytes",
					},
				},
			};
		const kind = documentKind(canonical.fsPath);
		const language = languageForPath(canonical.fsPath);
		// Workspace files are read by their workspace-relative path; external
		// ones by their absolute path, which the daemon grants for this chat.
		const directReadPath = resource.workspace
			? resource.displayPath
			: canonical.fsPath;
		let view: AttachmentView;
		let digest: string;
		let readPath = directReadPath;
		let grantReadPath = resource.workspace ? undefined : canonical.fsPath;
		let encoding: TextEncodingName | undefined;
		let unsaved = false;
		const openDocument = vscode.workspace.textDocuments?.find(
			(document) =>
				document.uri.scheme === "file" &&
				document.uri.fsPath === canonical.fsPath &&
				document.isDirty,
		);
		if (kind) {
			const bytes = await vscode.workspace.fs.readFile(canonical);
			digest = sha256(bytes);
			const extracted = await extractDocumentUnits(bytes, kind);
			const result = await documentAttachmentView(
				extracted,
				{
					displayPath: resource.displayPath,
					sizeBytes: fileStat.size,
					sha256: digest,
					language,
				},
				basename(canonical.fsPath),
			);
			view = result.view;
			if (result.sidecarPath) {
				readPath = result.sidecarPath;
				grantReadPath = result.sidecarPath;
			}
		} else {
			let text: string;
			let knownTotalLines: number | undefined;
			if (openDocument) {
				// Attach what the user sees, including unsaved edits.
				text = openDocument.getText();
				digest = sha256(text);
				unsaved = true;
			} else if (fileStat.size > WHOLE_READ_BYTES) {
				const stats = await streamStats(canonical.fsPath);
				const prefix = await readFilePrefix(
					canonical.fsPath,
					PREFIX_READ_BYTES,
				);
				const decoded = decodeTextBytes(trimPartialUtf8(prefix));
				if (!decoded.ok)
					return { ok: false, failure: binaryFailure(resource, label) };
				text = decoded.text;
				encoding = decoded.encoding;
				digest = stats.sha256;
				knownTotalLines = stats.lines;
			} else {
				const bytes = await vscode.workspace.fs.readFile(canonical);
				digest = sha256(bytes);
				const decoded = decodeTextBytes(bytes);
				if (!decoded.ok)
					return { ok: false, failure: binaryFailure(resource, label) };
				text = decoded.text;
				encoding = decoded.encoding;
				if (/\.ipynb$/i.test(canonical.fsPath))
					text = notebookToText(text) ?? text;
			}
			const transformed =
				unsaved ||
				(encoding !== undefined && encoding !== "utf-8") ||
				/\.ipynb$/i.test(canonical.fsPath);
			const info = {
				displayPath: resource.displayPath,
				readPath,
				sizeBytes: unsaved ? Buffer.byteLength(text) : fileStat.size,
				sha256: digest,
				language,
				encoding,
				note: unsaved ? "unsaved editor contents" : undefined,
				knownTotalLines,
			};
			view = attachmentView(text, info, attachmentLimits());
			if (view.state === "paged" && transformed) {
				// read_file reads the file on disk as UTF-8; give the agent a
				// readable copy of exactly what it was shown the start of.
				const sidecar = await writeSidecar(
					digest,
					basename(canonical.fsPath),
					text,
				);
				if (sidecar) {
					readPath = sidecar;
					grantReadPath = sidecar;
					view = attachmentView(
						text,
						{ ...info, readPath: sidecar },
						attachmentLimits(),
					);
				}
			}
		}
		return {
			ok: true,
			attachment: {
				...attachment,
				content: view.content,
				provenance: {
					...attachment.provenance,
					freshness: new Date(fileStat.mtime).toISOString(),
					contentHash: digest,
				},
				estimatedTokens: view.estimatedTokens,
				originalEstimatedTokens: Math.ceil(fileStat.size / 4),
				truncated: view.state === "paged",
				metadata: {
					...attachment.metadata,
					...viewMetadata(view, fileStat.size, encoding),
					language,
					readPath,
					...(grantReadPath ? { grantReadPath } : {}),
					...(unsaved ? { unsaved: true } : {}),
				},
			},
		};
	} catch (error) {
		return { ok: false, failure: readFailure(resource, label, error) };
	}
}

function binaryFailure(
	resource: NonNullable<PinnedContext["resource"]>,
	label: string,
): AttachmentFailure {
	return {
		id: failureId(resource.uri.toString()),
		label,
		path: resource.displayPath,
		code: "binary",
		reason: "Binary file, not attached",
	};
}

/** sha256 and line count of a file too large to load whole. */
async function streamStats(
	path: string,
): Promise<{ sha256: string; lines: number }> {
	const file = await open(path, "r");
	const hash = createHash("sha256");
	let lines = 0;
	let last = 10;
	try {
		const buffer = Buffer.alloc(1_048_576);
		let position = 0;
		for (;;) {
			const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
			if (bytesRead === 0) break;
			const chunk = buffer.subarray(0, bytesRead);
			hash.update(chunk);
			for (const byte of chunk) if (byte === 10) lines++;
			last = chunk[bytesRead - 1] ?? last;
			position += bytesRead;
		}
	} finally {
		await file.close();
	}
	return { sha256: hash.digest("hex"), lines: last === 10 ? lines : lines + 1 };
}

async function readFilePrefix(
	path: string,
	maxBytes: number,
): Promise<Uint8Array> {
	const file = await open(path, "r");
	try {
		const buffer = Buffer.alloc(maxBytes);
		let length = 0;
		while (length < maxBytes) {
			const { bytesRead } = await file.read(
				buffer,
				length,
				maxBytes - length,
				length,
			);
			if (bytesRead === 0) break;
			length += bytesRead;
		}
		return buffer.subarray(0, length);
	} finally {
		await file.close();
	}
}

/** A bounded read may stop inside a UTF-8 character; drop that partial tail. */
function trimPartialUtf8(bytes: Uint8Array): Uint8Array {
	const decoder = new TextDecoder("utf-8", { fatal: true });
	for (let trailing = 0; trailing <= Math.min(3, bytes.length); trailing++) {
		try {
			decoder.decode(bytes.subarray(0, bytes.length - trailing));
			return bytes.subarray(0, bytes.length - trailing);
		} catch {
			// Try one byte shorter.
		}
	}
	return bytes;
}
