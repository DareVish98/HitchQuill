import type { HitchQuillClient } from "@hitchquill/client";
import type { SkillListResult } from "@hitchquill/protocol";
import {
	type CommandIo,
	CommandUsageError,
	clip,
	requireArg,
	table,
} from "./io.js";

type Skill = SkillListResult["skills"][number];

/** A skill by id, or by name when that is unambiguous. */
export function findSkill(skills: Skill[], name: string): Skill {
	const wanted = name.toLowerCase();
	const exact = skills.find((skill) => skill.id.toLowerCase() === wanted);
	if (exact) return exact;
	const named = skills.filter((skill) => skill.name.toLowerCase() === wanted);
	if (named.length === 1) return named[0] as Skill;
	if (named.length > 1)
		throw new CommandUsageError(
			`several skills are named "${name}"; use an id: ${named.map((skill) => skill.id).join(", ")}`,
		);
	throw new CommandUsageError(`no skill "${name}" (see: hqai skills list)`);
}

export function skillRows(skills: Skill[]): string {
	return table([
		["ID", "NAME", "SCOPE", "STATE", "DESCRIPTION"],
		...skills.map((skill) => [
			skill.id,
			skill.name,
			skill.scope,
			skill.status === "ready" ? "on" : skill.status,
			clip(skill.description),
		]),
	]);
}

export async function skillsCommand(
	client: HitchQuillClient,
	args: string[],
	io: CommandIo,
): Promise<number> {
	const action = args[0] ?? "list";
	const { skills } = await client.listSkills();
	if (action === "list") {
		io.emit(
			{ skills },
			skills.length ? skillRows(skills) : "No skills installed.",
		);
		return 0;
	}
	if (action === "enable" || action === "disable") {
		const skill = findSkill(
			skills,
			requireArg(args.slice(1).join(" ") || undefined, "skill name"),
		);
		const enabling = action === "enable";
		const updated = await client.setSkillState({
			id: skill.id,
			enabled: enabling,
			// A skill from outside the user's own folder must be trusted to run.
			...(enabling && io.flags.trust === true ? { trusted: true } : {}),
		});
		io.emit(
			{ skill: updated },
			`${updated.name}: ${updated.enabled ? "on" : "off"}${
				enabling && !updated.trusted
					? " (not trusted yet; re-run with --trust once you have read it)"
					: ""
			}`,
		);
		return 0;
	}
	throw new CommandUsageError(`unknown skills action: ${action}`);
}
