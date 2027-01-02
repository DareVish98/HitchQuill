/** The app's own small settings file (JSON in its user-data folder). */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export class Settings {
	private values: Record<string, unknown> = {};

	constructor(private readonly path: string) {}

	async load(): Promise<void> {
		try {
			const parsed = JSON.parse(await readFile(this.path, "utf8"));
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
				this.values = parsed;
		} catch {
			this.values = {};
		}
	}

	get<T>(key: string): T | undefined {
		return this.values[key] as T | undefined;
	}

	private writing: Promise<void> = Promise.resolve();
	/** What the file holds, once this has written it. */
	private written: string | undefined;

	/** Saves one value. Writes run one after another: two at once would
	 * share the temporary file and one rename would fail. */
	async set(key: string, value: unknown): Promise<void> {
		this.values[key] = value;
		const write = async () => {
			// The sync pass saves its state every 15 seconds, changed or not.
			const text = JSON.stringify(this.values, null, "\t");
			if (text === this.written) return;
			await mkdir(dirname(this.path), { recursive: true });
			const temporary = `${this.path}.${process.pid}.tmp`;
			await writeFile(temporary, text, { mode: 0o600 });
			await rename(temporary, this.path);
			this.written = text;
		};
		this.writing = this.writing.then(write, write);
		await this.writing;
	}
}
