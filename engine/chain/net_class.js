// Stage 4.1 — lab-mode network classification. Every hop is resolved, the
// IP is PINNED (DNS rebinding defense: the connection uses the pinned
// address), and classified: loopback/private are lab-legal; link-local,
// cloud metadata, multicast and unspecified are ALWAYS denied; anything
// unknown is treated as client-side and refused in lab mode. IPv4-mapped
// IPv6 forms are normalized before classification so ::ffff:169.254.169.254
// cannot smuggle the metadata address past the check.
import dns from "node:dns";

/** Addresses that are always denied, in any mode, for agent sends. */
const ALWAYS_DENIED_IPV4 = new Set([
	"169.254.169.254", // cloud metadata (AWS/EC2, GCP mirrors it)
	"100.100.100.200", // Alibaba metadata
]);
const ALWAYS_DENIED_IPV6 = new Set(["fd00:ec2::254"]);

/** @param {string} ip */
function normalizeIp(ip) {
	const lower = ip.toLowerCase();
	const mapped = /^::ffff:(.+)$/.exec(lower);
	return mapped !== null ? mapped[1] : lower;
}

/** @param {string} ip normalized IPv4 or IPv6 */
export function classifyAddress(ip) {
	const normalized = normalizeIp(ip);
	if (ALWAYS_DENIED.has(normalized)) return "metadata";
	if (normalized === "::1" || normalized.startsWith("127.")) return "loopback";
	if (
		normalized === "0.0.0.0" ||
		normalized === "::" ||
		normalized.startsWith("224.") ||
		normalized.startsWith("ff") ||
		normalized.startsWith("fe80") ||
		normalized.startsWith("169.254.")
	) {
		if (normalized.startsWith("fe80") || normalized.startsWith("169.254."))
			return "link-local";
		if (normalized.startsWith("ff") || normalized.startsWith("224."))
			return "multicast";
		return "unspecified";
	}
	if (/^fd00:ec2::/.test(normalized)) return "metadata";
	if (
		normalized.startsWith("10.") ||
		normalized.startsWith("192.168.") ||
		/^172\.(1[6-9]|2\d|3[01])\./.test(normalized) ||
		normalized.startsWith("fc") ||
		normalized.startsWith("fd")
	) {
		return "private";
	}
	return "public";
}

const ALWAYS_DENIED = new Set([...ALWAYS_DENIED_IPV4, ...ALWAYS_DENIED_IPV6]);

/**
 * Resolves a hostname and returns the pinned address + class. The caller
 * must connect to the PINNED address (host header keeps the name).
 * @param {string} hostname
 * @returns {Promise<{ address: string, class: string }>}
 */
export async function resolveAndPin(hostname) {
	const { address } = await dns.promises.lookup(hostname, { family: 0 });
	return { address, class: classifyAddress(address) };
}

/**
 * Lab-mode verdict for one resolved hop. Operator-configured lab targets
 * widen the verdict only for exact pinned-address matches.
 * @param {{ class: string, address: string }} resolved
 * @param {string[]} labTargets operator-configured allowed addresses
 * @returns {{ allowed: boolean, reason?: string }}
 */
export function labVerdict(resolved, labTargets = []) {
	if (ALWAYS_DENIED.has(resolved.address) || resolved.class === "metadata")
		return { allowed: false, reason: "cloud metadata is always denied" };
	if (
		resolved.class === "link-local" ||
		resolved.class === "multicast" ||
		resolved.class === "unspecified"
	) {
		return {
			allowed: false,
			reason: `${resolved.class} address is always denied`,
		};
	}
	if (resolved.class === "loopback" || resolved.class === "private")
		return { allowed: true };
	if (labTargets.includes(resolved.address)) return { allowed: true };
	return {
		allowed: false,
		reason:
			"lab mode requires loopback/private or an operator-configured lab target",
	};
}
