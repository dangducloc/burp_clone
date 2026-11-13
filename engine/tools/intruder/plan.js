// Intruder request planning (extracted from manager.js so no file crosses the
// 400-line rule; re-exported from ./manager.js).

/**
 * @typedef {Object} PlannedRequest
 * @property {number} seq - position in the attack order
 * @property {number} position - the template position being attacked (-1 = all)
 * @property {Array<string | undefined>} values - one value per template position
 * @property {string} label - the payload as shown in the results table
 */

/**
 * Expands the payload sets into the ordered list of requests.
 *
 * Sniper: the first payload set is used, one template position at a time —
 * the other positions keep their literal text.
 *
 * Pitchfork: with a single payload set, that set is injected into every
 * position at once. With several sets, set *i* feeds position *i* and the
 * sets are zipped — the longest set decides the request count and shorter
 * sets are cycled (like Burp), so one username with a password list still
 * tries every password.
 *
 * Cluster bomb: set *i* feeds position *i* and every combination is fired —
 * the product of the set sizes, like Burp (a 3x4 pair of sets plans 12
 * requests). The last position cycles fastest, so the request order reads
 * like an odometer. A position with no set of its own keeps its literal
 * text, and a position whose set is empty fires nothing (a set with no
 * payloads cannot be tried).
 * @param {"sniper" | "pitchfork" | "clusterbomb"} mode
 * @param {string[][]} sets - expanded payload sets
 * @param {number} positions - number of template positions
 * @returns {PlannedRequest[]}
 */
export function planRequests(mode, sets, positions) {
	/** @type {PlannedRequest[]} */
	const planned = [];
	if (positions === 0) return planned;
	if (mode === "sniper") {
		const set = sets[0] ?? [];
		for (let pos = 0; pos < positions; pos++) {
			for (const payload of set) {
				/** @type {Array<string | undefined>} */
				const values = [];
				for (let p = 0; p < positions; p++) {
					values.push(p === pos ? payload : undefined);
				}
				planned.push({
					seq: planned.length,
					position: pos,
					values,
					label: payload,
				});
			}
		}
		return planned;
	}
	if (mode === "clusterbomb") {
		// one set per position: the ones that have a set participate in the
		// odometer, the rest keep their literal text
		/** @type {Array<{ position: number, set: string[] }>} */
		const covered = [];
		for (let p = 0; p < positions; p++) {
			const set = sets[p];
			if (set === undefined) continue;
			if (set.length === 0) return planned; // an empty set fires nothing
			covered.push({ position: p, set });
		}
		if (covered.length === 0) return planned;
		/** @type {Map<number, number>} */
		const counters = new Map(covered.map((c) => [c.position, 0]));
		for (;;) {
			/** @type {Array<string | undefined>} */
			const values = [];
			/** @type {string[]} */
			const labels = [];
			for (let p = 0; p < positions; p++) {
				const set = sets[p];
				if (set === undefined) {
					values.push(undefined);
					continue;
				}
				const value = set[counters.get(p) ?? 0] ?? "";
				values.push(value);
				labels.push(value);
			}
			planned.push({
				seq: planned.length,
				position: -1,
				values,
				label: labels.join(" | "),
			});
			// odometer: the last covered position cycles fastest
			let carry = true;
			for (let k = covered.length - 1; k >= 0 && carry; k--) {
				const c = /** @type {{ position: number, set: string[] }} */ (
					covered[k]
				);
				const next = (counters.get(c.position) ?? 0) + 1;
				if (next < c.set.length) {
					counters.set(c.position, next);
					carry = false;
				} else {
					counters.set(c.position, 0);
				}
			}
			if (carry) break;
		}
		return planned;
	}
	if (sets.length <= 1) {
		const set = sets[0] ?? [];
		for (const payload of set) {
			planned.push({
				seq: planned.length,
				position: -1,
				values: Array.from({ length: positions }, () => payload),
				label: payload,
			});
		}
		return planned;
	}
	const count = Math.max(...sets.map((s) => s.length));
	for (let i = 0; i < count; i++) {
		/** @type {Array<string | undefined>} */
		const values = [];
		/** @type {string[]} */
		const labels = [];
		for (let p = 0; p < positions; p++) {
			const set = sets[p] ?? [];
			const value = set.length === 0 ? "" : set[i % set.length];
			values.push(value);
			labels.push(value);
		}
		planned.push({
			seq: planned.length,
			position: -1,
			values,
			label: labels.join(" | "),
		});
	}
	return planned;
}
