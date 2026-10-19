/**
 * Parses an authority-form CONNECT target: "host:port", "[::1]:443".
 * CONNECT requires an explicit port.
 * @param {string} target
 * @returns {{ host: string, port: number } | null}
 */
export function parseConnectTarget(target) {
	let host;
	let portText;
	if (target.startsWith("[")) {
		const end = target.indexOf("]");
		if (end === -1) return null;
		host = target.slice(1, end);
		portText = target.slice(end + 1).replace(/^:/, "");
	} else {
		const colon = target.lastIndexOf(":");
		if (colon === -1) return null;
		host = target.slice(0, colon);
		portText = target.slice(colon + 1);
	}
	if (host.length === 0 || !/^\d+$/.test(portText)) return null;
	const port = Number(portText);
	if (port < 1 || port > 65535) return null;
	return { host, port };
}

/**
 * Whether a host must never be MITM'd (cert-pinning hosts): exact match or
 * "*.suffix" wildcard, case-insensitive.
 * @param {string} host
 * @param {string[]} noMitmHosts
 * @returns {boolean}
 */
export function hostNeedsPassthrough(host, noMitmHosts) {
	const lower = host.toLowerCase();
	return noMitmHosts.some((pattern) => {
		const p = pattern.toLowerCase().trim();
		if (p === "") return false;
		if (p.startsWith("*.")) {
			// the wildcard also covers the bare domain: users adding
			// "*.pin.local" mean the whole zone, apex included
			const bare = p.slice(2);
			return lower === bare || lower.endsWith(`.${bare}`);
		}
		return lower === p;
	});
}
