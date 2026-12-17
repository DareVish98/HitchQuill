import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) =>
	readFile(new URL(`../extension/${path}`, import.meta.url), "utf8");
const vendor = (path) =>
	readFile(
		new URL(
			`../../../vendor/code-oss/src/vs/workbench/${path}`,
			import.meta.url,
		),
		"utf8",
	);

test("one bundle per repository, however many callers ask at once", async () => {
	const source = await read("src/repoWorkspaces.ts");
	// Concurrent callers share the build in flight.
	assert.match(source, /private readonly building = new Map</);
	assert.match(
		source,
		/building = this\.build\(repoRoot, mount\)\.finally\(\(\) => \{\s*this\.building\.delete\(repoRoot\);/,
	);
	// A bundle built unmounted that is later wanted mounted gets mounted, with
	// its canvas commands, instead of being handed back as it was.
	assert.match(source, /if \(mount && !this\.mounted\.has\(repoRoot\)\) \{/);
	assert.match(
		source,
		/await ensureRepoFolderMounted\(repoRoot\);\s*this\.mounted\.add\(repoRoot\);\s*bundle\.canvas\.register/,
	);
	// Everything the bundle starts is released with it.
	const disposables = source.slice(
		source.indexOf("const disposables: vscode.Disposable[] = ["),
		source.indexOf("await daemon.start()"),
	);
	for (const part of ["chat,", "agents,", "diffs,"])
		assert.ok(
			disposables.includes(part),
			`${part} is disposed with the bundle`,
		);
	// A chat list of another repository drives none of the window's own state.
	assert.match(
		source,
		/const own = mount \? \{\} : \{ publishContext: false \};/,
	);
	assert.match(
		source,
		/new AgentsTree\(daemon, \{ \.\.\.own, poll: mount \}\)/,
	);
});

test("the context keys of other repositories' chats stay out of the window", async () => {
	for (const file of ["tasks.ts", "diffs.ts", "agents.ts"]) {
		const source = await read(`src/${file}`);
		assert.match(
			source,
			/private publishContext\(key: string, value: boolean\)/,
			file,
		);
		assert.match(
			source,
			/if \(this\.options\.publishContext === false\) return;/,
			file,
		);
		// Nothing sets those keys behind the guard's back.
		const unguarded = source.match(/executeCommand\(\s*"setContext"/g) ?? [];
		assert.equal(
			unguarded.length,
			1,
			`${file}: only publishContext sets context`,
		);
	}
	assert.match(
		await read("src/agents.ts"),
		/if \(options\.poll === false\) return;/,
	);
});

test("deleting a chat of another repository hides its row at once and brings it back on undo", async () => {
	const source = await read("src/multiChat.ts");
	const start = source.indexOf("private async deleteForeignChat");
	assert.ok(start > 0);
	const body = source.slice(start, start + 1300);
	assert.match(body, /this\.hiddenDeletionIds\.add\(chat\.id\)/);
	assert.match(body, /this\.foreignChats = this\.foreignChats\.filter/);
	assert.match(body, /restored: release,\s*committed: release/);
	assert.match(body, /if \(!started\) release\(\)/);
	// The owning manager tells the window when the delete was undone or done.
	assert.match(source, /pending\.hooks\?\.restored\?\.\(\)/);
	assert.match(source, /pending\.hooks\?\.committed\?\.\(\)/);
	assert.match(
		source,
		/message\.type === "delete" && message\.sessionId\) \{\s*const other = this\.foreignChat\(message\.sessionId\);\s*if \(other\) await this\.deleteForeignChat\(other\)/,
	);
});

test("a chat of another repository is restored by the manager that owns it", async () => {
	const host = await read("src/multiChat.ts");
	assert.match(
		host,
		/state\?\.repoRoot &&\s*state\.repoRoot !== this\.daemon\.workspaceRoot &&\s*this\.foreignHost/,
	);
	assert.match(host, /await owner\.deserializeWebviewPanel\(panel, state\)/);
	const chat = await read("src/chat.ts");
	assert.match(
		chat,
		/data-repo-root="\$\{encodeURIComponent\(this\.daemon\.workspaceRoot \?\? ""\)\}"/,
	);
	const script = await read("media/chat.js");
	assert.match(
		script,
		/repoRoot: document\.body\.dataset\.repoRoot\s*\?\s*decodeURIComponent\(document\.body\.dataset\.repoRoot\)/,
	);
});

test("Git watching and Ship state cannot overlap or go stale", async () => {
	const chat = await read("src/chat.ts");
	// One start at a time, nothing created after the chat closed.
	assert.match(
		chat,
		/this\.watchingGit \?\?= this\.startGitWatchers\(\)\.finally/,
	);
	assert.match(chat, /if \(this\.disposed \|\| this\.gitWatcher\) return;/);
	assert.match(chat, /dispose\(\): void \{\s*this\.disposed = true;/);
	// The newest measurement wins, and a detached HEAD still reports.
	assert.match(chat, /const request = \+\+this\.shipRequest;/);
	assert.match(chat, /if \(request !== this\.shipRequest\) return;/);
	assert.match(
		chat,
		/if \(!branch \|\| branch === "HEAD"\) \{[^}]*if \(changed\) this\.fireReviewChange\(\);\s*return;/s,
	);
	// A folder outside any repository is remembered, for a while.
	assert.match(
		chat,
		/this\.shipRepoCache\.set\(dir, \{ top, at: Date\.now\(\) \}\)/,
	);
	assert.match(chat, /repoMissMs = 60_000/);
});

test("settings sync, view switching and the welcome command are safe to repeat", async () => {
	const source = await read("src/editionService.ts");
	assert.match(source, /private serial<T>\(operation: \(\) => Promise<T>\)/);
	assert.match(
		source,
		/refresh\(\): Promise<void> \{\s*return this\.serial\(\(\) => this\.refreshNow\(\)\)/,
	);
	assert.match(
		source,
		/setEnabled\(id: string, on: boolean\): Promise<void> \{\s*return this\.serial/,
	);
	// Its own temp file each time, removed if the write fails.
	assert.match(
		source,
		/\$\{path\}\.\$\{process\.pid\}\.\$\{randomUUID\(\)\}\.tmp/,
	);
	assert.match(source, /await rm\(temporary, \{ force: true \}\)/);
	// A skill is not downloaded again within the hour, nor rewritten unchanged.
	assert.match(source, /Date\.now\(\) - installed\.mtimeMs < SKILL_REFRESH_MS/);
	assert.match(source, /if \(current !== text\)/);
	// Applying a view is one at a time; the delayed sidebar open obeys the view.
	assert.match(source, /private applyShell\(\): Promise<void> \{/);
	assert.match(source, /if \(this\.effective\(\) !== "business"\) return;/);
	assert.match(
		source,
		/missing = Object\.keys\(BUSINESS_WORKBENCH_SETTINGS\)\.filter/,
	);
	// No introduction outside the business view, and it does not reset the flag there.
	assert.match(
		source,
		/async showWelcome\(\): Promise<boolean> \{\s*[^}]*if \(this\.effective\(\) !== "business"\) return false;/s,
	);
	assert.match(source, /if \(!\(await service\.showWelcome\(\)\)\) \{/);
});

test("the welcome card commands are declared and kept out of the palette", async () => {
	const pkg = JSON.parse(await read("package.json"));
	const declared = new Set(pkg.contributes.commands.map((c) => c.command));
	for (const id of [
		"hitchquill.homeIntro.dismiss",
		"hitchquill.homeIntro.connectors",
		"hitchquill.homeIntro.sample",
	]) {
		assert.ok(declared.has(id), `${id} is declared`);
		const hidden = pkg.contributes.menus.commandPalette.find(
			(m) => m.command === id,
		);
		assert.equal(hidden?.when, "false", `${id} is hidden from the palette`);
	}
	const welcome = pkg.contributes.menus.commandPalette.find(
		(m) => m.command === "hitchquill.showWelcome",
	);
	assert.equal(welcome?.when, "hitchquill.edition == 'business'");
});

test("the Home tab frees its listeners and reports failures", async () => {
	const source = await read("src/businessHome.ts");
	assert.match(source, /const listeners: vscode\.Disposable\[\] = \[\];/);
	assert.match(
		source,
		/for \(const listener of listeners\) listener\.dispose\(\);/,
	);
	assert.match(source, /void this\.run\(message\.id\)\.catch\(report\)/);
	assert.match(source, /void this\.intro\(message\.action\)\.catch\(report\)/);
});

test("the Home screen keeps what is being typed and says when a command fails", async () => {
	const source = await vendor("browser/parts/editor/editorGroupHome.ts");
	// An unchanged answer does not rebuild the page.
	assert.match(
		source,
		/const signature = `\$\{edition\}\|\$\{canSwitchNow\}\|\$\{introNow\}\|\$\{connectorsNow\}\|\$\{memoryPending\}`;\s*if \(signature === this\.drawn\) \{\s*return;/,
	);
	// A rebuild keeps the search box's focus and caret.
	assert.match(source, /previous\.ownerDocument\.activeElement === previous/);
	assert.match(
		source,
		/search\.setSelectionRange\(selection\[0\], selection\[1\]\)/,
	);
	// A failing command is shown, not swallowed.
	assert.doesNotMatch(source, /catch\(\(\) => undefined\)/);
	assert.match(
		source,
		/this\.notificationService\.warn\(`HitchQuill could not do that:/,
	);
});

test("Restart HitchQuill says what actually happened", async () => {
	const script = await read("media/chat.js");
	assert.match(script, /function finishRestart\(state, stopped\)/);
	assert.match(script, /data\.type === "restartResult"/);
	// Declined or failed: the button works again, and the note says so.
	assert.match(
		script,
		/state === "cancelled"\s*\?\s*"Not restarted\. Other chats are still running\."/,
	);
	assert.match(
		script,
		/button\.disabled = false;\s*button\.textContent = "Restart HitchQuill";/,
	);
	// It never claims chats are safe when others were stopped.
	assert.match(
		script,
		/other chat \$\{stopped === 1 \? "run was" : "runs were"\} stopped/,
	);
	const host = await read("src/chat.ts");
	assert.match(
		host,
		/this\.post\(\{ type: "restartResult", state, stopped \}\)/,
	);
	const extension = await read("src/extension.ts");
	assert.match(
		extension,
		/return \{ ok: false, cancelled: true, stopped: 0, summary: "" \}/,
	);
});
