import { unchunk } from "../../http/decode.js";
import { findHeader } from "../../http/model.js";
import { parseRequest } from "../../http/parser.js";

/**
 * Export of a raw request to curl / Python requests (M12).
 *
 * The raw bytes are the source of truth (ADR-2): both exporters reproduce the
 * *exact* wire form.
 *
 * - Duplicate headers stay duplicates (repeated `-H` / a list of tuples).
 * - The body travels base64-encoded and is decoded by the target tool, so
 *   binary bytes survive the trip (a latin1 string would be mangled by the
 *   shell/UTF-8 source file).
 * - A chunked request is de-chunked and the `Transfer-Encoding` header is
 *   dropped — the exported request is framed by the tool itself, otherwise
 *   the origin would see the body twice-framed.
 * - `Host` and `Content-Length` are left out: the URL carries the authority
 *   and the tool computes the length.
 */

/** Headers the target tool frames itself. */
const SKIP_HEADERS = new Set(["content-length", "host", "transfer-encoding"]);

/**
 * Default port for a scheme.
 * @param {"http" | "https"} scheme
 */
function defaultPort(scheme) {
	return scheme === "https" ? 443 : 80;
}

/**
 * Splits an authority into host and port, keeping IPv6 literals intact.
 * @param {string} authority
 * @returns {{ host: string, port: number | null }}
 */
function splitAuthority(authority) {
	if (authority.startsWith("[")) {
		// IPv6 literal: [::1] or [::1]:8080
		const close = authority.indexOf("]");
		if (close === -1) return { host: authority, port: null };
		const host = authority.slice(0, close + 1);
		const rest = authority.slice(close + 1);
		const port = rest.startsWith(":") ? Number(rest.slice(1)) : null;
		return { host, port: Number.isFinite(port) ? port : null };
	}
	const colon = authority.lastIndexOf(":");
	if (colon === -1) return { host: authority, port: null };
	const port = Number(authority.slice(colon + 1));
	if (!Number.isFinite(port)) return { host: authority, port: null };
	return { host: authority.slice(0, colon), port };
}

/**
 * Rebuilds the absolute URL from a parsed request the way the sender routes
 * it. An absolute-form target (proxy style) carries its own scheme and
 * authority and wins over the Host header.
 * @param {import("../../http/model.js").HttpHead} req
 * @param {"http" | "https"} fallbackScheme
 */
function buildUrl(req, fallbackScheme) {
	const target = req.target ?? "/";
	const absolute = /^(https?):\/\/([^/\s]+)(\/.*)?$/i.exec(target);
	if (absolute !== null) {
		const scheme = /** @type {"http" | "https"} */ (absolute[1].toLowerCase());
		const { host, port } = splitAuthority(absolute[2]);
		const effectivePort = port ?? defaultPort(scheme);
		const portPart =
			effectivePort === defaultPort(scheme) ? "" : `:${effectivePort}`;
		return `${scheme}://${host}${portPart}${absolute[3] ?? "/"}`;
	}
	const hostHeader = findHeader(req.headers, "host") ?? "";
	const { host, port } = splitAuthority(hostHeader);
	const effectivePort = port ?? defaultPort(fallbackScheme);
	const portPart =
		effectivePort === defaultPort(fallbackScheme) ? "" : `:${effectivePort}`;
	return `${fallbackScheme}://${host}${portPart}${target}`;
}

/**
 * Single-quotes a string for POSIX shells ('\'' → '\'\\\'\'').
 * @param {string} s
 */
function shQuote(s) {
	return `'${s.replaceAll("'", "'\\''")}'`;
}

/**
 * Quotes a shell argument only when it needs it — plain tokens stay readable.
 * @param {string} s
 */
function shellArg(s) {
	return /^[A-Za-z0-9._@%+=:/-]+$/.test(s) ? s : shQuote(s);
}

/**
 * Header lines of the request, minus the ones the tool frames itself.
 * @param {import("../../http/model.js").HttpHead} req
 */
function exportHeaders(req) {
	return req.headers
		.filter((h) => !SKIP_HEADERS.has(h.name.toLowerCase()))
		.map((h) => `${h.name}: ${h.value}`);
}

/**
 * The request body, de-chunked when needed (the exported request is framed
 * by the tool, so the chunk framing must not survive).
 * @param {import("../../http/model.js").HttpHead} req
 * @param {Buffer} reqBytes
 */
function exportBody(req, reqBytes) {
	const body = reqBytes.subarray(req.headEnd);
	if (body.length === 0) return Buffer.alloc(0);
	if (req.bodyKind === "chunked") return unchunk(body).body;
	return body;
}

/**
 * Exports a raw request to an equivalent curl command.
 * @param {Buffer} reqBytes - full wire request (head + body)
 * @param {{ scheme?: "http" | "https" }} [opts]
 * @returns {string}
 */
export function toCurl(reqBytes, opts = {}) {
	const scheme = opts.scheme ?? "http";
	const req = parseRequest(reqBytes);
	const url = buildUrl(req, scheme);
	const body = exportBody(req, reqBytes);

	const flags = ["-i", "-X", shellArg(req.method ?? "GET")];
	// the proxy's leaf certificates are self-signed — the lab needs -k
	if (scheme === "https") flags.push("-k");
	const curlArgs = flags.join(" ");
	const headers = exportHeaders(req);
	const head =
		body.length > 0
			? // base64 keeps the bytes exact; decode before piping into curl
				// (`base64 -d` on GNU coreutils, `base64 -D` on macOS)
				`printf '%s' ${shQuote(body.toString("base64"))} | base64 -d | curl ${curlArgs} ${shQuote(url)}`
			: `curl ${curlArgs} ${shQuote(url)}`;
	const lines = [head];
	for (const header of headers) {
		lines.push(`  -H ${shQuote(header)}`);
	}
	if (body.length > 0) {
		lines.push("  --data-binary @-");
	}
	return lines.join(" \\\n");
}

/**
 * Exports a raw request to an equivalent Python `requests` snippet.
 * @param {Buffer} reqBytes
 * @param {{ scheme?: "http" | "https" }} [opts]
 * @returns {string}
 */
export function toPython(reqBytes, opts = {}) {
	const scheme = opts.scheme ?? "http";
	const req = parseRequest(reqBytes);
	const url = buildUrl(req, scheme);
	const body = exportBody(req, reqBytes);
	const headers = /** @type {Array<[string, string]>} */ (
		exportHeaders(req).map((h) => {
			const idx = h.indexOf(":");
			return [h.slice(0, idx).trim(), h.slice(idx + 1).trim()];
		})
	);
	// requests folds headers into a dict — duplicates would be lost, so the
	// duplicate case goes through http.client, which keeps every header line
	if (hasDuplicateHeaderNames(headers)) {
		return toPythonHttpClient(req, scheme, headers, body);
	}

	const out = ["import base64", "import requests", ""];
	out.push(`url = ${JSON.stringify(url)}`);
	out.push(`headers = ${JSON.stringify(headers)}`);
	out.push("r = requests.request(");
	out.push(`    ${JSON.stringify(req.method ?? "GET")},`);
	out.push("    url,");
	out.push("    headers=headers,");
	if (body.length > 0) {
		out.push(
			`    data=base64.b64decode(${JSON.stringify(body.toString("base64"))}),`,
		);
	}
	out.push("    verify=False,  # lab / MITM proxy");
	out.push(")");
	out.push("print(r.status_code)");
	out.push("print(r.text)");
	return out.join("\n");
}

/**
 * @param {Array<[string, string]>} headers
 */
function hasDuplicateHeaderNames(headers) {
	const seen = new Set();
	for (const [name] of headers) {
		const key = name.toLowerCase();
		if (seen.has(key)) return true;
		seen.add(key);
	}
	return false;
}

/**
 * Python snippet that sends the request over http.client — duplicate headers
 * survive, the body bytes stay exact.
 * @param {import("../../http/model.js").HttpHead} req
 * @param {"http" | "https"} scheme
 * @param {Array<[string, string]>} headers
 * @param {Buffer} body
 */
function toPythonHttpClient(req, scheme, headers, body) {
	const target = req.target ?? "/";
	// an absolute-form target carries its own authority
	const absolute = /^(https?):\/\/([^/\s]+)(\/.*)?$/i.exec(target);
	const hostHeader = findHeader(req.headers, "host") ?? "";
	const authority = absolute !== null ? absolute[2] : hostHeader;
	const { host, port } = splitAuthority(authority);
	const effectivePort = port ?? defaultPort(scheme);
	// http.client wants the origin-form path, not the absolute URL
	const originTarget = absolute !== null ? (absolute[3] ?? "/") : target;
	const out = ["import base64", "import http.client", "import ssl", ""];
	out.push(
		`conn = http.client.${scheme === "https" ? "HTTPS" : "HTTP"}Connection(${JSON.stringify(host)}, ${effectivePort}${scheme === "https" ? ", context=ssl._create_unverified_context()  # lab / MITM proxy" : ""})`,
	);
	out.push(
		`conn.putrequest(${JSON.stringify(req.method ?? "GET")}, ${JSON.stringify(originTarget)})`,
	);
	for (const [name, value] of headers) {
		out.push(
			`conn.putheader(${JSON.stringify(name)}, ${JSON.stringify(value)})`,
		);
	}
	if (body.length > 0) {
		out.push(
			`body = base64.b64decode(${JSON.stringify(body.toString("base64"))})`,
		);
		out.push("conn.endheaders(body)");
	} else {
		out.push("conn.endheaders()");
	}
	out.push("r = conn.getresponse()");
	out.push("print(r.status)");
	out.push("print(r.read())");
	return out.join("\n");
}

/**
 * @param {Buffer} reqBytes
 * @param {"curl" | "python"} format
 * @param {{ scheme?: "http" | "https" }} [opts]
 */
export function exportRequest(reqBytes, format, opts = {}) {
	return format === "python"
		? toPython(reqBytes, opts)
		: toCurl(reqBytes, opts);
}
