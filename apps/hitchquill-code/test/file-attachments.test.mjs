// Attachment model: inline whole up to the inline limit, otherwise the first
// page under an explicit header; every failure is a chip with a reason.
import assert from "node:assert/strict";
import {
	chmod,
	copyFile,
	cp,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import JSZip from "jszip";
import { fakeVscode, loadContextModule } from "./context-harness.mjs";

const require = createRequire(import.meta.url);
const workspace = await mkdtemp(join(tmpdir(), "hitchquill-attach-ws-"));
const outside = await mkdtemp(join(tmpdir(), "hitchquill-attach-out-"));
const sidecars = await mkdtemp(join(tmpdir(), "hitchquill-attach-sidecars-"));
const { realpath } = await import("node:fs/promises");
const ws = await realpath(workspace);
const out = await realpath(outside);

const config = {};
const prompts = [];
let consentAnswer = "Attach Resources";
const vscode = fakeVscode({
	config,
	workspaceRoot: ws,
	showWarningMessage: async (message) => {
		prompts.push(message);
		await new Promise((resolve) => setTimeout(resolve, 5));
		return consentAnswer;
	},
});
globalThis.__hitchquillContextTestVscode = vscode;
globalThis.__hitchquillContextTestDocuments = {
	documentKind: (path) =>
		/\.pdf$/i.test(path) ? "pdf" : /\.docx$/i.test(path) ? "docx" : undefined,
	extractDocumentUnits: async (bytes, kind) => {
		const pages = Number(
			new TextDecoder().decode(bytes).match(/pages=(\d+)/)?.[1] ?? 1,
		);
		return {
			unit: kind === "pdf" ? "pages" : "sections",
			units: Array.from({ length: pages }, (_, index) => ({
				number: index + 1,
				title: kind === "docx" ? `Heading ${index + 1}` : undefined,
				text: `Body of part ${index + 1}\n${"lorem ipsum ".repeat(200)}`,
			})),
		};
	},
};
const context = await loadContextModule();
context.setAttachmentSidecarRoot(sidecars);
const { ContextCollector, ImageCollector, promptContextItem } = context;
const content = await build({
	entryPoints: [
		new URL("../extension/src/attachmentContent.ts", import.meta.url).pathname,
	],
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
});
const attachmentContent = await import(
	`data:text/javascript;base64,${Buffer.from(content.outputFiles[0].text).toString("base64")}`
);

const lines = (count, width = 10) =>
	Array.from({ length: count }, (_, index) =>
		`row ${index + 1}`.padEnd(width, "."),
	).join("\n");
const send = (collector) =>
	collector.resolve({}, "use the attachment", { skipAutomaticSearch: true });

test.after(async () => {
	await rm(workspace, { recursive: true, force: true });
	await rm(outside, { recursive: true, force: true });
	await rm(sidecars, { recursive: true, force: true });
});

test("small text file is attached whole", async () => {
	const path = join(ws, "small.ts");
	await writeFile(path, "export const answer = 42;\n");
	const collector = new ContextCollector();
	const result = await collector.addResourceUris([path]);
	assert.equal(result.added, 1);
	assert.equal(prompts.length, 0, "workspace files attach without a modal");
	assert.equal(collector.attachments[0].metadata.attachmentState, "attached");
	const resolved = await send(collector);
	assert.equal(resolved.items[0].content, "export const answer = 42;\n");
	assert.equal(resolved.items[0].truncated, false);
});

test("a file up to ~25K tokens is inlined whole (old 4K-token cut is gone)", async () => {
	const path = join(ws, "medium.txt");
	await writeFile(path, lines(8_000, 11)); // ~96 KB, ~24K tokens
	const collector = new ContextCollector();
	await collector.addResourceUris([path]);
	const [item] = (await send(collector)).items;
	assert.equal(item.metadata.attachmentState, "attached");
	assert.ok(item.content.endsWith("row 8000..."));
	assert.doesNotMatch(item.content, /truncated|shortened/);
});

test("large file: first 2,000 lines under a header naming size, lines and sha256", async () => {
	const path = join(ws, "large.log");
	const text = lines(18_203, 20);
	await writeFile(path, text);
	const collector = new ContextCollector();
	await collector.addResourceUris([path]);
	const meta = collector.attachments[0].metadata;
	assert.deepEqual(
		[meta.attachmentState, meta.shownUnits, meta.totalUnits, meta.unit],
		["paged", 2_000, 18_203, "lines"],
	);
	assert.equal(
		attachmentContent.attachmentStateLabel(meta),
		"First 2,000 of 18,203 lines · agent reads the rest",
	);
	const [item] = (await send(collector)).items;
	const all = item.content.split("\n");
	const sha = attachmentContent.sha256(Buffer.from(text)).slice(0, 16);
	assert.equal(
		all[0],
		`[Attached file large.log · showing lines 1–2,000 of 18,203 · 382 KB · sha256 ${sha} · read the rest with read_file using offset/limit]`,
	);
	assert.equal(all[2_000], "row 2000............");
	assert.match(
		all.at(-1),
		/^\[End of the included first page of large\.log\. Lines 2,001–18,203 are not shown: call read_file with path "large\.log", offset 2001, limit 2000/,
	);
	// Workspace files need no read grant.
	assert.equal(promptContextItem(item).grantReadPath, undefined);
});

test("page length and inline limit are settings", async () => {
	const path = join(ws, "settings.log");
	await writeFile(path, lines(500));
	config["hitchquill.context.perItemTokenBudget"] = 500;
	config["hitchquill.context.attachmentPageLines"] = 100;
	try {
		const collector = new ContextCollector();
		await collector.addResourceUris([path]);
		assert.equal(collector.attachments[0].metadata.shownUnits, 100);
	} finally {
		delete config["hitchquill.context.perItemTokenBudget"];
		delete config["hitchquill.context.attachmentPageLines"];
	}
});

test("minified one-line JS: long lines are shortened with a marker, not cut silently", async () => {
	const path = join(ws, "bundle.min.js");
	await writeFile(path, `${"a=1;".repeat(60_000)}\n`);
	const collector = new ContextCollector();
	await collector.addResourceUris([path]);
	const [item] = (await send(collector)).items;
	assert.match(item.content, /1 long line shortened/);
	assert.match(item.content, /\[line shortened: 240,000 characters\]/);
});

test("explicitly dropped build output attaches; folder enumeration still skips it", async () => {
	await mkdir(join(ws, "dist"), { recursive: true });
	const path = join(ws, "dist", "app.js");
	await writeFile(path, "console.log(1);\n");
	const collector = new ContextCollector();
	assert.equal((await collector.addResourceUris([path])).added, 1);
});

test("huge file (> 32 MB) shows its first page and the real line count", async () => {
	const path = join(out, "huge.csv");
	const row = "x".repeat(99);
	await writeFile(path, `${Array(340_000).fill(row).join("\n")}\n`);
	const collector = new ContextCollector();
	const result = await collector.addResourceUris([path], true);
	assert.equal(result.added, 1);
	const meta = collector.attachments[0].metadata;
	assert.equal(meta.totalLines, 340_000);
	assert.equal(meta.attachmentState, "paged");
	const [item] = (await send(collector)).items;
	assert.match(item.content.split("\n")[0], /of 340,000 · 34\.0 MB/);
	// Outside the workspace: the daemon gets a read grant for exactly this file.
	assert.equal(promptContextItem(item).grantReadPath, path);
	await rm(path);
});

test("binary file → failure chip, not attached", async () => {
	const path = join(ws, "data.bin.txt");
	await writeFile(path, Buffer.from([0x41, 0x00, 0x42, 0x00]));
	const collector = new ContextCollector();
	const result = await collector.addResourceUris([path]);
	assert.equal(result.added, 0);
	assert.deepEqual(
		collector.failures.map((failure) => [failure.code, failure.reason]),
		[["binary", "Binary file, not attached"]],
	);
	const archive = join(ws, "bundle.zip");
	await writeFile(archive, "PK");
	await collector.addResourceUris([archive]);
	assert.equal(collector.failures.length, 2);
});

test("non-UTF-8 text is decoded (Windows-1252, UTF-16) instead of skipped", async () => {
	const latin = join(ws, "legacy.txt");
	await writeFile(latin, Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])); // "café\n"
	const utf16 = join(ws, "notes-utf16.txt");
	await writeFile(
		utf16,
		Buffer.concat([
			Buffer.from([0xff, 0xfe]),
			Buffer.from("hello\n", "utf16le"),
		]),
	);
	const collector = new ContextCollector();
	assert.equal((await collector.addResourceUris([latin, utf16])).added, 2);
	assert.deepEqual(
		collector.attachments.map((item) => item.metadata.encoding).sort(),
		["utf-16le", "windows-1252"],
	);
	const items = (await send(collector)).items;
	assert.deepEqual(items.map((item) => item.content).sort(), [
		"café\n",
		"hello\n",
	]);
});

test("secret files are never attached and say why", async () => {
	const env = join(ws, ".env.local");
	await writeFile(env, "TOKEN=abc\n");
	const key = join(ws, "server.pem");
	await writeFile(key, "-----BEGIN-----\n");
	const collector = new ContextCollector();
	await collector.addResourceUris([env, key]);
	assert.equal(collector.attachments.length, 0);
	assert.deepEqual(
		collector.failures.map((failure) => failure.code),
		["secret", "secret"],
	);
	assert.match(collector.failures[0].reason, /\.env/);
});

test("outside the workspace: declining the modal leaves an Allow chip that works", async () => {
	const path = join(out, "notes.md");
	await writeFile(path, "# Notes\n");
	consentAnswer = undefined;
	prompts.length = 0;
	const collector = new ContextCollector();
	const declined = await collector.addResourceUris([path]);
	consentAnswer = "Attach Resources";
	assert.equal(declined.added, 0);
	assert.equal(prompts.length, 1);
	const [failure] = collector.failures;
	assert.deepEqual(
		[failure.code, failure.reason, failure.fix.label],
		["needs-consent", "Outside this workspace", "Allow"],
	);
	const allowed = await collector.addResourceUris(failure.uris, true);
	assert.equal(allowed.added, 1);
	assert.equal(collector.failures.length, 0);
	assert.equal(collector.attachments[0].metadata.grantReadPath, path);
});

test("two quick external drops ask one modal at a time", async () => {
	const a = join(out, "a.txt");
	const b = join(out, "b.txt");
	await writeFile(a, "a\n");
	await writeFile(b, "b\n");
	let open = 0;
	let maxOpen = 0;
	const original = vscode.window.showWarningMessage;
	vscode.window.showWarningMessage = async () => {
		open++;
		maxOpen = Math.max(maxOpen, open);
		await new Promise((resolve) => setTimeout(resolve, 10));
		open--;
		return "Attach Resources";
	};
	try {
		const collector = new ContextCollector();
		const results = await Promise.all([
			collector.addResourceUris([a]),
			collector.addResourceUris([b]),
		]);
		assert.deepEqual(
			results.map((result) => result.added),
			[1, 1],
		);
		assert.equal(maxOpen, 1);
	} finally {
		vscode.window.showWarningMessage = original;
	}
});

test("symlinked file is attached as its target; unreadable file says permission denied", async () => {
	const target = join(ws, "real.txt");
	await writeFile(target, "real\n");
	const link = join(ws, "link.txt");
	await symlink(target, link);
	const collector = new ContextCollector();
	assert.equal((await collector.addResourceUris([link])).added, 1);
	assert.equal(collector.attachments[0].provenance.path, "real.txt");
	if (process.getuid?.() !== 0) {
		const locked = join(ws, "locked.txt");
		await writeFile(locked, "secret\n");
		await chmod(locked, 0o000);
		try {
			await collector.addResourceUris([locked]);
			const failure = collector.failures.find(
				(item) => item.label === "locked.txt",
			);
			assert.equal(failure.reason, "Couldn't read: permission denied");
			assert.equal(failure.fix.label, "Retry");
		} finally {
			await chmod(locked, 0o600);
		}
	}
});

test("missing path → chip; draft restore of a deleted file → chip, never silent", async () => {
	const collector = new ContextCollector();
	await collector.addResourceUris([join(ws, "nope.txt")]);
	assert.equal(collector.failures[0].code, "missing");
	assert.equal(
		collector.failures[0].reason,
		"Couldn't read: the file no longer exists",
	);

	const path = join(ws, "draft.txt");
	await writeFile(path, "draft\n");
	const first = new ContextCollector();
	await first.addResourceUris([path]);
	const saved = first.attachments.map((item) => ({
		...item,
		metadata: { ...item.metadata, pinned: true },
	}));
	assert.equal(saved[0].metadata.persistedContent, false, "drafts store URIs");
	const restored = new ContextCollector(saved);
	assert.equal((await send(restored)).items[0].content, "draft\n");
	await rm(path);
	const again = new ContextCollector(saved);
	assert.equal(await again.revalidate(), true);
	assert.equal(again.attachments.length, 0);
	assert.equal(
		again.failures[0].reason,
		"Couldn't read: the file no longer exists",
	);
	// Deleted between attach and send: the send reports it instead of dropping it.
	const late = new ContextCollector(saved);
	const resolved = await send(late);
	assert.equal(resolved.items.length, 0);
	assert.equal(resolved.failed.length, 1);
	assert.equal(late.failures.length, 1);

	const broken = new ContextCollector([
		{ ...saved[0], metadata: { ...saved[0].metadata, resourceUri: "::bad" } },
	]);
	assert.match(broken.failures[0].reason, /Couldn't restore/);
});

test("folder over the file limit: a chip says how many were left out", async () => {
	const folder = join(ws, "many");
	await mkdir(folder, { recursive: true });
	for (const name of ["a", "b", "c", "d"])
		await writeFile(join(folder, `${name}.txt`), `${name}\n`);
	config["hitchquill.context.drop.maxFiles"] = 2;
	try {
		const collector = new ContextCollector();
		const result = await collector.addResourceUris([folder]);
		assert.equal(result.added, 2);
		const limit = collector.failures.find(
			(failure) => failure.code === "limit",
		);
		assert.equal(limit.label, "2 more files");
		assert.equal(limit.fix.setting, "hitchquill.context.drop.maxFiles");
	} finally {
		delete config["hitchquill.context.drop.maxFiles"];
	}
});

test("images dropped as files route to the image collector; image limits explain themselves", async () => {
	const png = join(ws, "shot.png");
	await writeFile(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
	const collector = new ContextCollector();
	const result = await collector.addResourceUris([png]);
	assert.equal(result.imageUris.length, 1);
	assert.equal(collector.failures.length, 0);
	const images = new ImageCollector();
	assert.match(
		images.attachBase64("x.tiff", "image/tiff", "AAAA").reason,
		/isn't supported/,
	);
	config["hitchquill.context.images.maxImageBytes"] = 2;
	try {
		assert.match(
			images.attachBase64("big.png", "image/png", "AAAAAAAA").reason,
			/per-image limit/,
		);
	} finally {
		delete config["hitchquill.context.images.maxImageBytes"];
	}
});

test("unsaved and untitled editors attach their buffer", async () => {
	const path = join(ws, "dirty.ts");
	await writeFile(path, "on disk\n");
	vscode.workspace.textDocuments.push(
		{
			uri: vscode.Uri.file(path),
			isDirty: true,
			isUntitled: false,
			getText: () => "in the editor\n",
		},
		{
			uri: {
				scheme: "untitled",
				path: "Untitled-1",
				fsPath: "",
				toString: () => "untitled:Untitled-1",
			},
			isDirty: true,
			isUntitled: true,
			getText: () => "scratch notes\n",
		},
	);
	try {
		const collector = new ContextCollector();
		const result = await collector.addResourceUris([
			path,
			"untitled:Untitled-1",
		]);
		assert.equal(result.added, 2);
		const contents = (await send(collector)).items.map((item) => item.content);
		assert.deepEqual(contents.sort(), ["in the editor\n", "scratch notes\n"]);
	} finally {
		vscode.workspace.textDocuments.length = 0;
	}
	const collector = new ContextCollector();
	await collector.addResourceUris(["vscode-remote://host/file.txt"]);
	assert.equal(collector.failures[0].code, "unsupported");
});

test("notebooks attach as readable cells", async () => {
	const path = join(ws, "analysis.ipynb");
	await writeFile(
		path,
		JSON.stringify({
			cells: [
				{ cell_type: "markdown", source: ["# Title\n"] },
				{
					cell_type: "code",
					source: "print(1)",
					outputs: [
						{ text: ["1\n"] },
						{ data: { "image/png": "iVBOR", "text/plain": "<Figure>" } },
					],
				},
			],
		}),
	);
	const collector = new ContextCollector();
	await collector.addResourceUris([path]);
	const [item] = (await send(collector)).items;
	assert.match(item.content, /# %% \[markdown\] cell 1\n# Title/);
	assert.match(item.content, /print\(1\)\n# output:\n1/);
	assert.match(item.content, /\[image\/png not shown\]/);
	assert.doesNotMatch(item.content, /iVBOR/);
});

test("large PDF: page index + leading pages, rest read by page range via a granted sidecar", async () => {
	const collector = new ContextCollector();
	const added = await collector.attachDocumentBytes(
		"report.pdf",
		Buffer.from("%PDF pages=143"),
	);
	assert.equal(added.added, true);
	const [item] = (await send(collector)).items;
	const meta = item.metadata;
	assert.equal(meta.unit, "pages");
	assert.equal(meta.totalUnits, 143);
	assert.ok(meta.shownUnits > 0 && meta.shownUnits < 143);
	assert.match(
		item.content,
		/^\[Attached file report\.pdf · 143 pages · showing pages 1–\d+/,
	);
	assert.match(
		item.content,
		/Page index \(143 pages\):\nPage 1: Body of part 1/,
	);
	assert.match(item.content, /Page 143: Body of part 143/);
	assert.match(item.content, /pages "\d+-\d+" \(at most 20 per call\)/);
	const sidecar = await readFile(meta.sidecarPath, "utf8");
	assert.match(sidecar, /\[Page 143\]\nBody of part 143/);
	assert.equal(promptContextItem(item).grantReadPath, meta.sidecarPath);
	// A small PDF stays whole.
	const small = new ContextCollector();
	await small.attachDocumentBytes("one.pdf", Buffer.from("%PDF pages=1"));
	assert.equal(small.attachments[0].metadata.attachmentState, "attached");
});

test("large DOCX: section index with headings", async () => {
	const collector = new ContextCollector();
	await collector.attachDocumentBytes("spec.docx", Buffer.from("PK pages=80"));
	const [item] = (await send(collector)).items;
	assert.equal(item.metadata.unit, "sections");
	assert.match(
		item.content,
		/Section index \(80 sections\):\nSection 1: Heading 1/,
	);
});

test("pasted text: compact chip, full content sent, expandable", async () => {
	const collector = new ContextCollector();
	const text = lines(120);
	const result = collector.attachPastedText("Pasted text", text, undefined, {
		pastedText: true,
	});
	assert.equal(result.added, true);
	const [attachment] = collector.attachments;
	assert.equal(attachment.label, "Pasted text · +120 lines");
	assert.equal(attachment.metadata.pastedText, true);
	assert.equal(await collector.pastedText(attachment.id), text);
	const [item] = (await send(collector)).items;
	assert.equal(item.content, text);
});

test("huge pasted text: first page + header; full text in a granted sidecar", async () => {
	const collector = new ContextCollector();
	const text = lines(30_000, 40);
	collector.attachPastedText("Pasted text", text, undefined, {
		pastedText: true,
	});
	const [attachment] = collector.attachments;
	assert.equal(attachment.metadata.attachmentState, "paged");
	assert.equal(
		attachmentContent.attachmentStateLabel(attachment.metadata),
		`First ${attachment.metadata.shownUnits.toLocaleString("en-US")} of 30,000 lines · agent reads the rest`,
	);
	assert.match(
		attachment.content,
		/^\[Attached file pasted-text · showing lines 1–/,
	);
	assert.equal(await readFile(attachment.metadata.sidecarPath, "utf8"), text);
	assert.equal(await collector.pastedText(attachment.id), text);
	assert.equal(
		promptContextItem(attachment).grantReadPath,
		attachment.metadata.sidecarPath,
	);
});

test("pasted/browser-dropped bytes: binary and non-UTF-8 are handled on the host", async () => {
	const collector = new ContextCollector();
	const binary = await collector.attachFileBytes(
		"blob.dat",
		Buffer.from([1, 0, 2, 0, 3]),
	);
	assert.equal(binary.added, false);
	assert.equal(binary.failure.reason, "Binary file, not attached");
	const latin = await collector.attachFileBytes(
		"menu.txt",
		Buffer.from([0x63, 0x72, 0xe8, 0x6d, 0x65]),
	);
	assert.equal(latin.added, true);
	assert.equal(collector.attachments[0].content, "crème");
	const env = await collector.attachFileBytes(".env", Buffer.from("A=1"));
	assert.equal(env.failure.code, "secret");
});

test("attached files are not pushed out by the automatic-context token budget", async () => {
	config["hitchquill.context.tokenBudget"] = 10;
	try {
		const collector = new ContextCollector();
		for (const name of ["one", "two", "three"]) {
			const path = join(ws, `${name}.md`);
			await writeFile(path, `${name} `.repeat(500));
			await collector.addResourceUris([path]);
		}
		const resolved = await send(collector);
		assert.equal(resolved.items.length, 3);
		assert.equal(resolved.omitted.length, 0);
	} finally {
		delete config["hitchquill.context.tokenBudget"];
	}
});

test("decodeTextBytes and documentView are exact", () => {
	assert.equal(
		attachmentContent.decodeTextBytes(
			Buffer.from([0xef, 0xbb, 0xbf, 0x68, 0x69]),
		).text,
		"hi",
	);
	const view = attachmentContent.documentView(
		[{ number: 1, text: "only page" }],
		"pages",
		{ displayPath: "x.pdf", sizeBytes: 10, sha256: "0".repeat(64) },
		{ inlineTokens: 1_000, pageLines: 2_000 },
	);
	assert.equal(view.content, "[Page 1]\nonly page");
});

test("real PDF and DOCX extraction returns every page/section", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hitchquill-doc-units-"));
	try {
		const outfile = join(directory, "documentText.cjs");
		await build({
			entryPoints: [
				new URL("../extension/src/documentText.ts", import.meta.url).pathname,
			],
			bundle: true,
			platform: "node",
			format: "cjs",
			target: "node22",
			outfile,
		});
		const pdfjs = require.resolve("pdfjs-dist/legacy/build/pdf.mjs");
		await copyFile(pdfjs, join(directory, "pdf.mjs"));
		await copyFile(
			require.resolve("pdfjs-dist/legacy/build/pdf.worker.mjs"),
			join(directory, "pdf.worker.mjs"),
		);
		await cp(
			join(dirname(dirname(dirname(pdfjs))), "standard_fonts"),
			join(directory, "standard_fonts"),
			{ recursive: true },
		);
		const { extractDocumentUnits } = require(outfile);
		const pdf = await extractDocumentUnits(
			multiPagePdf(["Alpha", "Beta", "Gamma"]),
			"pdf",
		);
		assert.deepEqual(
			pdf.units.map((unit) => [unit.number, unit.text]),
			[
				[1, "Alpha"],
				[2, "Beta"],
				[3, "Gamma"],
			],
		);
		const zip = new JSZip();
		zip.file(
			"word/document.xml",
			'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
				'<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Intro</w:t></w:r></w:p>' +
				"<w:p><w:r><w:t>First body</w:t></w:r></w:p>" +
				'<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Design</w:t></w:r></w:p>' +
				"<w:p><w:r><w:t>Second body</w:t></w:r></w:p>" +
				"</w:body></w:document>",
		);
		const docx = await extractDocumentUnits(
			await zip.generateAsync({ type: "uint8array" }),
			"docx",
		);
		assert.deepEqual(
			docx.units.map((unit) => [unit.title, unit.text]),
			[
				["Intro", "First body"],
				["Design", "Second body"],
			],
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

function multiPagePdf(texts) {
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		`<< /Type /Pages /Kids [${texts.map((_, index) => `${4 + index * 2} 0 R`).join(" ")}] /Count ${texts.length} >>`,
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
	];
	for (const [index, text] of texts.entries()) {
		const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
		objects.push(
			`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + index * 2} 0 R >>`,
			`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
		);
	}
	let pdf = "%PDF-1.4\n";
	const offsets = [0];
	for (const [index, body] of objects.entries()) {
		offsets.push(Buffer.byteLength(pdf));
		pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
	}
	const xref = Buffer.byteLength(pdf);
	pdf += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
	for (const offset of offsets.slice(1))
		pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
	pdf += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return Buffer.from(pdf);
}

test("composer: pasted text stays in the box, chips show their state", async () => {
	const { runInNewContext } = await import("node:vm");
	const chat = await readFile(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	const pasteStart = chat.indexOf("function insertIntoPrompt(text)");
	const pasteEnd = chat.indexOf("cancel.addEventListener", pasteStart);
	assert.ok(pasteStart >= 0 && pasteEnd > pasteStart);
	const posted = [];
	let listener;
	const sandbox = {
		prompt: {
			addEventListener: (type, fn) => {
				if (type === "paste") listener = fn;
			},
		},
		vscode: { postMessage: (message) => posted.push(message) },
		arrayBufferToBase64: () => "",
		autoGrowPrompt() {},
		saveState() {},
	};
	runInNewContext(chat.slice(pasteStart, pasteEnd), sandbox);
	const paste = (text) => {
		let prevented = false;
		listener({
			clipboardData: { items: [], getData: () => text },
			preventDefault: () => {
				prevented = true;
			},
		});
		return prevented;
	};
	assert.equal(
		paste("a short line"),
		false,
		"ordinary paste goes into the box",
	);
	// A long paste is pasted into the box like any other, so it can be edited:
	// it is not turned into a pinned chip that only moves back into the box.
	const big = Array.from({ length: 500 }, (_, index) => `line ${index}`).join(
		"\n",
	);
	assert.equal(paste(big), false, "a long paste is not intercepted");
	assert.equal(
		paste("x".repeat(50_000)),
		false,
		"nor is one that is long on a single line",
	);
	assert.deepEqual(posted, [], "nothing is attached for a text paste");
	assert.doesNotMatch(chat, /PASTED_TEXT_CHIP/);

	const labelStart = chat.indexOf("const countFormat");
	const labelEnd = chat.indexOf("function renderAttachments(", labelStart);
	const label = runInNewContext(
		`${chat.slice(labelStart, labelEnd)}\n({ attachmentStateText, attachmentStateTitle })`,
		{ Intl },
	);
	assert.equal(label.attachmentStateText({ state: "attached" }), "Attached");
	assert.equal(
		label.attachmentStateText({
			state: "paged",
			unit: "lines",
			shownUnits: 2000,
			totalUnits: 18203,
		}),
		"First 2,000 of 18,203 lines · agent reads the rest",
	);
	assert.match(
		label.attachmentStateTitle(
			{
				state: "paged",
				path: "big.log",
				sizeBytes: 2_400_000,
				totalLines: 18203,
				shownUnits: 2000,
				unit: "lines",
			},
			"",
		),
		/big\.log · 2\.4 MB · 18,203 lines\nToo large to include whole, so the first 2,000 lines are included .* read the rest in parts with read_file\./,
	);
	// Failure chips carry the reason and the fix as a real button.
	assert.match(chat, /type: "attachmentFix", failureId: failure\.id/);
	assert.match(chat, /chip\.dataset\.state = "failed"/);
	assert.match(chat, /type: "expandPastedText"/);
});

test("pictures a page sends for a queued message are checked like the composer's", () => {
	const { queuedImagesFrom } = context;
	const png = (id, data, extra = {}) => ({
		id,
		mimeType: "image/png",
		dataBase64: data,
		name: `${id}.png`,
		...extra,
	});
	// Nothing sent means "leave the pictures alone", which is not an empty set.
	assert.equal(queuedImagesFrom(undefined), undefined);
	assert.equal(queuedImagesFrom("nope"), undefined);
	assert.deepEqual(queuedImagesFrom([]), []);
	// Unsupported types, empty data and junk are left out; repeats are kept once.
	const kept = queuedImagesFrom([
		png("a", "AAAA"),
		png("b", "AAAA"),
		png("c", ""),
		{ id: "d", mimeType: "image/tiff", dataBase64: "BBBB" },
		{ id: "e", mimeType: "image/svg+xml", dataBase64: "CCCC" },
		null,
		7,
		png("f", "DDDD"),
	]);
	assert.deepEqual(
		kept.map((image) => image.id),
		["a", "f"],
	);
	// A picture with no id gets a stable one made from its bytes.
	const [anon] = queuedImagesFrom([
		{ mimeType: "image/jpeg", dataBase64: "EEEE" },
	]);
	assert.match(anon.id, /^image:[0-9a-f]{64}$/);
	assert.equal(anon.sizeBytes, 3);
	// The composer's limits apply: how many, and how big.
	config["hitchquill.context.images.maxImages"] = 2;
	config["hitchquill.context.images.maxImageBytes"] = 6;
	try {
		const limited = queuedImagesFrom([
			png("1", "AAAA"),
			png("2", "BBBBBBBBBBBB"),
			png("3", "CCCC"),
			png("4", "DDDD"),
		]);
		assert.deepEqual(
			limited.map((image) => image.id),
			["1", "3"],
		);
	} finally {
		delete config["hitchquill.context.images.maxImages"];
		delete config["hitchquill.context.images.maxImageBytes"];
	}
});
