/**
 * Trust the certificates this computer trusts (its keychain), as well as
 * Node's own. A network that inspects TLS signs every site with its own
 * root, which only the keychain knows: without this, every request the app
 * makes to the team server fails ("fetch failed") whenever the app was
 * opened from the Dock or after an update, rather than from a terminal that
 * set NODE_USE_SYSTEM_CA. Imported first, before anything connects.
 */
import tls from "node:tls";

export function useSystemCertificates(
	env: NodeJS.ProcessEnv = process.env,
	tlsModule: Pick<
		typeof tls,
		"getCACertificates" | "setDefaultCACertificates"
	> = tls,
): boolean {
	// The programs this app starts (chat daemons, hqai) read it as they start.
	env.NODE_USE_SYSTEM_CA ??= "1";
	if (
		typeof tlsModule.getCACertificates !== "function" ||
		typeof tlsModule.setDefaultCACertificates !== "function"
	)
		return false;
	try {
		const all = new Set([
			...tlsModule.getCACertificates("default"),
			...tlsModule.getCACertificates("system"),
		]);
		tlsModule.setDefaultCACertificates([...all]);
		return true;
	} catch {
		// The bundled list still works on a network that does not inspect TLS.
		return false;
	}
}

useSystemCertificates();
