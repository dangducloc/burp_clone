import { decodeText, storeBody } from "../store/blobs.js";
import { emitFlowEvent } from "../store/bus.js";
import {
	addAuditEntry,
	createFlow,
	finishFlow,
	recordFlowText,
} from "../store/repo.js";

const EMPTY = Buffer.alloc(0);

/**
 * @typedef {Object} HarNameValue
 * @property {string} name
 * @property {string} value
 */

/**
 * @typedef {Object} HarPostData
 * @property {string} [mimeType]
 * @property {string} [text]
 * @property {HarNameValue[]} [params]
 * @property {string} [encoding] - "base64" when text carries base64 bytes
 */

/**
 * @typedef {Object} HarEntry
 * @property {{ method?: string, url?: string, httpVersion?: string, headers?: HarNameValue[], queryString?: HarNameValue[], bodySize?: number, postData?: HarPostData }} [request]
 * @property {{ status?: number, statusText?: string, httpVersion?: string, headers?: HarNameValue[], bodySize?: number, content?: { size?: number, mimeType?: string, text?: string, encoding?: string }, redirectURL?: string }} [response]
 * @property {string} [startedDateTime]
 * @property {number} [time]
 */

/**
 * @typedef {{ log?: { entries?: unknown } }} HarLike
 */

/**
 * @param {string} text
 * @returns {HarLike}
 */
function parseHarJson(text) {
	try {
		// some editors/exporters prepend a BOM; JSON.parse rejects it
		return /** @type {HarLike} */ (JSON.parse(text.replace(/^\uFEFF/, "")));
	} catch (error) {
		throw new Error(
			`invalid HAR: JSON parse failed (${/** @type {Error} */ (error).message})`,
		);
	}
}

/**
 * @param {unknown} har
 * @returns {HarLike}
 */
function coerceHar(har) {
	if (typeof har === "string") return parseHarJson(har);
	if (har !== null && typeof har === "object")
		return /** @type {HarLike} */ (har);
	throw new Error("invalid HAR: expected a HAR JSON object or string");
}

/**
 * @param {string} version
 * @returns {string}
 */
function normalizeVersion(version) {
	if (!version) return "HTTP/1.1";
	const lower = version.toLowerCase();
	if (lower === "h2") return "HTTP/2";
	if (lower === "h3") return "HTTP/3";
	return lower.startsWith("http/") ? version.toUpperCase() : version;
}

/**
 * @param {string} host
 * @param {number} port
 * @param {string} scheme
 * @returns {string}
 */
function hostHeader(host, port, scheme) {
	const isDefault =
		(scheme === "https" && port === 443) ||
		(scheme === "wss" && port === 443) ||
		(scheme === "http" && port === 80) ||
		(scheme === "ws" && port === 80);
	return isDefault ? host : `${host}:${port}`;
}

/**
 * Rebuilds the request head from HAR fields. Fidelity is "reconstructed" by
 * definition: HAR never preserves the original wire bytes, so this is a
 * canonical HTTP/1.1 rendering (header order preserved, no headers invented
 * beyond a Host when the exporter dropped it).
 * @param {NonNullable<HarEntry["request"]>} request
 * @param {string} target
 * @param {string} host
 * @param {number} port
 * @param {string} scheme
 * @returns {Buffer}
 */
function buildRequestHead(request, target, host, port, scheme) {
	const lines = [`${request.method ?? "GET"} ${target} HTTP/1.1`];
	let hasHost = false;
	for (const h of request.headers ?? []) {
		if (h.name.toLowerCase() === "host") hasHost = true;
		lines.push(`${h.name}: ${h.value}`);
	}
	if (!hasHost) lines.push(`Host: ${hostHeader(host, port, scheme)}`);
	return Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1");
}

const REASONS = /** @type {Record<number, string>} */ ({
	200: "OK",
	201: "Created",
	204: "No Content",
	301: "Moved Permanently",
	302: "Found",
	304: "Not Modified",
	400: "Bad Request",
	401: "Unauthorized",
	403: "Forbidden",
	404: "Not Found",
	500: "Internal Server Error",
	502: "Bad Gateway",
	503: "Service Unavailable",
});

/**
 * Rebuilds the response head from HAR fields.
 * @param {NonNullable<HarEntry["response"]>} response
 * @returns {Buffer}
 */
function buildResponseHead(response) {
	const status = Number(response.status) || 0;
	const reason = response.statusText || REASONS[status] || "";
	const lines = [`HTTP/1.1 ${status}${reason === "" ? "" : ` ${reason}`}`];
	for (const h of response.headers ?? []) {
		lines.push(`${h.name}: ${h.value}`);
	}
	return Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1");
}

/**
 * Request body bytes per HAR conventions: `postData.encoding === "base64"`
 * decodes, otherwise text is UTF-8; params-only entries rebuild as
 * urlencoded. null when the entry carries no body text.
 * @param {NonNullable<HarEntry["request"]>} request
 * @returns {Buffer | null}
 */
function requestBodyBytes(request) {
	const post = request.postData;
	if (!post) return null;
	if (typeof post.text === "string" && post.text.length > 0) {
		return post.encoding === "base64"
			? Buffer.from(post.text, "base64")
			: Buffer.from(post.text, "utf8");
	}
	if (Array.isArray(post.params) && post.params.length > 0) {
		const body = post.params
			.map(
				(p) =>
					`${encodeURIComponent(p.name)}=${encodeURIComponent(p.value ?? "")}`,
			)
			.join("&");
		return Buffer.from(body, "utf8");
	}
	return null;
}

/**
 * Response body bytes: `content.encoding === "base64"` decodes, otherwise
 * UTF-8. null when the exporter omitted the content text.
 * @param {NonNullable<HarEntry["response"]>} response
 * @returns {Buffer | null}
 */
function responseBodyBytes(response) {
	const content = response.content;
	if (!content || typeof content.text !== "string") return null;
	if (content.text.length === 0) return EMPTY;
	return content.encoding === "base64"
		? Buffer.from(content.text, "base64")
		: Buffer.from(content.text, "utf8");
}

/**
 * When the exporter declared a body (bodySize / content.size) but did not
 * include its text, the flow records that the body existed but was not
 * captured: len 0, truncated 1, seen = declared size.
 * @param {number | undefined} declaredSize
 * @returns {import("../store/blobs.js").StoredBody | null}
 */
function declaredButMissing(declaredSize) {
	if (declaredSize === undefined || declaredSize <= 0) return null;
	return { inline: null, ref: null, len: 0, seen: declaredSize, truncated: 1 };
}

/**
 * @param {Buffer} head
 * @returns {string}
 */
function headText(head) {
	return head.toString("latin1").replace(/\r\n\r\n$/, "");
}

/**
 * Imports one entry; returns null for entries that must be skipped
 * (non-http schemes, missing request/response, malformed URL).
 * @param {import("better-sqlite3").Database} db
 * @param {HarEntry} entry
 * @param {{ blobStore: import("../store/blobs.js").BlobStore | null, source: string }} cfg
 * @returns {number | null}
 */
function importEntry(db, entry, cfg) {
	const request = entry.request;
	const response = entry.response;
	if (!request || !response || typeof request.url !== "string") return null;
	const url = new URL(request.url);
	const scheme = url.protocol.replace(":", "");
	if (
		scheme !== "http" &&
		scheme !== "https" &&
		scheme !== "ws" &&
		scheme !== "wss"
	) {
		return null;
	}
	const host = url.hostname;
	const defaultPort = scheme === "https" || scheme === "wss" ? 443 : 80;
	const port = url.port !== "" ? Number(url.port) : defaultPort;
	const target = `${url.pathname === "" ? "/" : url.pathname}${url.search}`;

	const reqBytes = requestBodyBytes(request);
	const resBytes = responseBodyBytes(response);
	const reqStored =
		reqBytes !== null
			? storeBody(cfg.blobStore, reqBytes)
			: (declaredButMissing(request.bodySize) ?? {
					inline: null,
					ref: null,
					len: 0,
					seen: null,
					truncated: 0,
				});
	const resStored =
		resBytes !== null
			? storeBody(cfg.blobStore, resBytes)
			: (declaredButMissing(response.content?.size ?? response.bodySize) ?? {
					inline: null,
					ref: null,
					len: 0,
					seen: null,
					truncated: 0,
				});

	const started = Date.parse(entry.startedDateTime ?? "");
	const tsMs = Number.isFinite(started) ? started : undefined;
	const durationMs = Number.isFinite(entry.time)
		? Math.max(0, Math.round(/** @type {number} */ (entry.time)))
		: undefined;

	const reqHead = buildRequestHead(request, target, host, port, scheme);
	const resHead = buildResponseHead(response);

	const id = createFlow(db, {
		source: cfg.source,
		scheme,
		host,
		port,
		method: request.method ?? "GET",
		target,
		httpVersion: normalizeVersion(request.httpVersion ?? ""),
		reqHead,
		reqBody: reqStored,
		tsMs,
		inScope: false,
		fidelity: "reconstructed",
	});
	finishFlow(db, id, {
		state: "complete",
		status: Number(response.status) || null,
		durationMs,
		resHead,
		resBody: resStored,
	});
	recordFlowText(db, id, {
		host,
		target,
		reqHeaders: headText(reqHead),
		resHeaders: headText(resHead),
		reqBody: decodeText(reqBytes),
		resBody: decodeText(resBytes),
	});
	emitFlowEvent({
		kind: "new",
		id,
		scheme,
		host,
		port,
		method: request.method ?? "GET",
		target,
	});
	emitFlowEvent({
		kind: "done",
		id,
		state: "complete",
		status: Number(response.status) || null,
		length: resStored.len,
	});
	return id;
}

/**
 * Imports a HAR capture (as exported from Chrome DevTools) as reconstructed
 * flows: `source = "import"`, `fidelity = "reconstructed"`, since HAR does
 * not preserve raw wire bytes. Everything runs in one transaction — an
 * import either lands completely or not at all — and each import writes one
 * `audit_log` entry.
 *
 * Bodies the exporter declared (bodySize / content.size) but did not include
 * are recorded as truncated with `seen = declared size`, so S1 and the UI
 * can tell "empty" apart from "not captured".
 * @param {import("better-sqlite3").Database} db
 * @param {import("../store/blobs.js").BlobStore | null} blobStore
 * @param {unknown} har - parsed HAR object or raw JSON text
 * @returns {{ imported: number, skipped: number }}
 */
export function importHar(db, blobStore, har) {
	const parsed = coerceHar(har);
	const entries = parsed?.log?.entries;
	if (!Array.isArray(entries)) {
		throw new Error("invalid HAR: missing log.entries");
	}
	const cfg = { blobStore: blobStore ?? null, source: "import" };
	let imported = 0;
	let skipped = 0;

	db.transaction(() => {
		for (const entry of /** @type {HarEntry[]} */ (entries)) {
			try {
				const id = importEntry(db, entry, cfg);
				if (id === null) {
					skipped += 1;
					continue;
				}
				imported += 1;
			} catch (error) {
				if (process.env.BC_DEBUG_IMPORT)
					console.error("IMPORT ENTRY FAILED:", error);
				skipped += 1;
			}
		}
		addAuditEntry(db, {
			actor: "user",
			action: "import_har",
			params: JSON.stringify({ entries: entries.length }),
			resultSummary: `imported ${imported}, skipped ${skipped}`,
		});
	})();

	return { imported, skipped };
}
