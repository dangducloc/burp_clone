/**
 * The Comparer (M10): the difference between two requests or two responses.
 *
 * The unit of comparison is one HTTP message (head + body) split into
 * lines. The diff is a classic LCS line diff: unchanged lines are reported
 * as `same`, a replaced line as `changed`, a line only in A as `only-a` and
 * a line only in B as `only-b`.
 *
 * The messages come from the target, so they can be huge and adversarial.
 * Two guards keep the diff cheap: a line cap (beyond it the diff falls back
 * to a positional comparison) and a total row cap (the rows are what the UI
 * renders).
 */

/** Lines per message that still get the full LCS treatment. */
export const COMPARE_MAX_LINES = 1000;

/** Rows returned to the client. */
export const COMPARE_MAX_ROWS = 5000;

/**
 * @typedef {"same" | "changed" | "only-a" | "only-b"} CompareRowType
 */

/**
 * @typedef {Object} CompareRow
 * @property {CompareRowType} type
 * @property {string | null} a - the line in A
 * @property {string | null} b - the line in B
 * @property {number | null} a_index - the 0-based line number in A
 * @property {number | null} b_index - the 0-based line number in B
 */

/**
 * @typedef {Object} CompareSummary
 * @property {boolean} equal
 * @property {number} a_lines
 * @property {number} b_lines
 * @property {number} same
 * @property {number} changed
 * @property {number} only_a
 * @property {number} only_b
 * @property {boolean} truncated - the messages were too long for a full diff
 */

/**
 * @typedef {Object} CompareResult
 * @property {CompareRow[]} rows
 * @property {CompareSummary} summary
 */

/**
 * Splits a message into lines. CRLF and LF both end a line; the CR is
 * dropped so a CRLF message and an LF message compare equal.
 * @param {Buffer} buf
 * @returns {string[]}
 */
export function splitLines(buf) {
	if (buf.length === 0) return [];
	const text = buf.toString("latin1");
	/** @type {string[]} */
	const lines = text.split("\n");
	if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

/**
 * The longest common subsequence of two line arrays, as an edit script.
 * @param {string[]} a
 * @param {string[]} b
 * @returns {CompareRow[]}
 */
function lcsRows(a, b) {
	const n = a.length;
	const m = b.length;
	const width = m + 1;
	const dp = new Uint32Array((n + 1) * width);
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			dp[i * width + j] =
				a[i] === b[j]
					? dp[(i + 1) * width + (j + 1)] + 1
					: Math.max(dp[(i + 1) * width + j], dp[i * width + (j + 1)]);
		}
	}
	/** @type {CompareRow[]} */
	const ops = [];
	let i = 0;
	let j = 0;
	while (i < n && j < m) {
		if (a[i] === b[j]) {
			ops.push({ type: "same", a: a[i], b: b[j], a_index: i, b_index: j });
			i++;
			j++;
		} else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
			ops.push({ type: "only-a", a: a[i], b: null, a_index: i, b_index: null });
			i++;
		} else {
			ops.push({ type: "only-b", a: null, b: b[j], a_index: null, b_index: j });
			j++;
		}
	}
	while (i < n) {
		ops.push({ type: "only-a", a: a[i], b: null, a_index: i, b_index: null });
		i++;
	}
	while (j < m) {
		ops.push({ type: "only-b", a: null, b: b[j], a_index: null, b_index: j });
		j++;
	}
	return ops;
}

/**
 * Merges neighbouring only-a / only-b rows into `changed` rows, so a
 * modified line shows up as one difference instead of a delete plus an
 * insert.
 * @param {CompareRow[]} rows
 * @returns {CompareRow[]}
 */
function mergeChanges(rows) {
	/** @type {CompareRow[]} */
	const out = [];
	let i = 0;
	while (i < rows.length) {
		const row = rows[i];
		if (row === undefined || row.type === "same") {
			if (row !== undefined) out.push(row);
			i++;
			continue;
		}
		// collect the whole run of differences
		/** @type {CompareRow[]} */
		const run = [];
		while (i < rows.length && rows[i]?.type !== "same") {
			const current = rows[i];
			if (current !== undefined) run.push(current);
			i++;
		}
		const aLines = run.filter((r) => r.a !== null);
		const bLines = run.filter((r) => r.b !== null);
		const pairs = Math.min(aLines.length, bLines.length);
		for (let p = 0; p < pairs; p++) {
			const a = aLines[p];
			const b = bLines[p];
			if (a === undefined || b === undefined) continue;
			out.push({
				type: "changed",
				a: a.a,
				b: b.b,
				a_index: a.a_index,
				b_index: b.b_index,
			});
		}
		for (let p = pairs; p < aLines.length; p++) {
			const a = aLines[p];
			if (a !== undefined) out.push(a);
		}
		for (let p = pairs; p < bLines.length; p++) {
			const b = bLines[p];
			if (b !== undefined) out.push(b);
		}
	}
	return out;
}

/**
 * Compares two messages.
 * @param {Buffer} a
 * @param {Buffer} b
 * @returns {CompareResult}
 */
export function compareMessages(a, b) {
	const aLines = splitLines(a);
	const bLines = splitLines(b);
	const truncated =
		aLines.length > COMPARE_MAX_LINES || bLines.length > COMPARE_MAX_LINES;
	/** @type {CompareRow[]} */
	let rows;
	if (truncated) {
		// too long for the LCS: compare position by position
		rows = [];
		const len = Math.max(aLines.length, bLines.length);
		for (let i = 0; i < len; i++) {
			const left = aLines[i];
			const right = bLines[i];
			if (left === right) {
				rows.push({ type: "same", a: left, b: right, a_index: i, b_index: i });
			} else if (left === undefined) {
				rows.push({
					type: "only-b",
					a: null,
					b: right,
					a_index: null,
					b_index: i,
				});
			} else if (right === undefined) {
				rows.push({
					type: "only-a",
					a: left,
					b: null,
					a_index: i,
					b_index: null,
				});
			} else {
				rows.push({
					type: "changed",
					a: left,
					b: right,
					a_index: i,
					b_index: i,
				});
			}
		}
	} else {
		rows = mergeChanges(lcsRows(aLines, bLines));
	}
	/** @type {CompareSummary} */
	const summary = {
		equal: true,
		a_lines: aLines.length,
		b_lines: bLines.length,
		same: 0,
		changed: 0,
		only_a: 0,
		only_b: 0,
		truncated,
	};
	for (const row of rows) {
		if (row.type === "same") summary.same += 1;
		else if (row.type === "changed") summary.changed += 1;
		else if (row.type === "only-a") summary.only_a += 1;
		else summary.only_b += 1;
	}
	summary.equal =
		summary.changed === 0 && summary.only_a === 0 && summary.only_b === 0;
	return { rows: rows.slice(0, COMPARE_MAX_ROWS), summary };
}
