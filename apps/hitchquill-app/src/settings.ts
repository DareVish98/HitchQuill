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

	/** Saves one value. Writes run one after another: two at once would
	 * share the temporary file and one rename would fail. */
	async set(key: string, value: unknown): Promise<void> {
		this.values[key] = value;
		const write = async () => {
			await mkdir(dirname(this.path), { recursive: true });
			const temporary = `${this.path}.${process.pid}.tmp`;
			await writeFile(temporary, JSON.stringify(this.values, null, "\t"), {
				mode: 0o600,
			});
			await rename(temporary, this.path);
		};
		this.writing = this.writing.then(write, write);
		await this.writing;
	}
}
