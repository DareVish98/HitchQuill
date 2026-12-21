/**
 * Library → Skills: the skills the home folder's daemon finds, where each
 * comes from, and switching one on or off, trusting it, creating one.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import type { SkillListResult } from "@hitchquill/protocol";
import { flag, id, optionalText, RequestError, text } from "./check.js";
import {
	homeClient,
	homeFolder,
	ok,
	type Reply,
	redraw,
	tilde,
} from "./library-common.js";
import { type Handlers, type HostContext, handler } from "./types.js";

type Skill = SkillListResult["skills"][number];

/** Where a skill comes from, in the words a person would use (the shell's
 * skillSource). */
export function skillSource(
	skill: Pick<Skill, "path" | "scope">,
	workspaceRoot: string | undefined,
	home = homedir(),
	exists: (path: string) => boolean = existsSync,
): { source: string; sourceRoot: string; alsoInClaude: boolean } {
	const skillDir = dirname(skill.path);
	const root = dirname(skillDir);
	const plugin = skill.path.match(/[\\/]plugins[\\/](?:cache[\\/])?([^\\/]+)/);
	let source: string;
	if (skill.scope === "plugin" || plugin)
		source = `Plugin · ${plugin?.[1] ?? basename(root)}`;
	else if (
		workspaceRoot &&
		isAbsolute(root) &&
		workspaceRoot !== home &&
		!relative(workspaceRoot, root).startsWith("..")
	)
		source = relative(workspaceRoot, root) || ".";
	else source = tilde(root, home);
	const claudeRoot = join(home, ".claude", "skills");
	const alsoInClaude =
		root !== claudeRoot &&
		exists(join(claudeRoot, basename(skillDir), "SKILL.md"));
	return { source, sourceRoot: tilde(root, home), alsoInClaude };
}

async function skills(context: HostContext): Promise<Skill[]> {
	const { skills } = await (await homeClient(context)).listSkills();
	return skills.slice().sort((a, b) => a.name.localeCompare(b.name));
}

async function skillOf(context: HostContext, skillId: string): Promise<Skill> {
	const found = (await skills(context)).find((item) => item.id === skillId);
	if (!found) throw new RequestError("That skill is gone");
	return found;
}

export async function skillsData(context: HostContext) {
	const root = await homeFolder(context);
	try {
		return {
			skills: (await skills(context)).map((item) => ({
				...item,
				...skillSource(item, root),
			})),
			daemonRunning: true,
		};
	} catch {
		return { skills: [], daemonRunning: false };
	}
}

const skillId = (input: Record<string, unknown>) => id(input.id, "id");

export const skillHandlers: Handlers = {
	"library.toggleSkill": handler(
		(input) => ({
			id: skillId(input),
			enabled: flag(input.enabled, "enabled"),
		}),
		async ({ id: skill, enabled }, context): Promise<Reply> => {
			await (await homeClient(context)).setSkillState({ id: skill, enabled });
			return redraw("skills");
		},
	),
	"library.trustSkill": handler(
		(input) => ({
			id: skillId(input),
			trusted: flag(input.trusted, "trusted"),
		}),
		async ({ id: skill, trusted }, context): Promise<Reply> => {
			const found = await skillOf(context, skill);
			await (await homeClient(context)).setSkillState({ id: skill, trusted });
			return ok(
				trusted ? `“${found.name}” is trusted.` : `“${found.name}” is blocked.`,
				["skills"],
			);
		},
	),
	"library.createSkill": handler(
		(input) => {
			const skill = text(input.skill, "skill id", { max: 100 }).trim();
			if (!/^[a-zA-Z0-9._-]+$/.test(skill))
				throw new RequestError(
					"Use a portable id: letters, numbers, '.', '_' or '-'.",
				);
			return {
				skill,
				name: optionalText(input.name, "name", 200)?.trim() || skill,
			};
		},
		async ({ skill, name }, context): Promise<Reply> => {
			const created = await (await homeClient(context)).createSkill({
				id: skill,
				name,
				description: "",
				version: "0.1.0",
				dependencies: [],
				content: `# ${name}\n\nDescribe when and how this skill should be used.`,
			});
			await context.openExternal(created.path);
			return ok(`Created “${name}”. Its SKILL.md is open in Finder.`, [
				"skills",
			]);
		},
	),
	// The app has no editor: the skill's file is shown in Finder, to open in
	// the editor the person uses.
	"library.openSkill": handler(
		(input) => ({ id: skillId(input) }),
		async ({ id: skill }, context) => {
			await context.openExternal((await skillOf(context, skill)).path);
			return {};
		},
	),
	"library.revealSkill": handler(
		(input) => ({ id: skillId(input) }),
		async ({ id: skill }, context) => {
			await context.openExternal((await skillOf(context, skill)).path);
			return {};
		},
	),
};
