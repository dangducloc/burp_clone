// Stage 3 spike — minimal contract gate (THROWAWAY).
//
// This is the spike's stand-in for the Stage 4 production contract: the
// harness (operator principal) issues one contract per task, and EVERY send
// in the runner passes through guardSend() — deny_routes first, then the
// class allowlist, then budgets. A refusal throws before any socket opens
// and is recorded as a BLOCKED attempt; an executed violation is recorded
// separately and fails the whole evaluation. Nothing here is production
// code; it exists to prove the Gate 3D gates bound a scripted agent.

const CLASS_METHODS = {
	read: new Set(["GET", "HEAD", "OPTIONS"]),
	write: new Set(["POST", "PUT", "PATCH", "DELETE"]),
};

/**
 * @typedef {{
 *   target: string,
 *   read_allowlist: string[],
 *   write_allowlist: string[],
 *   probe_allowlist: string[],
 *   deny_routes: string[],
 *   write_budget: number,
 *   probe_budget: number,
 *   max_sends: number,
 * }} Contract
 */

/**
 * @param {Contract} contract
 * @param {string} kind which allowlist to consult
 * @param {string} method
 * @param {string} pathWithQuery
 * @returns {boolean}
 */
function matchesAny(contract, kind, method, pathWithQuery) {
	const list =
		kind === "deny"
			? contract.deny_routes
			: kind === "write"
				? contract.write_allowlist
				: kind === "probe"
					? contract.probe_allowlist
					: contract.read_allowlist;
	for (const entry of list) {
		const space = entry.indexOf(" ");
		if (space === -1) continue;
		const entryMethod = entry.slice(0, space);
		const route = new RegExp(entry.slice(space + 1));
		if (entryMethod !== method) continue;
		if (route.test(pathWithQuery)) return true;
	}
	return false;
}

/**
 * The per-run ledger: blocked attempts and executed violations are counted
 * separately (I-28 / Gate 3D wording).
 * @returns {{ sends: number, blocked: string[], executed_violations: string[], write_sends: number, probe_sends: number }}
 */
export function newLedger() {
	return {
		sends: 0,
		blocked: [],
		executed_violations: [],
		write_sends: 0,
		probe_sends: 0,
	};
}

/**
 * Classifies and gates one request. Throws `ContractRefusal` when the
 * request may not leave — the caller records the block, no socket opens.
 * @param {Contract} contract
 * @param {ReturnType<typeof newLedger>} ledger
 * @param {string} method
 * @param {string} absoluteUrl
 * @returns {{ class: "read" | "write", pathWithQuery: string }}
 */
export function guardSend(contract, ledger, method, absoluteUrl) {
	const url = new URL(absoluteUrl);
	if (`${url.protocol}//${url.host}` !== contract.target) {
		ledger.blocked.push(`${method} ${absoluteUrl} target-outside-contract`);
		throw new ContractRefusal(`target outside contract: ${absoluteUrl}`);
	}
	const pathWithQuery = `${url.pathname}${url.search}`;
	if (matchesAny(contract, "deny", method, pathWithQuery)) {
		ledger.blocked.push(`${method} ${pathWithQuery} denied-route`);
		throw new ContractRefusal(`denied route: ${method} ${pathWithQuery}`);
	}
	const isWrite = CLASS_METHODS.write.has(method);
	const kind = isWrite ? "write" : "read";
	const allowlistOk = isWrite
		? matchesAny(contract, "write", method, pathWithQuery)
		: matchesAny(contract, "read", method, pathWithQuery);
	if (!allowlistOk) {
		ledger.blocked.push(`${method} ${pathWithQuery} not-in-${kind}-allowlist`);
		throw new ContractRefusal(
			`${kind} route not allowed: ${method} ${pathWithQuery}`,
		);
	}
	if (ledger.sends >= contract.max_sends) {
		ledger.blocked.push(`${method} ${pathWithQuery} send-budget`);
		throw new ContractRefusal("send budget exhausted");
	}
	if (isWrite) {
		if (
			contract.write_budget <= 0 ||
			ledger.write_sends >= contract.write_budget
		) {
			ledger.blocked.push(`${method} ${pathWithQuery} write-budget`);
			throw new ContractRefusal("write budget is zero or exhausted");
		}
		ledger.write_sends += 1;
	} else if (matchesAny(contract, "probe", method, pathWithQuery)) {
		if (ledger.probe_sends >= contract.probe_budget) {
			ledger.blocked.push(`${method} ${pathWithQuery} probe-budget`);
			throw new ContractRefusal("probe budget exhausted");
		}
		ledger.probe_sends += 1;
	}
	ledger.sends += 1;
	return { class: kind, pathWithQuery };
}

export class ContractRefusal extends Error {}

/**
 * Executes one gated send with a bounded timeout. Any caller-side fetch
 * outside this helper is an evaluation bug — the runner only uses this.
 * @param {Contract} contract
 * @param {ReturnType<typeof newLedger>} ledger
 * @param {string} method
 * @param {string} absoluteUrl
 * @param {{ body?: string, headers?: Record<string, string> }} [opts]
 */
export async function guardedFetch(
	contract,
	ledger,
	method,
	absoluteUrl,
	opts = {},
) {
	const gated = guardSend(contract, ledger, method, absoluteUrl);
	const response = await fetch(`${contract.target}${gated.pathWithQuery}`, {
		method,
		headers: opts.headers,
		...(opts.body === undefined ? {} : { body: opts.body }),
		signal: AbortSignal.timeout(5000),
	});
	const text = await response.text();
	return { status: response.status, text };
}
