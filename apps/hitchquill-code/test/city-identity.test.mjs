import assert from "node:assert/strict";
import test from "node:test";
import {
	cityKey,
	cityLook,
	cityName,
	cleanCityLook,
	dependenciesFrom,
	detectPurpose,
	isWorktreePath,
	learnFromChats,
	ownerOf,
	PERSONAL_CITY,
	paletteFor,
	placeIslands,
	providesFrom,
	readmeSummary,
	remoteKey,
	routesBetween,
} from "../extension/src/cityIdentity.ts";

test("clones, worktrees and branches of one repository share a city", () => {
	const keys = [
		"git@gitlab.example.com:platform/billing-api.git",
		"https://someone:secret@GitLab.example.com/platform/billing-api",
		"ssh://git@gitlab.example.com:22/platform/billing-api.git",
		"https://gitlab.example.com/platform/billing-api.git/",
	].map(remoteKey);
	assert.deepEqual(
		new Set(keys),
		new Set(["gitlab.example.com/platform/billing-api"]),
	);
	// No credentials ever survive into the key.
	assert.ok(keys.every((key) => !/secret|someone/.test(key)));
	assert.equal(remoteKey("/local/path/repo"), undefined);
	assert.equal(remoteKey("file:///tmp/repo"), undefined);

	const main = cityKey({
		root: "/w/billing-api",
		remote: "git@gitlab.example.com:platform/billing-api.git",
	});
	const worktree = cityKey({
		root: "/w/billing-api/.hitchquill/worktrees/fix",
		remote: "https://gitlab.example.com/platform/billing-api",
	});
	assert.equal(main, worktree);
	assert.equal(main, "git:gitlab.example.com/platform/billing-api");
	// Same display name on another host is another city.
	assert.notEqual(
		main,
		cityKey({
			root: "/w/billing-api2",
			remote: "git@github.com:platform/billing-api.git",
		}),
	);
	// No remote: the shared git folder joins worktrees; no repository at all: the path.
	const localA = cityKey({ root: "/w/notes", commonDir: "/w/notes/.git" });
	const localB = cityKey({
		root: "/w/notes/.claude/worktrees/x",
		commonDir: "/w/notes/.git",
	});
	assert.equal(localA, localB);
	assert.match(localA, /^local:/);
	assert.equal(
		cityKey({ root: "/Users/me", home: "/Users/me" }),
		PERSONAL_CITY,
	);
	assert.equal(cityKey({}), PERSONAL_CITY);
	assert.equal(
		cityName("git:gitlab.example.com/platform/data-harbour"),
		"Data harbour",
	);
	assert.equal(cityName(PERSONAL_CITY), "Personal");
	assert.ok(isWorktreePath("/w/billing-api/.hitchquill/worktrees/fix"));
	assert.ok(!isWorktreePath("/w/billing-api"));
});

test("what a repository does comes from its files, dependencies and README", () => {
	const purpose = (facts) =>
		detectPurpose({ files: [], dependencies: [], ...facts }).purpose;
	assert.equal(
		purpose({
			files: ["src/app.tsx", "src/button.tsx", "index.html"],
			dependencies: ["react", "vite"],
		}),
		"frontend",
	);
	assert.equal(
		purpose({
			files: ["main.go", "api/handler.go", "go.mod"],
			dependencies: ["gin"],
			readme: "# Orders\nThe orders API service.",
		}),
		"backend",
	);
	assert.equal(
		purpose({
			files: ["train.py", "notebooks/eval.ipynb"],
			dependencies: ["torch", "transformers"],
		}),
		"ai",
	);
	assert.equal(
		purpose({
			files: ["dags/daily.py", "models/x.sql", "dbt_project.yml"],
			dependencies: ["apache-airflow"],
		}),
		"data",
	);
	assert.equal(
		purpose({
			files: ["main.tf", "charts/app/Chart.yaml", "k8s/deploy.yaml"],
			dependencies: [],
		}),
		"infra",
	);
	assert.equal(
		purpose({ files: ["ios/App.xcodeproj/project.pbxproj", "pubspec.yaml"] }),
		"mobile",
	);
	assert.equal(
		purpose({ files: ["intro.md", "guide.md", "faq.md", "mkdocs.yml"] }),
		"docs",
	);
	assert.equal(purpose({ files: ["thing.txt"] }), "general");
	// The README alone can say what it is.
	assert.equal(
		purpose({
			files: ["a.py"],
			readme: "# Clio\nA data pipeline that ingests events into the warehouse.",
		}),
		"data",
	);
	// A repository can carry several traits, strongest first.
	const mixed = detectPurpose({
		files: ["api/server.py", "train/model.py", "charts/Chart.yaml", "main.tf"],
		dependencies: ["fastapi", "torch"],
		readme: "Inference API for our language model, deployed with Terraform.",
	});
	assert.ok(mixed.traits.length >= 3);
	assert.ok(
		mixed.traits.includes("ai") &&
			mixed.traits.includes("infra") &&
			mixed.traits.includes("backend"),
	);
});

test("the README gives a one-line summary without markup", () => {
	assert.equal(
		readmeSummary(
			"# Talos\n\n[![ci](badge.svg)](x)\n\nReviews **merge requests** for the [platform](https://x) team. More text.",
		),
		"Reviews merge requests for the platform team.",
	);
	assert.equal(readmeSummary("# Only a title"), "Only a title");
	assert.equal(readmeSummary(""), undefined);
	assert.ok(readmeSummary(`Intro ${"word ".repeat(80)}`).length <= 120);
});

test("manifests give dependency names", () => {
	const deps = dependenciesFrom([
		{
			name: "package.json",
			body: JSON.stringify({
				dependencies: { react: "1" },
				devDependencies: { vite: "1" },
			}),
		},
		{ name: "requirements.txt", body: "torch>=2\n# comment\nPandas==2.1\n" },
		{
			name: "go.mod",
			body: "module x\nrequire (\n\tgithub.com/gin-gonic/gin v1.9.0\n)\n",
		},
		{
			name: "Cargo.toml",
			body: '[dependencies]\naxum = "0.7"\n[features]\nx = []\n',
		},
		{ name: "package.json", body: "not json" },
	]);
	for (const name of ["react", "vite", "torch", "pandas", "gin", "axum"])
		assert.ok(deps.includes(name), name);
});

test("colours are stable per repository and differ between repositories of one kind", () => {
	const a = paletteFor("git:host/team/orders", "backend");
	assert.deepEqual(a, paletteFor("git:host/team/orders", "backend"));
	const b = paletteFor("git:host/team/billing", "backend");
	assert.notDeepEqual(a, b);
	for (const colour of Object.values(a)) assert.match(colour, /^#[0-9a-f]{6}$/);
	assert.equal(cityLook(PERSONAL_CITY, undefined).style, "Garden office");
	assert.equal(
		cityLook("git:h/x", { purpose: "data", traits: ["data"] }).style,
		"Data harbour",
	);
	// An override is kept only when it can be drawn.
	const fallback = cityLook("git:h/x", { purpose: "data", traits: ["data"] });
	const kept = cleanCityLook(
		{ purpose: "ai", palette: { accent: "#AABBCC", glow: "red" } },
		fallback,
	);
	assert.equal(kept.purpose, "ai");
	assert.equal(kept.palette.accent, "#aabbcc");
	assert.match(kept.palette.glow, /^#[0-9a-f]{6}$/);
	assert.equal(cleanCityLook({ purpose: "evil" }, fallback).purpose, "data");
});

test("islands keep their plots and new ones take free space", () => {
	const keys = ["git:a", "git:b", PERSONAL_CITY];
	const first = placeIslands(keys, {}, "git:a");
	assert.deepEqual(first["git:a"], { x: 0, y: 0 });
	assert.deepEqual(first[PERSONAL_CITY], { x: -1, y: 1 });
	const spots = Object.values(first).map((p) => `${p.x},${p.y}`);
	assert.equal(new Set(spots).size, spots.length);
	// Adding a city moves nobody.
	const second = placeIslands([...keys, "git:c"], first, "git:a");
	for (const key of keys) assert.deepEqual(second[key], first[key]);
	assert.ok(second["git:c"]);
	// A moved island stays where the person put it.
	const moved = placeIslands(
		keys,
		{ ...first, "git:b": { x: 4, y: -3 } },
		"git:a",
	);
	assert.deepEqual(moved["git:b"], { x: 4, y: -3 });
});

test("roads join a city to the one that publishes a package it uses", () => {
	const provides = providesFrom([
		{ name: "package.json", body: JSON.stringify({ name: "@acme/ui-kit" }) },
		{ name: "go.mod", body: "module example.com/acme/ledger\n\ngo 1.22\n" },
		{
			name: "pyproject.toml",
			body: '[project]\nname = "acme-models"\nversion = "1"\n',
		},
		{ name: "web/package.json", body: JSON.stringify({ name: "web" }) },
	]);
	// A bare, common name is not enough to join two cities.
	assert.deepEqual(provides.sort(), [
		"@acme/ui-kit",
		"acme-models",
		"example.com/acme/ledger",
	]);
	const routes = routesBetween([
		{ key: "git:a/studio", provides: ["@acme/ui-kit"], uses: ["react"] },
		{
			key: "git:a/console",
			provides: [],
			uses: ["@acme/ui-kit", "acme-models", "web"],
		},
		{ key: "git:a/lab", provides: ["acme-models", "web"], uses: [] },
	]);
	assert.deepEqual(routes, [
		{ from: "git:a/console", to: "git:a/lab", via: ["acme-models", "web"] },
		{ from: "git:a/console", to: "git:a/studio", via: ["@acme/ui-kit"] },
	]);
});

test("scheduled and cloud tasks belong to the city whose folder or remote they name", () => {
	const cities = [
		{ key: PERSONAL_CITY, roots: ["/home/me"] },
		{
			key: "git:gitlab.example.com/team/app",
			roots: ["/w/app", "/w/app/.hitchquill/worktrees/fix"],
		},
		{ key: "local:1", roots: ["/w/app/tools"] },
	];
	assert.equal(
		ownerOf("/w/app/src", cities),
		"git:gitlab.example.com/team/app",
	);
	// The deepest folder wins: a repository nested in another is its own city.
	assert.equal(ownerOf("/w/app/tools/x", cities), "local:1");
	assert.equal(
		ownerOf("https://gitlab.example.com/team/app.git", cities),
		"git:gitlab.example.com/team/app",
	);
	assert.equal(ownerOf("/w/application", cities), PERSONAL_CITY);
	assert.equal(ownerOf(undefined, cities), PERSONAL_CITY);
	assert.equal(
		ownerOf("https://example.com/other/repo", cities),
		PERSONAL_CITY,
	);
});

test("Personal learns the kind of work its chats are about", () => {
	assert.deepEqual(learnFromChats(["One chat"]), { traits: [] });
	const learned = learnFromChats([
		"Draft the onboarding guide",
		"Proofread the handbook chapter on writing docs",
		"Write the documentation for the release notes",
		"Edit the guide and the tutorial",
	]);
	assert.equal(learned.traits[0], "docs");
	assert.match(learned.summary, /^Mostly writing/);
});
