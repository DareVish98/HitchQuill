import assert from "node:assert/strict";
import { copyFile, cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import JSZip from "jszip";

const require = createRequire(import.meta.url);

test("packaging includes PDF runtime files and excludes local chat data", async () => {
	const manifest = JSON.parse(
		await readFile(
			new URL("../extension/package.json", import.meta.url),
			"utf8",
		),
	);
	for (const path of [
		"out/pdf.mjs",
		"out/pdf.worker.mjs",
		"out/standard_fonts/**",
	])
		assert.ok(manifest.files.includes(path), `${path} is packaged`);
	assert.ok(manifest.files.includes("!media/.hitchquill/**"));
});

function samplePdf(text) {
	const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
	];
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

test("PDF and DOCX text is extracted for chat attachments", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hitchquill-document-test-"));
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
		await copyFile(
			require.resolve("pdfjs-dist/legacy/build/pdf.mjs"),
			join(directory, "pdf.mjs"),
		);
		await copyFile(
			require.resolve("pdfjs-dist/legacy/build/pdf.worker.mjs"),
			join(directory, "pdf.worker.mjs"),
		);
		await cp(
			join(
				dirname(
					dirname(dirname(require.resolve("pdfjs-dist/legacy/build/pdf.mjs"))),
				),
				"standard_fonts",
			),
			join(directory, "standard_fonts"),
			{ recursive: true },
		);
		const { documentKind, extractDocumentText } = require(outfile);
		assert.equal(documentKind("report.PDF"), "pdf");
		assert.equal(documentKind("notes.docx"), "docx");
		const pdf = await extractDocumentText(samplePdf("Hello PDF"), "pdf", 1_000);
		assert.match(pdf.text, /Hello PDF/);
		assert.equal(pdf.truncated, false);
		await assert.rejects(
			extractDocumentText(samplePdf(""), "pdf", 1_000),
			/no extractable text/,
		);

		const zip = new JSZip();
		zip.file(
			"word/document.xml",
			'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello DOCX &amp; HitchQuill</w:t></w:r></w:p></w:body></w:document>',
		);
		const docxBytes = await zip.generateAsync({ type: "uint8array" });
		const docx = await extractDocumentText(docxBytes, "docx", 1_000);
		assert.equal(docx.text, "Hello DOCX & HitchQuill");
		assert.equal(docx.truncated, false);
		const short = await extractDocumentText(docxBytes, "docx", 5);
		assert.equal(short.text, "Hello");
		assert.equal(short.truncated, true);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
