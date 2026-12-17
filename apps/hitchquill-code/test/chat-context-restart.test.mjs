import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fakeVscode, loadContextModule } from "./context-harness.mjs";

globalThis.__hitchquillContextTestVscode = fakeVscode();
globalThis.__hitchquillContextTestDocuments = {
	documentKind: (path) =>
		/\.pdf$/i.test(path) ? "pdf" : /\.docx$/i.test(path) ? "docx" : undefined,
	extractDocumentUnits: async (_bytes, kind) => ({
		unit: kind === "pdf" ? "pages" : "sections",
		units: [
			{
				number: 1,
				text: kind === "pdf" ? "PDF attachment text" : "DOCX attachment text",
			},
		],
	}),
};
const { ContextCollector, setAttachmentSidecarRoot } =
	await loadContextModule();
setAttachmentSidecarRoot(await mkdtemp(join(tmpdir(), "hitchquill-sidecars-")));

function attachedChat(metadata = {}) {
	return {
		id: "chat:source:attachment",
		kind: "chat",
		label: "Chat · Source",
		content: "A summary from the source conversation",
		provenance: {
			path: "Source",
			source: "hitchquill-chat-attachment",
			reason: "chat-context-attached",
			freshness: new Date(0).toISOString(),
			contentHash: "saved-summary",
		},
		sensitivity: "normal",
		estimatedTokens: 10,
		score: 1,
		truncated: false,
		metadata: { sourceChatId: "source", persistedContent: true, ...metadata },
	};
}

test("attached chats survive a turn and reloading saved draft context", async () => {
	const daemon = {
		resolveContext() {
			throw new Error(
				"chat content must not be resolved through the repo index",
			);
		},
	};
	const first = new ContextCollector();
	first.pin(attachedChat(), "Source");
	assert.equal(first.attachments[0].metadata.pinned, true);
	assert.equal(
		(await first.resolve(daemon, "First turn", { skipAutomaticSearch: true }))
			.items.length,
		1,
	);
	assert.equal(first.attachments.length, 1);

	const restored = new ContextCollector(first.attachments);
	assert.equal(
		(
			await restored.resolve(daemon, "Second turn", {
				skipAutomaticSearch: true,
			})
		).items.length,
		1,
	);
	assert.equal(restored.attachments[0].metadata.sourceChatId, "source");

	// Older saved drafts had no pinned bit. They must be migrated on restore.
	const legacy = new ContextCollector([attachedChat()]);
	assert.equal(legacy.attachments[0].metadata.pinned, true);
	await legacy.resolve(daemon, "After upgrade", { skipAutomaticSearch: true });
	assert.equal(legacy.attachments.length, 1);
	first.dispose();
	restored.dispose();
	legacy.dispose();
});

test("picker-approved files attach from both file URIs and native drag paths", async () => {
	const path = new URL("../extension/package.json", import.meta.url).pathname;
	const collector = new ContextCollector();
	const result = await collector.addResourceUris(
		[path, `file://${path}`],
		true,
	);
	assert.deepEqual(
		{ added: result.added, warnings: result.warnings },
		{ added: 1, warnings: [] },
	);
	assert.equal(collector.attachments[0].metadata.resourceUri, `file://${path}`);
	collector.dispose();
});

test("large CSV files attach with their first page under an explicit header", async () => {
	const dir = await mkdtemp(join(tmpdir(), "hitchquill-csv-"));
	const path = join(dir, "report.csv");
	const collector = new ContextCollector();
	try {
		await writeFile(path, `name,value\n${"alpha,123\n".repeat(40_000)}`);
		const attached = await collector.addResourceUris([path], true);
		assert.equal(attached.added, 1);
		assert.deepEqual(attached.warnings, []);
		const resolved = await collector.resolve({}, "Summarize this CSV", {
			skipAutomaticSearch: true,
		});
		assert.equal(resolved.items.length, 1);
		assert.equal(resolved.items[0].truncated, true);
		const [header, first, second] = resolved.items[0].content.split("\n");
		assert.match(
			header,
			/^\[Attached file .*report\.csv · showing lines 1–2,000 of 40,001 · .*sha256 [0-9a-f]{16} · read the rest with read_file using offset\/limit\]$/,
		);
		assert.equal(`${first}\n${second}`, "name,value\nalpha,123");
		assert.match(resolved.items[0].content, /offset 2001, limit 2000/);
		assert.doesNotMatch(resolved.items[0].content, /truncated by HitchQuill/);
	} finally {
		collector.dispose();
		await rm(dir, { recursive: true, force: true });
	}
});

test("PDF and DOCX files selected from disk reach document extraction", async () => {
	const dir = await mkdtemp(join(tmpdir(), "hitchquill-documents-"));
	const pdfPath = join(dir, "report.pdf");
	const docxPath = join(dir, "notes.docx");
	const collector = new ContextCollector();
	try {
		await writeFile(pdfPath, "%PDF-test");
		await writeFile(docxPath, "PK-test");
		const attached = await collector.addResourceUris([pdfPath, docxPath], true);
		assert.equal(attached.added, 2);
		assert.deepEqual(attached.warnings, []);
		const resolved = await collector.resolve({}, "Summarize these files", {
			skipAutomaticSearch: true,
		});
		assert.deepEqual(resolved.items.map((item) => item.content).sort(), [
			"[Page 1]\nPDF attachment text",
			"[Section 1]\nDOCX attachment text",
		]);
	} finally {
		collector.dispose();
		await rm(dir, { recursive: true, force: true });
	}
});

test("browser-dropped document bytes persist as extracted chat context", async () => {
	const collector = new ContextCollector();
	try {
		const attached = await collector.attachDocumentBytes(
			"report.pdf",
			Buffer.from("%PDF-test"),
		);
		assert.equal(attached.added, true);
		const resolved = await collector.resolve({}, "Read this report", {
			skipAutomaticSearch: true,
		});
		assert.equal(resolved.items[0].content, "[Page 1]\nPDF attachment text");
		assert.equal(resolved.items[0].metadata.persistedContent, true);
	} finally {
		collector.dispose();
	}
});
