/**
 * Flow <-> tab correlation (M7). The proxy sees bytes; only the browser
 * knows which tab a request came from. Both sides observe the same
 * request within milliseconds of each other, so pairs are matched by
 * key (method + host + path?query) in FIFO order — no wall-clock
 * comparison across the two processes, only an arrival-time window.
 *
 * A match completes exactly once, from whichever side arrives second.
 * Confidence is high (0.9) when the key had candidates from a single
 * tab and low (0.4) when several tabs could have produced the request
 * (e.g. the same asset loading in two tabs).
 */

/**
 * @typedef {Object} CorrelationMatch
 * @property {"correlation"} kind
 * @property {number} flowId
 * @property {string | null} tabId
 * @property {string | null} frameId
 * @property {string | null} requestId
 * @property {string | null} resourceType
 * @property {unknown} initiator - CDP initiator object, stored as JSON
 * @property {number} confidence
 */

const HTTP_URL = /^https?:\/\//i;

/**
 * @param {string} method
 * @param {string} url
 * @returns {string | null} correlation key, null for non-HTTP(S)
 */
export function urlKey(method, url) {
	if (!HTTP_URL.test(url)) return null;
	try {
		const u = new URL(url);
		// the URL host carries the port (default 80/443 made explicit) —
		// the flow side stores host and port separately, so both keys
		// must use hostname:port or lab servers on :3000 never pair
		const port =
			u.port === "" ? (u.protocol === "https:" ? "443" : "80") : u.port;
		return `${method.toUpperCase()} ${u.hostname.toLowerCase()}:${port}${u.pathname}${u.search}`;
	} catch {
		return null;
	}
}

/**
 * @param {string} method
 * @param {string} host - parsed hostname, no port
 * @param {number} port - effective port (80/443 defaults resolved)
 * @param {string} target - path + query as recorded on the flow
 * @returns {string}
 */
export function flowKey(method, host, port, target) {
	return `${method.toUpperCase()} ${host.toLowerCase()}:${port}${target}`;
}

/**
 * @typedef {Object} CorrelatorOptions
 * @property {number} [windowMs] - arrival-time window, default 15000
 * @property {number} [maxPerKey] - candidates kept per key, default 16
 * @property {() => number} [now] - clock, injectable for tests
 */

/**
 * @typedef {Object} CdpRequestObservation
 * @property {string | null} tabId
 * @property {string | null} frameId
 * @property {string | null} requestId
 * @property {string} url
 * @property {string} method
 * @property {string | null} resourceType
 * @property {unknown} initiator
 */

/**
 * @typedef {Object} FlowObservation
 * @property {number} flowId
 * @property {string} method
 * @property {string} host
 * @property {number} port
 * @property {string} target
 */

export class FlowCorrelator {
	/** @param {CorrelatorOptions} [opts] */
	constructor(opts = {}) {
		this.windowMs = opts.windowMs ?? 15000;
		this.maxPerKey = opts.maxPerKey ?? 16;
		this.now = opts.now ?? Date.now;
		/** @type {Map<string, Array<(CdpRequestObservation & {key: string, seenAt: number})>>} */
		this.cdpPending = new Map();
		/** @type {Map<string, Array<(FlowObservation & {key: string, seenAt: number})>>} */
		this.flowPending = new Map();
	}

	/**
	 * @param {Map<string, Array<{seenAt: number}>>} map
	 * @param {string} key
	 */
	prune(map, key) {
		const list = map.get(key);
		if (list === undefined) return;
		const cutoff = this.now() - this.windowMs;
		const firstLive = list.findIndex((e) => e.seenAt >= cutoff);
		if (firstLive === -1) {
			map.delete(key);
			return;
		}
		if (firstLive > 0) list.splice(0, firstLive);
		if (list.length > this.maxPerKey)
			list.splice(0, list.length - this.maxPerKey);
	}

	/** @param {CdpRequestObservation} ev @returns {CorrelationMatch | null} */
	observeCdpRequest(ev) {
		const key = urlKey(ev.method, ev.url);
		if (key === null) return null;
		const list = this.cdpPending.get(key) ?? [];
		list.push({ ...ev, key, seenAt: this.now() });
		this.cdpPending.set(key, list);
		this.prune(this.cdpPending, key);
		return this.match(key, this.cdpPending, this.flowPending);
	}

	/** @param {FlowObservation} ev @returns {CorrelationMatch | null} */
	observeFlow(ev) {
		const key = flowKey(ev.method, ev.host, ev.port, ev.target);
		const list = this.flowPending.get(key) ?? [];
		list.push({ ...ev, key, seenAt: this.now() });
		this.flowPending.set(key, list);
		this.prune(this.flowPending, key);
		return this.match(key, this.flowPending, this.cdpPending);
	}

	/**
	 * Consumes the oldest candidate from `mine` and its FIFO counterpart
	 * from `other`. Ambiguity = more than one distinct tab in the CDP
	 * side's candidates for this key.
	 * @param {string} key
	 * @param {Map<string, Array<any>>} mine
	 * @param {Map<string, Array<any>>} other
	 * @returns {CorrelationMatch | null}
	 */
	match(key, mine, other) {
		this.prune(other, key);
		const myQueue = mine.get(key);
		const otherQueue = other.get(key);
		if (myQueue === undefined || otherQueue === undefined) return null;
		if (myQueue.length === 0 || otherQueue.length === 0) return null;
		const late = /** @type {any} */ (myQueue.shift());
		const early = /** @type {any} */ (otherQueue.shift());
		if (myQueue.length === 0) mine.delete(key);
		if (otherQueue.length === 0) other.delete(key);
		// cdp info always comes from the CDP side of the pair, whichever
		// queue it sat in
		const cdp = /** @type {CdpRequestObservation} */ (
			late.tabId !== undefined || late.requestId !== undefined ? late : early
		);
		const flow = /** @type {FlowObservation} */ (
			late.flowId !== undefined ? late : early
		);
		// ambiguity: distinct tabs still pending under this key
		const tabs = new Set(
			[...(this.cdpPending.get(key) ?? []), cdp]
				.map((c) => c?.tabId ?? null)
				.filter((t) => t !== null),
		);
		return {
			kind: "correlation",
			flowId: flow.flowId,
			tabId: cdp.tabId ?? null,
			frameId: cdp.frameId ?? null,
			requestId: cdp.requestId ?? null,
			resourceType: cdp.resourceType ?? null,
			initiator: cdp.initiator ?? null,
			confidence: tabs.size > 1 ? 0.4 : 0.9,
		};
	}

	/** Drops all pending observations (browser closed, db reset). */
	clear() {
		this.cdpPending.clear();
		this.flowPending.clear();
	}
}
