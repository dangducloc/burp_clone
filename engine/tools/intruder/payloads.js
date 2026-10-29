/**
 * Payload sources and processors (M9).
 *
 * A payload *set* is an ordered list of strings. Three sources produce one:
 *
 *   manual — values pasted into the UI
 *   range  — an inclusive integer range ("1".."1000")
 *   file   — one payload per line, read from the payload directory
 *
 * A *processor* transforms every payload of a set before it is substituted:
 * prefix, suffix, then one encoder and one hasher. The order is fixed and
 * documented so a job can be reproduced exactly from its stored config.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

/**
 * @typedef {Object} ManualSource
 * @property {"manual"} type
 * @property {string[]} values
 */

/**
 * @typedef {Object} RangeSource
 * @property {"range"} type
 * @property {number} from
 * @property {number} to
 * @property {number} [step]
 */

/**
 * @typedef {Object} FileSource
 * @property {"file"} type
 * @property {string} path - relative to the payload directory
 */

/**
 * @typedef {ManualSource | RangeSource | FileSource} PayloadSource
 */

/**
 * @typedef {Object} Processors
 * @property {string} [prefix]
 * @property {string} [suffix]
 * @property {"none" | "url" | "base64" | "hex"} [encode]
 * @property {"none" | "md5" | "sha1" | "sha256"} [hash]
 */

/** Maximum payloads a single set may contain — the UI cannot show more. */
export const MAX_PAYLOADS = 100_000;

/** Maximum bytes a payload file may have. */
export const MAX_PAYLOAD_FILE_BYTES = 8 * 1024 * 1024;

/**
 * Thrown when a payload source cannot be read or is out of bounds.
 */
export class PayloadError extends Error {
	/**
	 * @param {string} message
	 */
	constructor(message) {
		super(message);
		this.name = "PayloadError";
	}
}

/**
 * @typedef {Object} PayloadEnv
 * @property {string} payloadDir - directory holding payload files
 */

/**
 * Reads a payload file from the payload directory.
 *
 * The path is resolved against `payloadDir` and must stay inside it — a
 * payload file is user input, and an Intruder job must never be able to
 * read arbitrary files off the disk.
 * @param {FileSource} source
 * @param {PayloadEnv} env
 * @returns {string[]} one payload per non-empty line
 */
function readFileSource(source, env) {
	if (isAbsolute(source.path)) {
		throw new PayloadError(
			`payload file must be relative to the payload directory: ${source.path}`,
		);
	}
	const dir = resolve(env.payloadDir);
	const full = resolve(dir, source.path);
	const rel = relative(dir, full);
	if (rel.startsWith("..") || isAbsolute(rel)) {
		throw new PayloadError(
			`payload file escapes the payload directory: ${source.path}`,
		);
	}
	let text;
	try {
		text = readFileSync(full, "utf8");
	} catch (err) {
		throw new PayloadError(
			`cannot read payload file ${source.path}: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	if (Buffer.byteLength(text, "utf8") > MAX_PAYLOAD_FILE_BYTES) {
		throw new PayloadError(`payload file is too large: ${source.path}`);
	}
	return text
		.split("\n")
		.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line))
		.filter((line) => line !== "");
}

/**
 * Expands a payload source into its list of payload strings.
 * @param {PayloadSource} source
 * @param {PayloadEnv} env
 * @returns {string[]}
 */
export function expandSource(source, env) {
	/** @type {string[]} */
	let values;
	if (source.type === "manual") {
		values = [...source.values];
	} else if (source.type === "range") {
		const step = source.step ?? 1;
		if (!Number.isInteger(source.from) || !Number.isInteger(source.to)) {
			throw new PayloadError("range bounds must be integers");
		}
		if (step <= 0) throw new PayloadError("range step must be positive");
		const size = Math.abs(source.to - source.from);
		if (Math.floor(size / step) + 1 > MAX_PAYLOADS) {
			throw new PayloadError(
				`range expands to more than ${MAX_PAYLOADS} payloads`,
			);
		}
		values = [];
		const dir = source.to >= source.from ? 1 : -1;
		for (
			let n = source.from;
			dir > 0 ? n <= source.to : n >= source.to;
			n += dir * step
		) {
			values.push(String(n));
		}
	} else {
		values = readFileSource(source, env);
	}
	if (values.length > MAX_PAYLOADS) {
		throw new PayloadError(`payload set exceeds ${MAX_PAYLOADS} entries`);
	}
	return values;
}

/**
 * @param {string} value
 * @returns {string}
 */
function urlEncode(value) {
	return encodeURIComponent(value);
}

/**
 * Applies the processors to one payload.
 *
 * Order: prefix → suffix → encode → hash. Fixing the order keeps a job
 * reproducible from the stored config alone.
 * @param {string} value
 * @param {Processors} processors
 * @returns {string}
 */
export function applyProcessors(value, processors) {
	let out = value;
	if (processors.prefix !== undefined && processors.prefix !== "") {
		out = processors.prefix + out;
	}
	if (processors.suffix !== undefined && processors.suffix !== "") {
		out = out + processors.suffix;
	}
	const encode = processors.encode ?? "none";
	if (encode === "url") {
		out = urlEncode(out);
	} else if (encode === "base64") {
		out = Buffer.from(out, "utf8").toString("base64");
	} else if (encode === "hex") {
		out = Buffer.from(out, "utf8").toString("hex");
	}
	const hash = processors.hash ?? "none";
	if (hash === "md5") {
		out = createHash("md5").update(out, "utf8").digest("hex");
	} else if (hash === "sha1") {
		out = createHash("sha1").update(out, "utf8").digest("hex");
	} else if (hash === "sha256") {
		out = createHash("sha256").update(out, "utf8").digest("hex");
	}
	return out;
}

/**
 * Applies the processors to a whole payload set.
 * @param {string[]} values
 * @param {Processors} processors
 * @returns {string[]}
 */
export function applyProcessorsToSet(values, processors) {
	return values.map((value) => applyProcessors(value, processors));
}
