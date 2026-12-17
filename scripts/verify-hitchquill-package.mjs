#!/usr/bin/env node
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

const target = process.argv[2];
if (!target) {
	throw new Error(
		"usage: verify-hitchquill-package.mjs <packaged application>",
	);
}

const appRoot = path.resolve(target);
const resources = appRoot.endsWith(".app")
	? path.join(appRoot, "Contents", "Resources", "app")
	: path.join(appRoot, "resources", "app");
const product = JSON.parse(
	await readFile(path.join(resources, "product.json"), "utf8"),
);
const extensionRoot = path.join(resources, "extensions", "hitchquill");
const manifest = JSON.parse(
	await readFile(path.join(extensionRoot, "package.json"), "utf8"),
);
const workbench = await readFile(
	path.join(resources, "out", "vs", "workbench", "workbench.desktop.main.js"),
	"utf8",
);

function requireContract(condition, message) {
	if (!condition)
		throw new Error(`HitchQuill package is incomplete: ${message}`);
}

async function requireNonempty(relative) {
	const file = path.join(extensionRoot, relative);
	const metadata = await stat(file);
	requireContract(metadata.isFile() && metadata.size > 0, relative);
}

requireContract(product.nameShort === "HitchQuill Code", "product identity");
requireContract(
	/^[0-9a-f]{40}$/i.test(product.commit ?? ""),
	"40-character source commit (required for packaged AMD modules such as xterm)",
);
requireContract(
	product.defaultChatAgent?.chatExtensionId === "hitchquill-dev.hitchquill",
	"default chat extension",
);
requireContract(
	`${manifest.publisher}.${manifest.name}` === "hitchquill-dev.hitchquill",
	"bundled extension identity",
);
requireContract(
	manifest.activationEvents?.includes("onStartupFinished"),
	"startup activation",
);
requireContract(
	manifest.contributes?.viewsContainers?.activitybar?.some(
		(container) => container.id === "hitchquill",
	),
	"HitchQuill Activity Bar container",
);
requireContract(
	workbench.includes('this._chatExtensionId === "hitchquill-dev.hitchquill"') &&
		workbench.includes(
			'identifier2.id.toLowerCase() === "hitchquill-dev.hitchquill"',
		),
	"compiled workbench extension enablement; rebuild the complete app",
);
await Promise.all([
	requireNonempty("out/extension.js"),
	requireNonempty("out/pdf.mjs"),
	requireNonempty("out/pdf.worker.mjs"),
	requireNonempty("out/standard_fonts/LiberationSans-Regular.ttf"),
	requireNonempty("daemon/hitchquill-agent.mjs"),
	requireNonempty("media/activity.svg"),
]);

console.log(`Verified HitchQuill extension and workbench in ${appRoot}`);
