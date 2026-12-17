/**
 * True for files the agent writes only as scratch or as HitchQuill's own state:
 * anything inside a `.hitchquill` folder and the operating system's temporary
 * folders. Same rule as `isAgentScratchPath` in media/chat-ui.mjs (a test keeps
 * the two in step).
 */
export function isAgentScratchPath(path: string): boolean {
	if (!path) return false;
	const normal = path.replaceAll("\\", "/");
	return (
		/(^|\/)\.hitchquill(\/|$)/.test(normal) ||
		/^(\/private)?\/(tmp|var\/folders)\//.test(normal)
	);
}
