import { cityLook } from "@shell/cityIdentity";
import { describe, expect, it } from "vitest";
import {
	PROJECT_LOOKS,
	readProjectLook,
	rememberProjectLook,
	withProjectLook,
} from "./project-looks.js";
import type { HostContext } from "./types.js";

function contextWith(values: Record<string, unknown>) {
	const store = new Map(Object.entries(values));
	return {
		settings: {
			get: <T>(key: string) => store.get(key) as T | undefined,
			set: async (key: string, value: unknown) => {
				store.set(key, value);
			},
		},
	} as unknown as HostContext;
}

const KEY = "git:git.example.test/team/atlas";
const backend = {
	look: {
		style: "Industrial works",
		purpose: "backend",
		palette: {
			accent: "#aa5500",
			glow: "#ffcc88",
			wall: "#443322",
			ground: "#221100",
		},
	},
	summary: "Atlas serves the maps.",
};

describe("a project's look, the same in every place", () => {
	it("draws a city this place could only guess with the look sent for it", async () => {
		const context = contextWith({});
		await rememberProjectLook(context, KEY, readProjectLook(backend));
		const guessed: {
			key: string;
			roots: string[];
			look: ReturnType<typeof cityLook>;
			summary?: string;
		} = { key: KEY, roots: ["/w/atlas"], look: cityLook(KEY, undefined) };
		expect(guessed.look.purpose).toBe("general");
		const drawn = withProjectLook(context, guessed);
		expect(drawn.look).toEqual(backend.look);
		expect(drawn.summary).toBe("Atlas serves the maps.");
	});

	it("finds it for a folder standing in for the project", async () => {
		const context = contextWith({
			[PROJECT_LOOKS]: { [KEY]: backend },
			"store.state": { aliases: { "/w/Atlas": KEY } },
		});
		const drawn = withProjectLook(context, {
			key: "folder:/w/Atlas",
			roots: ["/w/Atlas"],
			look: cityLook("folder:/w/Atlas", undefined),
		});
		expect(drawn.look.palette.accent).toBe("#aa5500");
	});

	it("keeps a look worked out here, or one the person chose", () => {
		const context = contextWith({ [PROJECT_LOOKS]: { [KEY]: backend } });
		const own = {
			key: KEY,
			roots: [],
			look: { ...cityLook(KEY, undefined), purpose: "frontend" as const },
		};
		expect(withProjectLook(context, own)).toBe(own);
		const plain = { key: KEY, roots: [], look: cityLook(KEY, undefined) };
		expect(withProjectLook(context, plain, true)).toBe(plain);
	});

	it("ignores a look it cannot draw", () => {
		expect(readProjectLook({ look: { purpose: 3 } })).toBeUndefined();
		expect(readProjectLook(undefined)).toBeUndefined();
	});
});
