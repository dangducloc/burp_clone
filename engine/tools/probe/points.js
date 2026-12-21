// Request insertion points for the structured mutations.
//
// This is intentionally local and small: query values, path segments,
// urlencoded form values, JSON string values and the Referer header. It is not
// an active scanner; it only describes where the next approved request may
// safely change one value.

import { findHeader } from "../../http/model.js";
import { parseRequest } from "../../http/parser.js";
import { syncContentLength } from "../../http/serializer.js";

/** Insertion points one mutation may choose from. */
export const MAX_INSERTION_POINTS = 50;

const FORM_TYPES = /application\/x-www-form-urlencoded/i;
const JSON_TYPES = /(application|text)\/(\w+\+)?json/i;

/**
 * @typedef {Object} InsertionPoint
 * @property {string} id
 * @property {"query" | "body" | "json" | "header" | "path"} location
 * @property {string} name
 * @property {string} original
 * @property {number} start
 * @property {number} end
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
 * @param {string} text
 * @param {number} base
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
 * Stable ids and byte ranges of values a structured mutation may replace.
 * @param {Buffer} raw
 * @returns {InsertionPoint[]}
 */
export function extractInsertionPoints(raw) {
	const text = raw.toString("latin1");
	const headEnd = text.indexOf("\r\n\r\n");
	if (headEnd === -1) return [];
	const headText = text.slice(0, headEnd);
	const lines = headText.split("\r\n");
	const lineMatch = /^([A-Za-z]+)[ \t]+(\S+)[ \t]+HTTP\//.exec(lines[0] ?? "");
	if (lineMatch === null) return [];
	const method = lineMatch[1] ?? "";
	const target = lineMatch[2] ?? "";
	/** @type {Set<string>} */
	const used = new Set();
	/** @type {InsertionPoint[]} */
	const points = [];
	/**
	 * @param {"query" | "body" | "json" | "header" | "path"} location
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
		const queryStart = method.length + 1 + queryAt + 1;
		for (const pair of paramPairs(target.slice(queryAt + 1), queryStart)) {
			add("query", pair.name, pair.value, pair.start, pair.end);
		}
	}

	// Path segments (Stage 2.6): origin-form targets only. Each positional
	// segment is one point (`path.0`, `path.1`, …); empty segments keep the
	// byte structure intact and are skipped as points.
	if (target.startsWith("/")) {
		const pathPart = queryAt === -1 ? target : target.slice(0, queryAt);
		const pathStart = method.length + 1;
		let offset = 1; // skip the leading slash
		let index = 0;
		for (const segment of pathPart.slice(1).split("/")) {
			const segmentStart = pathStart + offset;
			if (segment.length > 0) {
				add(
					"path",
					String(index),
					segment,
					segmentStart,
					segmentStart + segment.length,
				);
			}
			offset += segment.length + 1;
			index += 1;
		}
	}

	const referer = findHeader(
		lines.slice(1).map((line) => {
			const colon = line.indexOf(":");
			return {
				name: colon === -1 ? "" : line.slice(0, colon).trim(),
				value: colon === -1 ? "" : line.slice(colon + 1).trim(),
				raw: Buffer.from(line, "latin1"),
				eol: Buffer.alloc(0),
			};
		}),
		"referer",
	);
	if (referer !== null) {
		const refererAt = lines.findIndex((line) => /^referer:/i.test(line));
		const line = lines[refererAt] ?? "";
		const colon = line.indexOf(":");
		const rawValue = colon === -1 ? "" : line.slice(colon + 1);
		const leading = rawValue.length - rawValue.trimStart().length;
		let lineStart = 0;
		for (let i = 0; i < refererAt; i++) {
			lineStart += (lines[i] ?? "").length + 2;
		}
		const value = rawValue.trim();
		const start = lineStart + colon + 1 + leading;
		add("header", "referer", value, start, start + value.length);
	}

	if (headEnd + 4 < text.length) {
		const bodyStart = headEnd + 4;
		const body = text.slice(bodyStart);
		const parsed = parseRequest(raw, { defaultBody: "none" });
		const contentType = findHeader(parsed.headers, "content-type") ?? "";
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
 * Replaces one point's exact byte range and resyncs Content-Length.
 * @param {Buffer} raw
 * @param {InsertionPoint} point
 * @param {string} value
 * @returns {Buffer}
 */
export function renderProbe(raw, point, value) {
	const text = raw.toString("latin1");
	const spliced = `${text.slice(0, point.start)}${value}${text.slice(point.end)}`;
	return syncContentLength(Buffer.from(spliced, "latin1"), {
		addIfMissing: true,
	});
}
