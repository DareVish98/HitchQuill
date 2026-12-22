/**
 * The folders the app may work in: every city HitchQuill Code shows (the
 * repositories daemons ran in, grouped by repository, Personal first) plus
 * the folders added here. One daemon per folder, started on first use.
 */
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { HitchQuillClient, supervisedTransport } from "@hitchquill/client";
import { knownRepoRoots } from "@shell/repoCandidates";
import { listCities, type RepoCity } from "@shell/repoCities";
import type { Folder } from "./types.js";

export class Folders {
	private readonly clients = new Map<string, HitchQuillClient>();
	private cities: { at: number; list: RepoCity[] } | undefined;

	constructor(
		private readonly options: {
			daemonEntry: string;
			execPath: string;
			env: NodeJS.ProcessEnv;
			extraEnv?: () => Promise<Record<string, string>>;
			credentials?: () => Promise<Record<string, unknown> | undefined>;
			/** Folders added in the app, kept in its settings. */
			added: () => string[];
			log: (message: string) => void;
		},
	) {}

	get home(): string {
		return resolve(this.options.env.HITCHQUILL_APP_FOLDER ?? homedir());
	}

	async cityList(fresh = false): Promise<RepoCity[]> {
		if (fresh || !this.cities || Date.now() - this.cities.at > 30_000)
			this.cities = {
				at: Date.now(),
				list: await listCities({
					// Every repository HitchQuill has worked in, as HitchQuill
					// Code shows them: the app is central, not one folder's.
					roots: [
						this.home,
						...this.options.added(),
						...(this.options.env.HITCHQUILL_APP_FOLDER === undefined
							? await knownRepoRoots().catch(() => [])
							: []),
					],
				}),
			};
		return this.cities.list;
	}

	async list(): Promise<Folder[]> {
		const home = this.home;
		const seen = new Map<string, Folder>();
		seen.set(home, { path: home, name: "Personal", home: true });
		// A home folder of its own (tests, a second profile): the system home
		// is not one of its folders.
		const system =
			this.options.env.HITCHQUILL_APP_FOLDER !== undefined
				? resolve(homedir())
				: undefined;
		for (const city of await this.cityList())
			for (const root of city.roots)
				if (!seen.has(root) && root !== system)
					seen.set(root, {
						path: root,
						name: city.name || basename(root),
						home: false,
					});
		return [...seen.values()];
	}

	/** The daemon client for an allowed folder. */
	async client(folder?: string): Promise<HitchQuillClient> {
		const path = resolve(folder ?? this.home);
		if (
			path !== this.home &&
			!(await this.list()).some((entry) => entry.path === path)
		)
			throw new Error("HitchQuill does not work in that folder");
		let client = this.clients.get(path);
		if (!client) {
			client = new HitchQuillClient(
				supervisedTransport({
					workspace: path,
					daemonEntry: this.options.daemonEntry,
					execPath: this.options.execPath,
					env: this.options.env,
					...(this.options.extraEnv ? { extraEnv: this.options.extraEnv } : {}),
					...(this.options.credentials
						? { credentials: this.options.credentials }
						: {}),
					onLog: this.options.log,
				}),
			);
			this.clients.set(path, client);
		}
		await client.initialize();
		return client;
	}

	forget(): void {
		this.cities = undefined;
	}
}
