import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { isPrivateAddress } from "./web-fetch.js";

/**
 * What the web tools may reach is not limited by where an address is: company
 * pages, internal wikis and local servers are all fine. Two things keep a web
 * page the agent reads from steering it somewhere it should not go:
 *
 * - a few addresses are never reachable (cloud metadata services hand out
 *   credentials and have no use here);
 * - a run that has read public pages and then reaches an internal address (or
 *   the other way round) is asked again, because that is the shape of a prompt
 *   injection: a public page telling the agent to read something internal, or
 *   to send what it read out.
 */

export type HostClass = "public" | "internal";

const METADATA_IPV4 = new Set([
	"169.254.169.254", // AWS, Azure, GCP, most others
	"169.254.170.2", // AWS container credentials
	"100.100.100.200", // Alibaba Cloud
	"168.63.129.16", // Azure wire server
	"192.0.0.192", // Oracle Cloud legacy
]);
const METADATA_IPV6 = new Set(["fd00:ec2::254"]);
const METADATA_NAMES = new Set([
	"metadata",
	"metadata.google.internal",
	"instance-data",
	"instance-data.ec2.internal",
]);

/** True for a cloud metadata address, in any spelling the URL parser accepts
 * (the parser has already turned decimal and hex forms into dotted ones). */
export function isMetadataAddress(address: string): boolean {
	const bare = address.replace(/^\[|\]$/g, "").toLowerCase();
	if (isIP(bare) === 4) return METADATA_IPV4.has(bare);
	if (isIP(bare) !== 6) return false;
	let normal: string;
	try {
		normal = new URL(`http://[${bare}]/`).hostname.slice(1, -1);
	} catch {
		return false;
	}
	if (METADATA_IPV6.has(normal)) return true;
	// An IPv4 address carried inside an IPv6 one (::ffff:a9fe:a9fe).
	const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normal);
	if (mapped) {
		const hi = Number.parseInt(mapped[1] ?? "0", 16);
		const lo = Number.parseInt(mapped[2] ?? "0", 16);
		return METADATA_IPV4.has(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
	}
	return false;
}

/** True for a metadata address or the well-known metadata names. */
export function isMetadataHostname(host: string): boolean {
	const bare = host
		.replace(/^\[|\]$/g, "")
		.toLowerCase()
		.replace(/\.$/, "");
	return METADATA_NAMES.has(bare) || isMetadataAddress(bare);
}

/** Like isMetadataHostname, and also true for a name that resolves to one. */
export async function resolvesToMetadata(
	host: string,
	resolve: typeof dnsLookup = dnsLookup,
): Promise<boolean> {
	if (isMetadataHostname(host)) return true;
	const bare = host.replace(/^\[|\]$/g, "");
	if (isIP(bare)) return false;
	try {
		const found = await resolve(bare, { all: true });
		return found.some((entry) => isMetadataAddress(entry.address));
	} catch {
		return false;
	}
}

const INTERNAL_NAME =
	/(^|\.)(localhost|local|internal|lan|home|corp|intranet|home\.arpa)$/i;

/** Whether an address is internal (this computer, a private network, a name
 * that only exists inside) or public. A name that does not resolve counts as
 * public: nothing can be read from it. */
export async function classifyHost(
	host: string,
	resolve: typeof dnsLookup = dnsLookup,
): Promise<HostClass> {
	const bare = host
		.replace(/^\[|\]$/g, "")
		.toLowerCase()
		.replace(/\.$/, "");
	if (isIP(bare)) return isPrivateAddress(bare) ? "internal" : "public";
	if (!bare.includes(".") || INTERNAL_NAME.test(bare)) return "internal";
	try {
		const found = await resolve(bare, { all: true });
		return found.some((entry) => isPrivateAddress(entry.address))
			? "internal"
			: "public";
	} catch {
		return "public";
	}
}

/** This computer itself: localhost, 127.x.x.x, ::1. A dev server the agent
 * started is here, and reading it carries nothing in from or out to a
 * network, so it is not "an internal address" to be asked about. */
export function isLoopbackHost(host: string): boolean {
	const bare = host
		.replace(/^\[|\]$/g, "")
		.toLowerCase()
		.replace(/\.$/, "");
	return (
		bare === "localhost" ||
		bare.endsWith(".localhost") ||
		bare === "::1" ||
		/^127(\.\d{1,3}){3}$/.test(bare)
	);
}

/** Whether a host matches one of the person's trusted patterns: an exact name
 * or `*.example.org` (the domain itself and anything under it). Read from
 * HITCHQUILL_TRUSTED_HOSTS, comma-separated. */
export function isTrustedHost(
	host: string,
	env: Record<string, string | undefined> = process.env,
): boolean {
	const bare = host
		.replace(/^\[|\]$/g, "")
		.toLowerCase()
		.replace(/\.$/, "");
	if (!bare || isIP(bare)) return false;
	for (const raw of (env.HITCHQUILL_TRUSTED_HOSTS ?? "").split(",")) {
		const pattern = raw.trim().toLowerCase();
		if (!pattern || pattern === "*") continue;
		if (pattern.startsWith("*.")) {
			const base = pattern.slice(2);
			if (base.includes(".") && (bare === base || bare.endsWith(`.${base}`)))
				return true;
		} else if (bare === pattern) return true;
	}
	return false;
}

/** What a run has read from the web so far. */
export type WebReads = { public: boolean; internal: boolean };

/** What to ask the person before this request, or undefined when the usual
 * once-per-site approval is enough. */
export function trustPrompt(
	kind: HostClass,
	host: string,
	seen: WebReads | undefined,
): { always: boolean; warning: string } | undefined {
	if (kind === "internal" && seen?.public)
		return {
			always: true,
			warning: `${host} is an internal address, and this run has also read public web pages. A public page could be trying to steer this request; approve only if you asked for it.`,
		};
	if (kind === "public" && seen?.internal)
		return {
			always: false,
			warning: `This run has read internal pages, and ${host} is a public site. A request to it could carry that information out; approve only if you asked for it.`,
		};
	if (kind === "internal")
		return {
			always: true,
			warning: `${host} is an internal address (this computer or a private network).`,
		};
	return undefined;
}
