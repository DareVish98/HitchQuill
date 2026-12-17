import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const files = execFileSync("git", ["ls-files", "-z"], {
	encoding: "utf8",
	maxBuffer: 32 * 1024 * 1024,
})
	.split("\0")
	.filter(Boolean)
	.filter(
		(file) =>
			!file.startsWith("vendor/") &&
			!/\.(png|jpg|jpeg|gif|ico|woff2?|zip|gz|jar)$/i.test(file),
	);
const patterns = [
	{
		name: "private key",
		value: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
	},
	{ name: "Databricks PAT", value: /\bdapi[a-zA-Z0-9]{20,}\b/ },
	{ name: "OpenAI-style key", value: /\bsk-[a-zA-Z0-9_-]{20,}\b/ },
	{
		name: "Azure client secret assignment",
		value:
			/(?:CLIENT_SECRET|clientSecret)\s*[:=]\s*["'][A-Za-z0-9~._-]{24,}["']/,
	},
	{
		name: "JWT",
		value:
			/\beyJ[a-zA-Z0-9_-]{10,}\.eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\b/,
	},
];
const findings = [];
for (const file of files) {
	let content;
	try {
		content = readFileSync(file, "utf8");
	} catch {
		continue;
	}
	for (const pattern of patterns) {
		if (pattern.value.test(content)) findings.push(`${file}: ${pattern.name}`);
	}
}
if (findings.length) {
	process.stderr.write(
		`Potential committed secrets:\n${findings.join("\n")}\n`,
	);
	process.exitCode = 1;
} else {
	process.stdout.write(
		"No high-confidence secret patterns found in tracked source.\n",
	);
}
