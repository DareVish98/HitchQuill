import { randomBytes } from "node:crypto";
import {
	AUTO_CATEGORY_LIMIT,
	AutoCategory,
	type AutoModelPreferences,
	type AutoModelTaskCategory,
	type AutoRoutingTestResult,
	defaultAutoCategoryDescriptions,
	defaultAutoModelPreferences,
	type WeightedModelFamily,
} from "@hitchquill/protocol";
import * as vscode from "vscode";
import {
	configuredAutoCategories,
	configuredAutoDescriptions,
} from "./autoCategories";
import {
	autoClassifierModel,
	autoSortWithModel,
	configuredAutoModelPreferences,
} from "./modelConfiguration";
import { trackPanel } from "./uiViews";

/** The four categories HitchQuill ships; the user words them and picks their
 * models but cannot delete them. */
export const DEFAULT_AUTO_CATEGORIES: ReadonlyArray<{
	id: AutoModelTaskCategory;
	name: string;
}> = [
	{ id: "planning", name: "Planning" },
	{ id: "exploration", name: "Exploration" },
	{ id: "implementation", name: "Implementation" },
	{ id: "documentation", name: "Documentation" },
];

/** One row of the dialog: a kind of work and its models as percents. */
export type AutoDialogCategory = {
	id: string;
	name: string;
	description: string;
	isDefault: boolean;
	models: Array<{ family: string; percent: number }>;
};

/** Weights as whole percents that add to 100 (largest share gets the rest). */
export function weightsToPercents(
	weights: ReadonlyArray<WeightedModelFamily>,
): Array<{ family: string; percent: number }> {
	const total = weights.reduce((sum, item) => sum + item.weight, 0);
	if (total <= 0) return [];
	const rows = weights.map((item) => ({
		family: item.family,
		percent: Math.floor((item.weight / total) * 100),
	}));
	const left = 100 - rows.reduce((sum, row) => sum + row.percent, 0);
	if (left > 0 && rows[0]) rows[0].percent += left;
	return rows;
}

/** What the dialog starts from: the saved settings as rows. */
export function dialogState(): {
	categories: AutoDialogCategory[];
	classifierModel: string;
	configured: boolean;
} {
	const preferences = configuredAutoModelPreferences();
	const descriptions = configuredAutoDescriptions();
	const defaults = DEFAULT_AUTO_CATEGORIES.map((entry) => ({
		id: entry.id,
		name: entry.name,
		description:
			descriptions[entry.id]?.trim() ||
			defaultAutoCategoryDescriptions[entry.id],
		isDefault: true,
		models: weightsToPercents(preferences[entry.id]),
	}));
	const own = configuredAutoCategories().map((item) => ({
		id: item.id,
		name: item.name,
		description: item.description,
		isDefault: false,
		models: weightsToPercents(item.preferences),
	}));
	return {
		categories: [...defaults, ...own],
		classifierModel: autoClassifierModel(),
		configured: autoSortWithModel(),
	};
}

/** Turns the dialog's rows back into the settings, or says what is wrong. The
 * dialog checks too; this is the check that counts. */
export function settingsFromDialog(
	rows: unknown,
	existing: AutoModelPreferences = configuredAutoModelPreferences(),
):
	| {
			ok: true;
			preferences: AutoModelPreferences;
			categories: AutoCategory[];
			descriptions: Record<string, string>;
	  }
	| { ok: false; error: string } {
	if (!Array.isArray(rows)) return { ok: false, error: "No categories sent." };
	if (rows.length > AUTO_CATEGORY_LIMIT)
		return {
			ok: false,
			error: `Auto can sort between ${AUTO_CATEGORY_LIMIT} categories at most.`,
		};
	// A model's own reasoning effort stays with it when it stays in the row.
	const effortOf = (
		family: string,
		before: ReadonlyArray<WeightedModelFamily> | undefined,
	) => before?.find((item) => item.family === family)?.reasoningEffort;
	const preferences = { ...existing } as AutoModelPreferences;
	const descriptions: Record<string, string> = {};
	const categories: AutoCategory[] = [];
	const seen = new Set<string>();
	const sentDefaults = new Set<string>();
	for (const raw of rows as Array<Record<string, unknown>>) {
		const name = String(raw.name ?? "").trim();
		const description = String(raw.description ?? "").trim();
		const models = Array.isArray(raw.models)
			? (raw.models as Array<{ family?: unknown; percent?: unknown }>)
			: [];
		if (!name || !description)
			return {
				ok: false,
				error: `${name || "A category"} needs a name and a description.`,
			};
		const key = name.toLowerCase();
		if (seen.has(key))
			return { ok: false, error: `Two categories are called ${name}.` };
		seen.add(key);
		const weights: WeightedModelFamily[] = models.map((model) => ({
			family: String(model.family ?? "").trim(),
			weight: Math.round(Number(model.percent)),
		}));
		const total = weights.reduce((sum, item) => sum + item.weight, 0);
		if (
			weights.length === 0 ||
			weights.some((item) => !item.family || !(item.weight >= 1)) ||
			total !== 100
		)
			return {
				ok: false,
				error: `${name}: the models' weights must each be at least 1% and add up to 100%.`,
			};
		const defaultEntry = DEFAULT_AUTO_CATEGORIES.find(
			(entry) => entry.id === raw.id,
		);
		if (defaultEntry) {
			sentDefaults.add(defaultEntry.id);
			const before = existing[defaultEntry.id];
			preferences[defaultEntry.id] = weights.map((item) => {
				const reasoningEffort = effortOf(item.family, before);
				return reasoningEffort ? { ...item, reasoningEffort } : item;
			});
			descriptions[defaultEntry.id] = description;
			continue;
		}
		const id =
			typeof raw.id === "string" && /^[a-z0-9][a-z0-9-]*$/.test(raw.id)
				? raw.id
				: name
						.toLowerCase()
						.replace(/[^a-z0-9]+/g, "-")
						.replace(/^-+|-+$/g, "")
						.slice(0, 40) || "custom";
		const parsed = AutoCategory.safeParse({
			id,
			name,
			description,
			preferences: weights,
		});
		if (!parsed.success)
			return {
				ok: false,
				error: `${name}: ${parsed.error.issues[0]?.message}`,
			};
		categories.push(parsed.data);
	}
	const missing = DEFAULT_AUTO_CATEGORIES.find(
		(entry) => !sentDefaults.has(entry.id),
	);
	if (missing)
		return {
			ok: false,
			error: `${missing.name} is a default and has to stay.`,
		};
	return { ok: true, preferences, categories, descriptions };
}

async function writeSettings(
	settings: Extract<ReturnType<typeof settingsFromDialog>, { ok: true }>,
	classifierModel: string,
): Promise<void> {
	const config = vscode.workspace.getConfiguration("hitchquill.autoModel");
	const global = vscode.ConfigurationTarget.Global;
	await config.update("preferences", settings.preferences, global);
	await config.update("categories", settings.categories, global);
	await config.update("descriptions", settings.descriptions, global);
	await config.update("classifierModel", classifierModel.trim(), global);
	await config.update("sortWithModel", true, global);
	// Auto must be the thing choosing, or none of this applies.
	await vscode.workspace
		.getConfiguration("hitchquill")
		.update("modelSelection", "auto", global);
}

async function resetSettings(): Promise<void> {
	const config = vscode.workspace.getConfiguration("hitchquill.autoModel");
	const global = vscode.ConfigurationTarget.Global;
	await config.update(
		"preferences",
		structuredClone(defaultAutoModelPreferences),
		global,
	);
	await config.update("categories", [], global);
	await config.update("descriptions", {}, global);
	await config.update("classifierModel", "", global);
	await config.update("sortWithModel", false, global);
}

type Deps = {
	listModels(): Promise<Array<{ id: string }>>;
	testAutoRouting(prompt: string): Promise<AutoRoutingTestResult>;
};

let panel: vscode.WebviewPanel | undefined;

/** Opens Configure Auto, or brings it forward. */
export function openConfigureAuto(deps: Deps): void {
	if (panel) {
		panel.reveal();
		return;
	}
	panel = vscode.window.createWebviewPanel(
		"hitchquill.configureAuto",
		"Configure Auto",
		vscode.ViewColumn.Active,
		{ enableScripts: true, retainContextWhenHidden: true },
	);
	const here = panel;
	// The agent's app_view tool lists it with the other dialogs.
	trackPanel(here, "dialog");
	here.onDidDispose(() => {
		panel = undefined;
	});
	const nonce = randomBytes(16).toString("base64");
	here.webview.html = configureAutoHtml(nonce);
	const send = async (): Promise<void> => {
		let models: string[] = [];
		try {
			models = (await deps.listModels()).map((model) => model.id);
		} catch {
			// The dialog still works with the models already in the rows.
		}
		void here.webview.postMessage({
			type: "state",
			limit: AUTO_CATEGORY_LIMIT,
			models,
			...dialogState(),
		});
	};
	here.webview.onDidReceiveMessage(
		async (message: {
			type?: string;
			prompt?: unknown;
			rows?: unknown;
			classifierModel?: unknown;
		}) => {
			if (message.type === "ready") await send();
			else if (message.type === "test") {
				try {
					const result = await deps.testAutoRouting(
						String(message.prompt ?? ""),
					);
					void here.webview.postMessage({ type: "testResult", result });
				} catch (error) {
					void here.webview.postMessage({
						type: "testError",
						error: error instanceof Error ? error.message : String(error),
					});
				}
			} else if (message.type === "save") {
				const settings = settingsFromDialog(message.rows);
				if (!settings.ok) {
					void here.webview.postMessage({
						type: "saveError",
						error: settings.error,
					});
					return;
				}
				await writeSettings(settings, String(message.classifierModel ?? ""));
				void here.webview.postMessage({ type: "saved" });
				await send();
			} else if (message.type === "reset") {
				await resetSettings();
				await send();
			}
		},
	);
}

function configureAutoHtml(nonce: string): string {
	return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
	body { margin: 0 auto; max-width: 720px; padding: 20px 24px 48px; color: var(--vscode-foreground); background: var(--vscode-editor-background); font: var(--vscode-font-size) var(--vscode-font-family); }
	h1 { font-size: 18px; margin: 0 0 4px; }
	p.lede { margin: 0 0 14px; color: var(--vscode-descriptionForeground); line-height: 1.5; }
	.banner { margin: 0 0 14px; padding: 8px 12px; border-radius: 6px; background: var(--vscode-editorWidget-background); border: 1px solid var(--vscode-panel-border); color: var(--vscode-descriptionForeground); }
	.sorter { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 10px 12px; border-radius: 6px; background: var(--vscode-editorWidget-background); margin-bottom: 8px; }
	.sorter small { display: block; color: var(--vscode-descriptionForeground); }
	select, input[type=text], input[type=number] { background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); border-radius: 4px; padding: 4px 6px; font: inherit; }
	button { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: 0; border-radius: 4px; padding: 5px 12px; font: inherit; cursor: pointer; }
	button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
	button:hover { filter: brightness(1.12); }
	button:disabled { opacity: .5; cursor: default; }
	.cat { padding: 14px 0; border-top: 1px solid var(--vscode-panel-border); }
	.cat-t { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
	.cat-t input.name { font-weight: 600; width: 220px; }
	.tag { font-size: 11px; padding: 1px 8px; border-radius: 999px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
	.cat-t .del { margin-left: auto; background: transparent; color: var(--vscode-descriptionForeground); }
	.cat input.desc { width: 100%; box-sizing: border-box; margin-bottom: 10px; }
	.bar { display: flex; height: 6px; border-radius: 3px; overflow: hidden; background: var(--vscode-editorWidget-background); margin-bottom: 8px; }
	.bar i { display: block; height: 100%; }
	.chips { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
	.chip { display: flex; align-items: center; gap: 6px; border: 1px solid var(--vscode-panel-border); border-radius: 6px; padding: 2px 4px 2px 8px; }
	.chip .dot { width: 8px; height: 8px; border-radius: 50%; }
	.chip input { width: 52px; text-align: right; }
	.chip button { background: transparent; color: var(--vscode-descriptionForeground); padding: 0 6px; }
	.err { color: var(--vscode-errorForeground); margin-top: 6px; font-size: 12px; }
	.row { display: flex; justify-content: space-between; align-items: center; padding: 10px 0; border-top: 1px solid var(--vscode-panel-border); color: var(--vscode-descriptionForeground); }
	.test { padding: 14px 12px; border-radius: 6px; background: var(--vscode-editorWidget-background); margin-top: 6px; }
	.test .r { display: flex; gap: 8px; margin-top: 8px; }
	.test input { flex: 1; }
	.res { margin-top: 10px; line-height: 1.6; color: var(--vscode-descriptionForeground); }
	.res strong { color: var(--vscode-foreground); }
	footer { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-top: 16px; }
	footer small { color: var(--vscode-descriptionForeground); max-width: 440px; line-height: 1.5; }
	#status { color: var(--vscode-descriptionForeground); }
</style></head>
<body>
<h1>Configure Auto</h1>
<p class="lede">Describe the kinds of work you do. A small model reads each request, picks the closest category, and Auto uses that category's models.</p>
<div class="banner" id="banner" hidden>Auto sorts by built-in rules right now. Save to start sorting with a model.</div>
<div class="sorter"><div>Sorting model<small>One short call per request, a fraction of a cent.</small></div><select id="classifier" aria-label="Sorting model"></select></div>
<div id="cats"></div>
<div class="row"><span id="count"></span><button id="addcat" type="button">+ Add category</button></div>
<div class="test"><strong>Try a request</strong>
	<div class="r"><input id="tin" type="text" placeholder="Turn this CSV into a pivot with monthly totals" aria-label="Sample request"><button id="try" type="button">Try it</button></div>
	<div class="res" id="res" aria-live="polite"></div></div>
<footer>
	<small>Applies to every chat on Auto. A chat set to a model by hand ignores this. If nothing fits, or the sorting model is unavailable, Auto uses its built-in rules. If a model is unavailable, Auto uses another in the row.</small>
	<div><span id="status"></span> <button id="reset" type="button">Reset to default</button> <button id="save" type="button" class="primary">Save</button></div>
</footer>
<script nonce="${nonce}">
	const vscode = acquireVsCodeApi();
	const COLORS = ["var(--vscode-charts-blue)", "var(--vscode-charts-green)", "var(--vscode-charts-orange)", "var(--vscode-charts-purple)", "var(--vscode-charts-red)", "var(--vscode-charts-yellow)"];
	let cats = [], models = [], limit = 10, classifierModel = "";
	const el = (id) => document.getElementById(id);
	const pretty = (id) => id.replace(/^(?:[a-z][a-z0-9_-]*?[_-](?=(?:claude|gpt|gemini|gemma|grok|glm|kimi|deepseek|llama|meta-llama|qwen|mistral|mixtral)(?:[-_.\\d]|$))|databricks-|global\\.anthropic\\.)/i, "").replace(/[-_]+/g, " ");
	const tot = (c) => c.models.reduce((n, m) => n + (Number(m.percent) || 0), 0);
	const colorOf = (family) => { let h = 0; for (const ch of family) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return COLORS[h % COLORS.length]; };
	function draw() {
		const wrap = el("cats"); wrap.textContent = "";
		cats.forEach((c, i) => {
			const t = tot(c);
			const box = document.createElement("div"); box.className = "cat";
			const head = document.createElement("div"); head.className = "cat-t";
			const name = document.createElement("input"); name.type = "text"; name.className = "name"; name.value = c.name; name.disabled = c.isDefault; name.setAttribute("aria-label", "Category name");
			name.oninput = () => { c.name = name.value; };
			head.append(name);
			if (c.isDefault) { const tag = document.createElement("span"); tag.className = "tag"; tag.textContent = "Default"; head.append(tag); }
			else { const del = document.createElement("button"); del.className = "del"; del.textContent = "Delete"; del.onclick = () => { cats.splice(i, 1); draw(); }; head.append(del); }
			const desc = document.createElement("input"); desc.type = "text"; desc.className = "desc"; desc.value = c.description; desc.placeholder = "What counts as this kind of work?"; desc.setAttribute("aria-label", "What counts as " + c.name);
			desc.oninput = () => { c.description = desc.value; };
			const bar = document.createElement("div"); bar.className = "bar";
			for (const m of c.models) { const seg = document.createElement("i"); seg.style.width = (t ? Math.round((m.percent || 0) / t * 100) : 0) + "%"; seg.style.background = colorOf(m.family); bar.append(seg); }
			const chips = document.createElement("div"); chips.className = "chips";
			c.models.forEach((m, j) => {
				const chip = document.createElement("div"); chip.className = "chip";
				const dot = document.createElement("span"); dot.className = "dot"; dot.style.background = colorOf(m.family);
				const label = document.createElement("span"); label.textContent = pretty(m.family);
				const pct = document.createElement("input"); pct.type = "number"; pct.min = "1"; pct.max = "100"; pct.step = "5"; pct.value = m.percent; pct.setAttribute("aria-label", pretty(m.family) + " weight for " + c.name);
				pct.onchange = () => { m.percent = Math.max(0, Math.min(100, Math.round(Number(pct.value) || 0))); draw(); };
				const pc = document.createElement("span"); pc.textContent = "%";
				const rm = document.createElement("button"); rm.textContent = "×"; rm.setAttribute("aria-label", "Remove " + pretty(m.family));
				rm.onclick = () => { if (c.models.length > 1) { c.models.splice(j, 1); if (c.models.length === 1) c.models[0].percent = 100; draw(); } };
				chip.append(dot, label, pct, pc, rm); chips.append(chip);
			});
			const free = models.filter((id) => !c.models.some((m) => m.family === id));
			if (free.length) {
				const add = document.createElement("select"); add.setAttribute("aria-label", "Add a model to " + c.name);
				const first = document.createElement("option"); first.value = ""; first.textContent = "+ Add model"; add.append(first);
				for (const id of free) { const o = document.createElement("option"); o.value = id; o.textContent = pretty(id); add.append(o); }
				add.onchange = () => { if (add.value) { c.models.push({ family: add.value, percent: Math.max(1, 100 - tot(c)) }); draw(); } };
				chips.append(add);
			}
			box.append(head, desc, bar, chips);
			if (t !== 100) { const err = document.createElement("div"); err.className = "err"; err.textContent = "Weights add up to " + t + "%. Make them 100% to save."; box.append(err); }
			wrap.append(box);
		});
		const own = cats.filter((c) => !c.isDefault).length;
		el("count").textContent = own + " of " + (limit - 4) + " custom categories";
		el("addcat").disabled = cats.length >= limit;
	}
	function fillClassifier() {
		const sel = el("classifier"); sel.textContent = "";
		const auto = document.createElement("option"); auto.value = ""; auto.textContent = "Cheapest small model (recommended)"; sel.append(auto);
		for (const id of models) { const o = document.createElement("option"); o.value = id; o.textContent = pretty(id); sel.append(o); }
		sel.value = classifierModel;
	}
	el("classifier").onchange = (e) => { classifierModel = e.target.value; };
	el("addcat").onclick = () => { if (cats.length >= limit) return; cats.push({ id: "", name: "New category", description: "", isDefault: false, models: [{ family: models.find((m) => /sonnet/i.test(m)) || models[0] || "claude-sonnet-5-5", percent: 100 }] }); draw(); const d = document.querySelectorAll("input.desc"); d[d.length - 1].focus(); };
	el("save").onclick = () => { el("status").textContent = ""; vscode.postMessage({ type: "save", rows: cats, classifierModel }); };
	el("reset").onclick = () => vscode.postMessage({ type: "reset" });
	el("try").onclick = () => { const q = el("tin").value.trim(); if (!q) return; el("res").textContent = "Sorting…"; vscode.postMessage({ type: "test", prompt: q }); };
	el("tin").addEventListener("keydown", (e) => { if (e.key === "Enter") el("try").click(); });
	window.addEventListener("message", ({ data }) => {
		if (data.type === "state") { cats = data.categories; models = data.models; limit = data.limit; classifierModel = data.classifierModel; el("banner").hidden = data.configured; fillClassifier(); draw(); }
		else if (data.type === "saved") { el("status").textContent = "Saved"; setTimeout(() => { el("status").textContent = ""; }, 1500); }
		else if (data.type === "saveError") { el("status").textContent = data.error; }
		else if (data.type === "testError") { el("res").textContent = "Couldn't try that: " + data.error; }
		else if (data.type === "testResult") {
			const r = data.result; const res = el("res"); res.textContent = "";
			const strong = document.createElement("strong"); strong.textContent = r.categoryName;
			const parts = r.models.map((m) => pretty(m.family) + " " + m.share + "%").join(", ");
			res.append(r.by === "model" ? "Sorted as " : "Fell back to the built-in rules: ", strong, parts ? " → " + parts : "", ".");
			if (r.runnerUp) res.append(" Close second: " + r.runnerUp + ".");
			if (r.by === "rules" && r.reason) res.append(" The sorting model could not answer: " + r.reason + ".");
		}
	});
	vscode.postMessage({ type: "ready" });
</script></body></html>`;
}
