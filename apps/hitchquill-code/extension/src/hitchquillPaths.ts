/** True for paths inside a `.hitchquill` or `.git` folder: runtime state, not edits. */
export function isHitchQuillStatePath(path: string): boolean {
	return /[\\/]\.(?:hitchquill|git)(?:[\\/]|$)/.test(path);
}
