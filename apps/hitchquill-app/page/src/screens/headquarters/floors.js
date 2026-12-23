// Orchestrations as floors of headquarters. The host lists each orchestration
// as a site of kind "crew"; the city no longer stands them at its edge as
// buildings of their own. Instead the cutaway ("Inside") gains a floor per
// running or recent orchestration, stacked on the tower, and every hover card
// says only what a glance needs: never an orchestration's prompt.

export const isOrchestration = (site) => site?.kind === "crew";

/** The most orchestration floors the cutaway draws. */
export const MAX_FLOORS = 6;

const esc = (value) =>
	String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** An orchestration's state in the words the person knows. */
export function crewState(site) {
	const status = String(site?.status ?? "");
	if (/needs you/i.test(status) || site?.state === "Waiting")
		return "Needs you";
	switch (site?.state) {
		case "Working":
			return "Running";
		case "Failed":
			return "Failed";
		case "Complete":
			return "Complete";
		case "Paused":
			return "Paused";
		case "Blocked":
			return "Blocked";
	}
	return "Idle";
}

/** "3 of 5 steps", from the steps it has finished. */
export function crewSteps(site) {
	const steps = site?.children ?? [];
	if (!steps.length) return "No steps yet";
	const done = steps.filter((step) => step.state === "Complete").length;
	return `${done} of ${steps.length} ${steps.length === 1 ? "step" : "steps"}`;
}

/** A line under a site's name: an orchestration's step count, never its
 * prompt; anything else keeps its own line. */
export function siteLine(site) {
	if (isOrchestration(site)) return crewSteps(site);
	return String(site?.job ?? "");
}

/** The hover card's markup: a one-line title, the state, and one short line
 * (step progress for an orchestration). CSS caps its size and clamps the
 * line at two lines. */
export function hoverCard(site) {
	if (!site) return "";
	const state = isOrchestration(site) ? crewState(site) : (site.state ?? "");
	const line = siteLine(site);
	return `<strong class="tip-title">${esc(site.name)}</strong><span class="tip-state">${esc(state)}</span>${line ? `<span class="tip-line">${esc(line)}</span>` : ""}`;
}

/** The city's buildings without orchestrations, packed onto the plots they
 * leave free in the order they stood. */
export function withoutOrchestrations(sites) {
	return sites
		.filter((site) => !isOrchestration(site))
		.map((site, index) => [site, index])
		.sort(([a, i], [b, j]) => (a.plot ?? i) - (b.plot ?? j) || i - j)
		.map(([site], plot) => ({ ...site, plot }));
}

const RANK = { Waiting: 0, Working: 1, Failed: 2, Blocked: 3, Paused: 4 };

/** The orchestrations that get a floor: running and waiting first, then the
 * most recent (the host lists newest first), at most `limit`. */
export function crewFloors(sites, limit = MAX_FLOORS) {
	return sites
		.filter(isOrchestration)
		.map((site, index) => [site, index])
		.sort(
			([a, i], [b, j]) => (RANK[a.state] ?? 9) - (RANK[b.state] ?? 9) || i - j,
		)
		.slice(0, limit)
		.map(([site]) => site);
}

const TONE = {
	Running: "#74d6ad",
	"Needs you": "#ff8256",
	Failed: "#ea3f47",
	Complete: "#82b9ff",
	Paused: "#c4c1b9",
	Blocked: "#efb361",
	Idle: "#9aa3ad",
};
const STEP_TONE = {
	Working: "#74d6ad",
	Waiting: "#ff8256",
	Failed: "#ea3f47",
	Complete: "#82b9ff",
	Blocked: "#efb361",
};

/** A title cut to fit its sign, with an ellipsis. */
export function fitTitle(text, max = 44) {
	const clean = String(text ?? "")
		.replace(/\s+/g, " ")
		.trim();
	return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

const FLOOR = 125;
const ROOF = 56;

/** One orchestration's floor, at the top of its 125-unit storey. */
function floorArt(site, y, chosen) {
	const state = crewState(site);
	const tone = TONE[state] ?? TONE.Idle;
	const steps = (site.children ?? []).slice(0, 18);
	const dots = steps
		.map(
			(step, i) =>
				`<rect x="${52 + i * 26}" y="70" width="20" height="12" rx="3" fill="${STEP_TONE[step.state] ?? "#454b55"}"/>`,
		)
		.join("");
	const sel = chosen === site.id;
	return `<g transform="translate(0 ${y})"><rect x="23" y="-7" width="534" height="112" fill="#282e35"/><path d="M556-7l45-22v111l-45 23Z" fill="#4a4d50"/><g class="office crew" role="button" tabindex="0" data-crew="${esc(site.id)}" aria-label="${esc(`${site.name}: ${state}, ${crewSteps(site)}`)}"><rect x="26" y="-5" width="530" height="108" fill="${sel ? "#3a3f47" : "#1f262e"}"/><rect x="26" y="-5" width="530" height="108" fill="${tone}" opacity="${sel ? 0.18 : 0.06}"/><rect x="40" y="9" width="500" height="28" rx="4" fill="#11161b"/><rect x="48" y="16" width="4" height="14" rx="1" fill="${tone}"/><text x="60" y="28" font-size="14" font-weight="600" fill="#f7f4ea">${esc(fitTitle(site.name))}</text><text x="40" y="58" font-size="12.5" font-weight="700" fill="${tone}">${esc(state.toUpperCase())}</text><text x="540" y="58" font-size="12" text-anchor="end" fill="#c9d0d5">${esc(crewSteps(site))}</text>${dots}<rect x="24" y="-5" width="532" height="108" fill="transparent" class="rim" stroke="${sel ? tone : "transparent"}" stroke-width="2.5"/></g><rect x="21" y="104" width="537" height="7" fill="#c9c8bf"/><rect x="21" y="-6" width="6" height="111" fill="#f3eadb"/><rect x="552" y="-6" width="6" height="111" fill="#f3eadb"/></g>`;
}

/**
 * The cutaway with the orchestration floors on top: the interior art (its
 * roof cut off) set under a stack of floors with a roof of their own. With
 * no orchestration the interior comes back as it was.
 * @param {string} interiorSvg the shell's interior() markup
 * @param {number} lv the interior's level (model.inside)
 * @param {any[]} floors from crewFloors
 * @param {string} chosen the picked orchestration's id
 */
export function stackFloors(interiorSvg, lv, floors, chosen = "") {
	if (!floors.length) return interiorSvg;
	const open = interiorSvg.match(/^<svg\b[^>]*>/);
	const box = open?.[0].match(
		/viewBox="([-\d.]+) ([-\d.]+) ([\d.]+) ([\d.]+)"/,
	);
	if (!open || !box) return interiorSvg;
	const [, , vy, vw, vh] = box.map(Number);
	const storeys = [1, 2, 3, 4, 6][lv - 1] ?? 3;
	// The interior's roof sits above y = dy + 42; its top floor starts there.
	const cut = 125 * (3 - storeys) + 42;
	const lowerHeight = vy + vh - cut;
	const top = ROOF + floors.length * FLOOR;
	const roof = `<rect x="20" y="${ROOF - 14}" width="539" height="9" fill="#e6e3db"/><path d="M20 ${ROOF - 14}l43-20h539l-43 20Z" fill="#faf6ed"/><rect x="40" y="${ROOF - 32}" width="150" height="20" rx="4" fill="#11161b"/><text x="50" y="${ROOF - 18}" font-size="12" font-weight="700" fill="#b39afa">ORCHESTRATIONS</text>`;
	const stack = floors
		.map((site, i) => floorArt(site, ROOF + 7 + i * FLOOR, chosen))
		.join("");
	const lower = interiorSvg.slice(open[0].length).replace(/<\/svg>\s*$/, "");
	return `<svg class="insideArt" viewBox="0 0 ${vw} ${top + lowerHeight}" role="group" aria-label="Cutaway of headquarters with a floor per orchestration">${roof}${stack}<svg class="hq-lower" x="0" y="${top}" width="${vw}" height="${lowerHeight}" viewBox="0 ${cut} ${vw} ${lowerHeight}">${lower}</svg></svg>`;
}
