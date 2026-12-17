#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import path from "node:path";

const [version, notesFile, ...files] = process.argv.slice(2);
for (const name of [
	"CI_API_V4_URL",
	"CI_PROJECT_ID",
	"CI_JOB_TOKEN",
	"CI_COMMIT_TAG",
]) {
	if (!process.env[name]) throw new Error(`${name} is required`);
}
if (!version || !notesFile || files.length === 0)
	throw new Error(
		"usage: create-gitlab-release.mjs <version> <notes-file> <asset...>",
	);
const packageBase = `${process.env.CI_API_V4_URL}/projects/${process.env.CI_PROJECT_ID}/packages/generic/hitchquill/${encodeURIComponent(version)}`;
const response = await fetch(
	`${process.env.CI_API_V4_URL}/projects/${process.env.CI_PROJECT_ID}/releases`,
	{
		method: "POST",
		headers: {
			"JOB-TOKEN": process.env.CI_JOB_TOKEN,
			"content-type": "application/json",
		},
		body: JSON.stringify({
			name: `HitchQuill ${version}`,
			tag_name: process.env.CI_COMMIT_TAG,
			description: await readFile(notesFile, "utf8"),
			assets: {
				links: files.sort().map((file) => ({
					name: path.basename(file),
					url: `${packageBase}/${encodeURIComponent(path.basename(file))}`,
					link_type: "package",
				})),
			},
		}),
	},
);
if (!response.ok)
	throw new Error(
		`GitLab release creation failed (${response.status}): ${await response.text()}`,
	);
