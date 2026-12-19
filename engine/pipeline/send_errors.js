// Errors thrown by the shared sender (extracted from sender.js so no file
// crosses the 400-line rule; re-exported from ./sender.js, the public path).

/** Thrown when a tool-initiated request targets something out of scope. */
export class OutOfScopeError extends Error {
	/**
	 * @param {{ host: string, port: number, path: string }} target
	 */
	constructor(target) {
		super(`out-of-scope target ${target.host}:${target.port}${target.path}`);
		this.name = "OutOfScopeError";
		this.target = target;
	}
}

/** Thrown when the execution context has no network requests left. */
export class NetworkBudgetError extends Error {
	/** @param {number} maxRequests */
	constructor(maxRequests) {
		super(`network request budget exhausted (${maxRequests})`);
		this.name = "NetworkBudgetError";
		this.maxRequests = maxRequests;
	}
}

/** Thrown when a request cannot be routed at all. */
export class InvalidRequestError extends Error {
	/**
	 * @param {string} message
	 */
	constructor(message) {
		super(message);
		this.name = "InvalidRequestError";
	}
}

/**
 * Thrown when the operator kill switch refuses a send (Phase 3 Stage 1.4).
 * Refused before a socket opens, before any flow or budget is spent; only the
 * operator UI/CLI can lift the freeze.
 */
export class FrozenError extends Error {
	/**
	 * @param {"network" | "global"} level
	 */
	constructor(level) {
		super(
			level === "global"
				? "frozen: the engine is globally frozen (every engine send is refused); an operator must lift the freeze"
				: "frozen: the engine network-freeze is active (agent/automation sends are refused); an operator must lift the freeze",
		);
		this.name = "FrozenError";
		this.code = "frozen";
		/** @type {"network" | "global"} */
		this.level = level;
	}
}

/**
 * Thrown when the target origin cannot be resolved without guessing
 * (Phase 3 Stage 0.2): origin-form request bytes carry no scheme, so the
 * caller must state one explicitly — an implicit `http` downgrade is never
 * acceptable. Refused before a socket opens.
 */
export class TargetAmbiguousError extends Error {
	constructor() {
		super(
			"target-ambiguous: origin-form request bytes need an explicit scheme (http/https) or absolute-form target bytes",
		);
		this.name = "TargetAmbiguousError";
		this.code = "target-ambiguous";
	}
}

/**
 * Thrown when a send is aborted through its `AbortSignal` (Intruder cancel,
 * pause). The socket is destroyed, the flow is finished as `aborted`, and no
 * response bytes are recorded.
 */
export class AbortedError extends Error {
	/**
	 * @param {string} [message]
	 */
	constructor(message = "aborted") {
		super(message);
		this.name = "AbortedError";
	}
}
