import { parseRequest, parseResponse } from "../../engine/http/parser.js";
import { serialize } from "../../engine/http/serializer.js";

/**
 * Jazzer.js fuzz target for the lenient HTTP parser (M1).
 *
 * Invariants for arbitrary input:
 * 1. parsing never throws
 * 2. headEnd/end stay within input bounds, headEnd <= end
 * 3. serialize(parse(buf)) reproduces buf.subarray(0, parsed.end) byte-for-byte
 *
 * @param {Buffer} data
 */
export function fuzz(data) {
	const req = parseRequest(data, { defaultBody: "until-close" });
	checkInvariants(data, req);
	const res = parseResponse(data);
	checkInvariants(data, res);
}

/**
 * @param {Buffer} data
 * @param {import("../../engine/http/model.js").HttpHead} parsed
 */
function checkInvariants(data, parsed) {
	if (
		!Number.isInteger(parsed.headEnd) ||
		parsed.headEnd < 0 ||
		parsed.headEnd > data.length
	) {
		throw new Error(
			`headEnd out of bounds: ${parsed.headEnd} for ${inputLength(data)}`,
		);
	}
	if (
		!Number.isInteger(parsed.end) ||
		parsed.end < 0 ||
		parsed.end > data.length
	) {
		throw new Error(
			`end out of bounds: ${parsed.end} for ${inputLength(data)}`,
		);
	}
	if (parsed.headEnd > parsed.end) {
		throw new Error(`headEnd ${parsed.headEnd} exceeds end ${parsed.end}`);
	}
	const reserialized = serialize(parsed);
	const expected = data.subarray(0, parsed.end);
	if (!reserialized.equals(expected)) {
		throw new Error(
			`round-trip mismatch:\n  input:    ${preview(data)}\n  expected: ${preview(expected)}\n  actual:   ${preview(reserialized)}`,
		);
	}
}

/** @param {Buffer} data @returns {string} */
function preview(data) {
	return data
		.subarray(0, 64)
		.toString("latin1")
		.replace(/[^\x20-\x7e]/g, "?");
}

/** @param {Buffer} data @returns {string} */
function inputLength(data) {
	return `${data.length}B`;
}
