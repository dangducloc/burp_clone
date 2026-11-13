/**
 * The scanner's plan (post-MVP backlog: lightweight active scanner).
 *
 * Two jobs: find the places in a captured request where a value can be probed
 * (insertion points), and turn "these points × these checks" into the ordered
 * list of requests plus the hash the user confirms.
 *
 * Insertion points are byte offsets into the raw request, so rendering a
 * probe is a splice plus a Content-Length resync — no re-serialization, and
 * no header can be dropped or reordered on the way (ADR-2: the bytes are the
 * truth). One probe touches exactly one point, the way Sniper does on the
 * Intruder's tool path.
 */

import { createHash } from "node:crypto";
import { parseRequest, resolveTarget } from "../../http/parser.js";
import { syncContentLength } from "../../http/serializer.js";

/** Insertion points one scan may touch; a page with more is a mistake. */
export const MAX_INSERTION_POINTS = 50;

/** Payloads one scan may send, even when the caller asks for more. */
export const HARD_MAX_REQUESTS = 5000;

/** Default budget, and the one the UI offers first. */
export const DEFAULT_MAX_REQUESTS = 200;

/** Content types whose body this module can read parameters out of. */
const FORM_TYPES = /application\/x-www-form-urlencoded/i;
const JSON_TYPES = /(application|text)\/(\w+\+)?json/i;

/**
 * @typedef {Object} InsertionPoint
 * @property {string} id - stable within one request (`query.q`, `body.user#2`)
 * @property {"query" | "body" | "json" | "header"} location
 * @property {string} name
 * @property {string} original - the value as captured
 * @property {number} start - byte offset of the value in the raw request
 * @property {number} end
 */

/**
 * @typedef {Object} RequestTarget
 * @property {"http" | "https"} scheme
 * @property {string} host
 * @property {number} port
 * @property {string} method
 * @property {string} target
 */

/**
 * @typedef {Object} PlanStep
 * @property {number} seq
 * @property {string} pointId
 * @property {string} checkId
 * @property {string} payload
 * @property {string} label
 */

/**
 * @typedef {Object} ScanPlan
 * @property {PlanStep[]} steps
 * @property {number} total
 * @property {InsertionPoint[]} points
 * @property {string[]} checks
 * @property {RequestTarget} target
 * @property {number} baseline - requests the baseline adds (always 1)
 * @property {string} hash
 */

/**
 * @param {string} value
 * @returns {string}
 */
function safeDecode(value) {
	try {
		return decodeURIComponent(value.replaceAll("+", " "));
	} catch {
		return value;
	}
}

/**
 * `a=1&b=2` pairs with the value's byte range. A pair without `=` (a bare
 * flag) has nothing to probe and is skipped.
 * @param {string} text
 * @param {number} base - offset of `text` inside the raw request
 * @returns {Array<{ name: string, value: string, start: number, end: number }>}
 */
function paramPairs(text, base) {
	const out = [];
	let offset = 0;
	for (const chunk of text.split("&")) {
		const eq = chunk.indexOf("=");
		if (eq > 0) {
			out.push({
				name: safeDecode(chunk.slice(0, eq)),
				value: chunk.slice(eq + 1),
				start: base + offset + eq + 1,
				end: base + offset + chunk.length,
			});
		}
		offset += chunk.length + 1;
	}
	return out;
}

/**
 * String values of a JSON body, with their byte ranges (the `d` flag gives
 * exact group indices, so an escaped value is spliced over correctly).
 * @param {string} text
 * @param {number} base
 * @returns {Array<{ name: string, value: string, start: number, end: number }>}
 */
function jsonStringValues(text, base) {
	const out = [];
	const rx = /"([A-Za-z0-9_.-]{1,64})"[ \t]*:[ \t]*"((?:[^"\\]|\\.)*)"/dg;
	for (const match of text.matchAll(rx)) {
		const span = match.indices?.[2];
		if (span === undefined) continue;
		out.push({
			name: match[1] ?? "",
			value: match[2] ?? "",
			start: base + span[0],
			end: base + span[1],
		});
	}
	return out;
}

/**
 * @param {string[]} lines - request head lines (request line first)
 * @param {string} name
 * @returns {string | null}
 */
function headerFromLines(lines, name) {
	const prefix = `${name}:`.toLowerCase();
	const line = lines.find((l) => l.toLowerCase().startsWith(prefix));
	if (line === undefined) return null;
	const colon = line.indexOf(":");
	return colon === -1 ? null : line.slice(colon + 1).trim();
}

/**
 * The places in a captured request a payload can be spliced into: query
 * parameters, form or JSON body values, and the `Referer` header (the classic
 * reflected/redirect input). Nothing else — headers like `Host` or
 * `Content-Length` are structural, and probing them is how a "scanner" breaks
 * a request instead of testing it.
 * @param {Buffer} raw
 * @returns {InsertionPoint[]}
 */
export function extractInsertionPoints(raw) {
	const text = raw.toString("latin1");
	const headEnd = text.indexOf("\r\n\r\n");
	if (headEnd === -1) return [];
	const headText = text.slice(0, headEnd);
	const lines = headText.split("\r\n");
	const requestLine = lines[0] ?? "";
	const lineMatch = /^([A-Za-z]+)[ \t]+(\S+)[ \t]+HTTP\//.exec(requestLine);
	if (lineMatch === null) return [];
	const method = lineMatch[1] ?? "";
	const target = lineMatch[2] ?? "";

	/** @type {Set<string>} */
	const used = new Set();
	/** @type {InsertionPoint[]} */
	const points = [];
	/**
	 * @param {"query" | "body" | "json" | "header"} location
	 * @param {string} name
	 * @param {string} value
	 * @param {number} start
	 * @param {number} end
	 */
	const add = (location, name, value, start, end) => {
		if (points.length >= MAX_INSERTION_POINTS) return;
		let id = `${location}.${name}`;
		let n = 2;
		while (used.has(id)) {
			id = `${location}.${name}#${n}`;
			n += 1;
		}
		used.add(id);
		points.push({ id, location, name, original: value, start, end });
	};

	const queryAt = target.indexOf("?");
	if (queryAt !== -1) {
		// the query starts after "METHOD SP" + the part of the target before "?"
		const queryStart = method.length + 1 + queryAt + 1;
		for (const pair of paramPairs(target.slice(queryAt + 1), queryStart)) {
			add("query", pair.name, pair.value, pair.start, pair.end);
		}
	}

	const refererAt = lines.findIndex((l) => /^referer:/i.test(l));
	if (refererAt !== -1) {
		const line = lines[refererAt] ?? "";
		const colon = line.indexOf(":");
		const rawValue = colon === -1 ? "" : line.slice(colon + 1);
		const leading = rawValue.length - rawValue.trimStart().length;
		let lineStart = 0;
		for (let i = 0; i < refererAt; i++) {
			lineStart += (lines[i] ?? "").length + 2; // CRLF
		}
		const value = rawValue.trim();
		const start = lineStart + colon + 1 + leading;
		add("header", "referer", value, start, start + value.length);
	}

	if (headEnd + 4 < text.length) {
		const bodyStart = headEnd + 4;
		const body = text.slice(bodyStart);
		const contentType = headerFromLines(lines, "content-type") ?? "";
		if (JSON_TYPES.test(contentType)) {
			for (const pair of jsonStringValues(body, bodyStart)) {
				add("json", pair.name, pair.value, pair.start, pair.end);
			}
		} else if (FORM_TYPES.test(contentType) || body.includes("=")) {
			for (const pair of paramPairs(body, bodyStart)) {
				add("body", pair.name, pair.value, pair.start, pair.end);
			}
		}
	}
	return points;
}

/**
 * Renders the probe: the request with one point's value replaced, re-framed.
 * @param {Buffer} raw
 * @param {InsertionPoint} point
 * @param {string} payload
 * @returns {Buffer}
 */
export function renderProbe(raw, point, payload) {
	const text = raw.toString("latin1");
	const spliced = `${text.slice(0, point.start)}${payload}${text.slice(point.end)}`;
	return syncContentLength(Buffer.from(spliced, "latin1"), {
		addIfMissing: true,
	});
}

/**
 * The method/host/port/target of a captured request, or null when the request
 * has no resolvable target (no Host header, no absolute form).
 * @param {Buffer} raw
 * @returns {RequestTarget | null}
 */
export function describeRequest(raw) {
	const req = parseRequest(raw);
	const target = resolveTarget(req);
	if (target === null) return null;
	return {
		scheme: req.target?.startsWith("https://") ? "https" : "http",
		host: target.host,
		port: target.port,
		method: req.method ?? "GET",
		target: target.path,
	};
}

/**
 * The hash of a plan, and the thing the user confirms: it covers the target,
 * the exact insertion points (by id and byte range) and every step, so a plan
 * cannot change between "yes, scan that" and the first payload.
 * @param {Omit<ScanPlan, "hash" | "baseline">} plan
 * @returns {string}
 */
export function hashPlan(plan) {
	const canonical = JSON.stringify({
		scheme: plan.target.scheme,
		host: plan.target.host,
		port: plan.target.port,
		method: plan.target.method,
		target: plan.target.target,
		points: plan.points.map((p) => `${p.id}@${p.start}-${p.end}`),
		steps: plan.steps.map((s) => `${s.pointId}|${s.checkId}|${s.payload}`),
	});
	return createHash("sha256").update(canonical).digest("hex");
}

/**
 * Builds the plan: one probe per (point, check, payload), grouped by point so
 * the results read in request order.
 * @param {object} opts
 * @param {Buffer} opts.raw - the request to probe
 * @param {InsertionPoint[]} opts.points
 * @param {import("./checks.js").ScannerCheck[]} opts.checks
 * @param {RequestTarget} opts.target
 * @returns {ScanPlan}
 */
export function buildPlan(opts) {
	/** @type {PlanStep[]} */
	const steps = [];
	for (const point of opts.points) {
		for (const check of opts.checks) {
			for (const payload of check.payloads) {
				steps.push({
					seq: steps.length,
					pointId: point.id,
					checkId: check.id,
					payload,
					label: `${point.location}:${point.name}`,
				});
			}
		}
	}
	const base = {
		steps,
		total: steps.length,
		points: opts.points,
		checks: opts.checks.map((check) => check.id),
		target: opts.target,
	};
	return { ...base, baseline: 1, hash: hashPlan(base) };
}
