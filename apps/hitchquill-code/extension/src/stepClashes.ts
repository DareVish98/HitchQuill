import { execFile } from "node:child_process";

/** A step as far as finding overlapping edits needs it. */
export interface StepFiles {
	id: string;
	title: string;
	files: readonly string[];
}

export interface StepClash {
	/** The other step that changed the same files. */
	id: string;
	title: string;
	files: string[];
}

/**
 * For each step, the other steps that changed at least one of the same files
 * (paths relative to each step's worktree, which all branch from the same
 * repository). Two steps editing one file in separate worktrees is the merge
 * conflict that otherwise turns up only when the work is put together.
 */
export function findStepClashes(
	steps: readonly StepFiles[],
): Map<string, StepClash[]> {
	const clashes = new Map<string, StepClash[]>();
	for (const step of steps) {
		const mine = new Set(step.files);
		const found: StepClash[] = [];
		for (const other of steps) {
			if (other.id === step.id) continue;
			const shared = other.files.filter((file) => mine.has(file)).sort();
			if (shared.length)
				found.push({ id: other.id, title: other.title, files: shared });
		}
		if (found.length) clashes.set(step.id, found);
	}
	return clashes;
}

const REFRESH_MS = 30_000;

function git(root: string, args: string[]): Promise<string> {
	return new Promise((resolve) => {
		execFile(
			"git",
			["-C", root, ...args],
			{ timeout: 10_000, maxBuffer: 4 * 1024 * 1024 },
			(error, stdout) => resolve(error ? "" : String(stdout)),
		);
	});
}

/**
 * The files each step's worktree changed against the commit it branched from
 * (committed, uncommitted and new), read from git in the background and kept
 * for half a minute. `get` answers from what is known and asks for a fresh
 * read; `onChange` runs when a read changed the answer.
 */
export class StepChangedFiles {
	private readonly known = new Map<
		string,
		{ at: number; files: string[]; reading?: boolean }
	>();

	constructor(private readonly onChange: () => void) {}

	get(root: string, base: string | undefined): string[] | undefined {
		const key = `${root}\n${base ?? ""}`;
		const entry = this.known.get(key);
		if (!entry || (!entry.reading && Date.now() - entry.at > REFRESH_MS))
			void this.read(key, root, base);
		return entry?.files;
	}

	private async read(
		key: string,
		root: string,
		base: string | undefined,
	): Promise<void> {
		const previous = this.known.get(key);
		this.known.set(key, {
			at: previous?.at ?? 0,
			files: previous?.files ?? [],
			reading: true,
		});
		const [changed, untracked] = await Promise.all([
			git(root, ["diff", "--name-only", base ?? "HEAD"]),
			git(root, ["ls-files", "--others", "--exclude-standard"]),
		]);
		const files = [
			...new Set(
				`${changed}\n${untracked}`
					.split("\n")
					.map((line) => line.trim())
					.filter(Boolean),
			),
		].sort();
		this.known.set(key, { at: Date.now(), files });
		if (files.join("\n") !== (previous?.files ?? []).join("\n"))
			this.onChange();
	}
}
