// Request shaping for authorization matrix runs. Credentials supplied by the
// operator live only in the caller's arguments and the bytes sent on the wire;
// they are never copied into matrix results, case notes, or audit params.
import { parseRequest } from "../http/parser.js";
import { serialize } from "../http/serializer.js";

export const CREDENTIAL_HEADERS = new Set([
	"authorization",
	"proxy-authorization",
	"cookie",
	"x-api-key",
]);

/**
 * Removes credential headers while preserving every other head byte and the
 * exact body. The result is the anonymous view of a captured request.
 * @param {Buffer} raw
 * @returns {Buffer}
 */
export function stripCredentials(raw) {
	return rewriteHeaders(raw, (name) => !CREDENTIAL_HEADERS.has(name), []);
}

/**
 * Produces one role's wire bytes: credential headers are stripped first, then
 * role headers are added. A captured baseline can therefore never leak its
 * credentials into a differently privileged replay.
 * @param {Buffer} raw
 * @param {Record<string, string>} roleHeaders
 */
export function withRoleCredentials(raw, roleHeaders) {
	return rewriteHeaders(
		raw,
		(name) => !CREDENTIAL_HEADERS.has(name),
		Object.entries(roleHeaders),
	);
}

/**
 * @param {Buffer} raw
 * @param {(name: string) => boolean} keep
 * @param {Array<[string, string]>} added
 */
function rewriteHeaders(raw, keep, added) {
	const head = parseRequest(raw, { defaultBody: "none" });
	const headers = [
		...head.headers.filter((header) => keep(header.name.toLowerCase())),
		...added.map(([name, value]) => ({
			name,
			value,
			raw: Buffer.from(`${name}: ${value}`, "latin1"),
			eol: Buffer.from("\r\n", "latin1"),
		})),
	];
	return serialize({ ...head, headers });
}
