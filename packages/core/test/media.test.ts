import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	BrowserArtifactStore,
	BrowserSessionManager,
	createImageAttachment,
	NotebookEditor,
	saveCanvas,
	saveImageWorkflowArtifact,
	updateCanvas,
} from "../src/index.js";

describe("browser, canvas, media, and notebooks", () => {
	it("enforces browser host policy and interaction approval", async () => {
		const actions: string[] = [];
		const browser = new BrowserSessionManager(
			{
				async execute(_id, action) {
					actions.push(action.type);
					return {};
				},
				async close() {},
			},
			["example.test"],
			async (action) => action.type === "navigate",
		);
		const id = browser.create();
		await browser.execute(id, {
			type: "navigate",
			url: "https://example.test/app",
		});
		await expect(
			browser.execute(id, { type: "click", selector: "#delete" }),
		).rejects.toThrow("denied");
		await expect(
			browser.execute(id, {
				type: "navigate",
				url: "https://untrusted.test/",
			}),
		).rejects.toThrow("not allowed");
		expect(actions).toEqual(["navigate"]);
	});

	it("fails closed on adapter redirects and does not record failed navigation", async () => {
		const browser = new BrowserSessionManager(
			{
				async execute(_id, action) {
					if (action.type === "navigate")
						return { currentUrl: "https://redirected.test/steal" };
					return {};
				},
				async close() {},
			},
			["example.test"],
			async () => true,
		);
		const id = browser.create();
		await expect(
			browser.execute(id, {
				type: "navigate",
				url: "https://example.test/app",
			}),
		).rejects.toThrow("redirected");
		expect(browser.snapshot(id)).toMatchObject({
			actions: [],
			control: "agent",
		});
		await expect(
			browser.execute(id, { type: "click", selector: "#unsafe" }),
		).rejects.toThrow("approved navigation");
	});

	it("protects secrets, redacts typed text, and enforces user takeover", async () => {
		const browser = new BrowserSessionManager(
			{
				async execute(_id, action) {
					return action.type === "navigate"
						? { currentUrl: action.url }
						: { value: "ok" };
				},
				async close() {},
			},
			["example.test"],
			async () => true,
			["sk-live-secret"],
		);
		const id = browser.create();
		await browser.execute(id, {
			type: "navigate",
			url: "https://example.test/app",
		});
		await browser.execute(id, {
			type: "type",
			selector: "#search",
			text: "private query",
		});
		expect(browser.snapshot(id).actions.at(-1)?.action).toMatchObject({
			type: "type",
			text: "[redacted 13 chars]",
		});
		await expect(
			browser.execute(id, {
				type: "type",
				selector: "input[type=password]",
				text: "anything",
			}),
		).rejects.toThrow("secret field");
		await expect(
			browser.execute(id, {
				type: "navigate",
				url: "https://example.test/?key=sk-live-secret",
			}),
		).rejects.toThrow("protected credentials");
		browser.takeover(id);
		await expect(browser.execute(id, { type: "inspect-dom" })).rejects.toThrow(
			"user control",
		);
		browser.returnControl(id);
		await expect(browser.execute(id, { type: "inspect-dom" })).resolves.toEqual(
			{
				value: "ok",
			},
		);
	});

	it("persists comparable browser evidence with explicit retention", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-browser-artifacts-"));
		const store = new BrowserArtifactStore(root);
		const before = await store.capture({
			runId: "run-1",
			browserId: "browser-1",
			kind: "screenshot",
			data: new Uint8Array([1, 2]),
			retentionDays: 7,
			share: "private",
		});
		const after = await store.capture({
			runId: "run-1",
			browserId: "browser-1",
			kind: "screenshot",
			data: new Uint8Array([1, 2, 3]),
			retentionDays: 7,
			share: "workspace",
		});
		expect(before).toMatchObject({
			kind: "screenshot",
			sizeBytes: 2,
			retention: { policy: "run", share: "private" },
		});
		expect(await readFile(new URL(before.uri))).toEqual(Buffer.from([1, 2]));
		expect(store.compare(before.id, after.id)).toMatchObject({
			changed: true,
			sizeDelta: 1,
		});
	});

	it("saves only sandboxed new canvas artifacts", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-canvas-"));
		const saved = await saveCanvas({
			workspaceRoot: root,
			path: "analysis.canvas.tsx",
			source: 'import React from "react"; export default () => <p>Safe</p>;',
		});
		expect(saved.digest).toHaveLength(64);
		await expect(
			saveCanvas({
				workspaceRoot: root,
				path: "unsafe.canvas.tsx",
				source:
					"export default () => { fetch('https://example.test'); return null; };",
			}),
		).rejects.toThrow("sandbox");
		for (const [index, source] of [
			"export default () => { require('fs'); return null; };",
			"export default () => { navigator.sendBeacon('/x'); return null; };",
			"export default () => import.meta.url;",
		].entries()) {
			await expect(
				saveCanvas({
					workspaceRoot: root,
					path: `${index}.canvas.tsx`,
					source,
				}),
			).rejects.toThrow("sandbox");
		}
	});

	it("updates canvas artifacts with digest checks", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-canvas-update-"));
		const saved = await saveCanvas({
			workspaceRoot: root,
			path: "analysis.canvas.tsx",
			source: 'import React from "react"; export default () => <p>v1</p>;',
		});
		const updated = await updateCanvas({
			workspaceRoot: root,
			path: "analysis.canvas.tsx",
			source: 'import React from "react"; export default () => <p>v2</p>;',
			expectedDigest: saved.digest,
		});
		expect(updated.digest).not.toBe(saved.digest);
		await expect(
			updateCanvas({
				workspaceRoot: root,
				path: "analysis.canvas.tsx",
				source: 'import React from "react"; export default () => <p>v3</p>;',
				expectedDigest: saved.digest,
			}),
		).rejects.toThrow("digest mismatch");
	});

	it("validates vision payload limits", () => {
		expect(
			createImageAttachment({
				mimeType: "image/png",
				data: new Uint8Array([1, 2, 3]),
				source: "paste",
			}).digest,
		).toHaveLength(64);
		expect(() =>
			createImageAttachment({
				mimeType: "image/png",
				data: new Uint8Array(4),
				source: "generated",
				maxBytes: 3,
			}),
		).toThrow("size limit");
	});

	it("exports generated images with privacy-safe design provenance", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-image-export-"));
		await writeFile(
			join(root, "component.tsx"),
			"export const Hero = () => null;\n",
		);
		const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1]);
		const saved = await saveImageWorkflowArtifact({
			workspaceRoot: root,
			outputPath: "design/hero.png",
			data: png,
			mimeType: "image/png",
			operation: "edit",
			provider: {
				id: "image-provider",
				kind: "openai-compatible",
				host: "images.example.test",
			},
			prompt: "secret design prompt",
			references: [
				{
					mimeType: "image/png",
					dataBase64: Buffer.from(png).toString("base64"),
					sourceUri: "https://user:pass@example.test/design?id=secret#token",
					annotations: [],
				},
			],
			annotations: [
				{
					id: "hero-title",
					label: "Align title",
					x: 0.5,
					y: 0.25,
					source: { path: "component.tsx", line: 1 },
				},
			],
		});
		expect(saved.digest).toHaveLength(64);
		expect(await readFile(join(root, saved.path))).toEqual(Buffer.from(png));
		const metadata = await readFile(join(root, saved.metadataPath), "utf8");
		expect(metadata).toContain("hero-title");
		expect(metadata).toContain("https://example.test/design");
		expect(metadata).not.toContain("secret design prompt");
		expect(metadata).not.toContain("user:pass");
		expect(metadata).not.toContain("id=secret");
		await expect(
			saveImageWorkflowArtifact({
				workspaceRoot: root,
				outputPath: "design/hero.png",
				data: png,
				mimeType: "image/png",
				operation: "generate",
				provider: { id: "image-provider", kind: "local", host: "localhost" },
				prompt: "replace",
				references: [],
				annotations: [],
			}),
		).rejects.toMatchObject({ code: "EEXIST" });
	});

	it("edits notebook cells with stale checks and clears code outputs", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-notebook-"));
		const path = join(root, "sample.ipynb");
		await writeFile(
			path,
			JSON.stringify({
				nbformat: 4,
				nbformat_minor: 5,
				metadata: {},
				cells: [
					{
						cell_type: "code",
						source: ["old"],
						metadata: {},
						execution_count: 1,
						outputs: [{ output_type: "stream", text: ["old"] }],
					},
				],
			}),
		);
		const editor = new NotebookEditor(root);
		const result = await editor.editCell("sample.ipynb", 0, "print('new')\n");
		expect(result.afterDigest).not.toBe(result.beforeDigest);
		const notebook = JSON.parse(await readFile(path, "utf8"));
		expect(notebook.cells[0]).toMatchObject({
			source: ["print('new')\n"],
			execution_count: null,
			outputs: [],
		});
		await expect(
			editor.editCell("sample.ipynb", 0, "again", result.beforeDigest),
		).rejects.toThrow("stale");
	});

	it("previews cell-aware notebook edits by stable id without mutating disk", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-notebook-preview-"));
		const path = join(root, "sample.ipynb");
		await writeFile(
			path,
			JSON.stringify({
				nbformat: 4,
				nbformat_minor: 5,
				metadata: {},
				cells: [
					{
						id: "intro",
						cell_type: "markdown",
						source: ["Old"],
						metadata: {},
					},
					{
						id: "calculate",
						cell_type: "code",
						source: ["1 + 1"],
						metadata: {},
						execution_count: 2,
						outputs: [
							{
								output_type: "execute_result",
								data: { "text/plain": "2" },
								metadata: {},
							},
						],
					},
				],
			}),
		);
		const editor = new NotebookEditor(root);
		const snapshot = await editor.snapshot("sample.ipynb");
		const preview = await editor.previewEdits(
			"sample.ipynb",
			[{ id: "calculate", source: "2 + 2" }],
			snapshot.digest,
		);
		expect(preview.cells).toEqual([
			expect.objectContaining({
				cellId: "calculate",
				index: 1,
				before: "1 + 1",
				after: "2 + 2",
				outputsInvalidated: true,
			}),
		]);
		expect((await editor.snapshot("sample.ipynb")).digest).toBe(
			snapshot.digest,
		);
		const applied = await editor.applyEdits(
			"sample.ipynb",
			[{ id: "calculate", source: "2 + 2" }],
			snapshot.digest,
		);
		expect(applied.afterDigest).toBe(preview.afterDigest);
		const changed = await editor.read("sample.ipynb");
		expect(changed.cells[1]).toMatchObject({
			source: ["2 + 2"],
			execution_count: null,
			outputs: [],
		});
	});

	it("captures bounded kernel outputs and rejects stale execution writes", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-notebook-execute-"));
		const path = join(root, "sample.ipynb");
		const original = {
			nbformat: 4,
			nbformat_minor: 5,
			metadata: { language_info: { name: "python" } },
			cells: [
				{
					id: "run-me",
					cell_type: "code",
					source: ["print('hello')"],
					metadata: {},
					execution_count: null,
					outputs: [],
				},
			],
		};
		await writeFile(path, JSON.stringify(original));
		const editor = new NotebookEditor(root);
		const snapshot = await editor.snapshot("sample.ipynb");
		const result = await editor.executeCell({
			path: "sample.ipynb",
			cell: { id: "run-me" },
			expectedDigest: snapshot.digest,
			adapter: {
				async *execute(input) {
					expect(input.language).toBe("python");
					yield { type: "stdout", text: "hello\n" } as const;
					yield {
						type: "display",
						data: { "text/plain": "result" },
					} as const;
				},
			},
		});
		expect(result.outputs).toEqual([
			{ output_type: "stream", name: "stdout", text: ["hello\n"] },
			{
				output_type: "display_data",
				data: { "text/plain": "result" },
				metadata: {},
			},
		]);
		expect(result.evidence.artifact).toContain(
			"notebook://sample.ipynb#cell=run-me",
		);

		const next = await editor.snapshot("sample.ipynb");
		await expect(
			editor.executeCell({
				path: "sample.ipynb",
				cell: { id: "run-me" },
				expectedDigest: next.digest,
				adapter: {
					async *execute() {
						await writeFile(
							path,
							`${JSON.stringify({ ...original, metadata: { changed: true } })}\n`,
						);
						yield { type: "stdout", text: "late" } as const;
					},
				},
			}),
		).rejects.toThrow("stale");
		expect(JSON.parse(await readFile(path, "utf8")).metadata).toEqual({
			changed: true,
		});
	});
});
