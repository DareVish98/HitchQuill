/** The control plane keeps operational metadata only, and the person is the
 * only one who reads this. Even so, a command can carry a secret in its words,
 * so values that look like one are hidden before the line leaves the pod. */
export function maskSecrets(text: string): string {
	return (
		text
			// NAME=value assignments (tokens, passwords, keys) and --flag=value ones.
			.replace(
				/\b([A-Za-z_][A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|KEY|AUTH|CREDENTIAL)[A-Za-z0-9_]*)=\S+/gi,
				"$1=***",
			)
			.replace(
				/(--?[A-Za-z-]*(?:token|secret|password|passwd|key|auth)[A-Za-z-]*[= ])\S+/gi,
				"$1***",
			)
			// Authorization headers and URLs with a password in them.
			.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, "$1 ***")
			.replace(/(:\/\/[^/\s:@]+:)[^/\s@]+@/g, "$1***@")
			// Anything long and random-looking.
			.replace(/\b[A-Fa-f0-9]{32,}\b/g, "***")
			.replace(/\b[A-Za-z0-9_-]{40,}\b/g, "***")
	);
}

/** One line saying what the agent wants to do, for the person to decide on. */
export function summarizeApproval(event: {
	command?: string;
	args?: string[];
	reason?: string;
}): string {
	const command = event.command
		? [event.command, ...(event.args ?? [])].join(" ")
		: "";
	const text = (command || event.reason || "").replace(/\s+/g, " ").trim();
	const masked = maskSecrets(text);
	return masked.length > 240 ? `${masked.slice(0, 237)}...` : masked;
}
