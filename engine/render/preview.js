/**
 * Builds the Render preview payload for a stored flow.
 *
 * Two kinds are previewable:
 *
 * - `html` — the decoded document, prepared for display (base injected, CSP
 *   meta stripped). The engine serves it with its own CSP header.
 * - `image` — the decoded bytes, served with the target's image type so the
 *   UI can show them in an `<img>`.
 */

import { decodeBytes, detectCharset } from "./charset.js";
import { prepareDocument } from "./document.js";

/**
 * @typedef {Object} Preview
 * @property {"html" | "image"} kind
 * @property {Buffer | string} body - the bytes/string to serve
 * @property {string} contentType - the Content-Type to serve it with
 * @property {string | null} charset - the charset the document was decoded from
 * @property {string | null} baseUrl - the base URL injected into the document
 */

/** A Content-Type we are willing to echo back to the browser. */
const SAFE_TYPE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;

/**
 * True when the body looks like an HTML document (used when the target sent
 * no Content-Type at all).
 * @param {Buffer} bytes
 * @returns {boolean}
 */
export function looksLikeHtml(bytes) {
	const head = bytes.subarray(0, 512).toString("latin1").trimStart();
	const lower = head.toLowerCase();
	return lower.startsWith("<!doctype html") || lower.startsWith("<html");
}

/**
 * True when the bytes carry a well-known image signature (used when the
 * flow has no usable Content-Type — older flows never recorded one).
 * @param {Buffer} bytes
 * @returns {boolean}
 */
export function looksLikeImage(bytes) {
	if (bytes.length < 4) return false;
	if (
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47
	) {
		return true; // PNG
	}
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true; // JPEG
	const magic = bytes.subarray(0, 6).toString("latin1");
	if (magic === "GIF87a" || magic === "GIF89a") return true;
	if (magic === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") {
		return true;
	}
	if (magic.startsWith("BM")) return true; // BMP
	if (
		bytes[0] === 0x00 &&
		bytes[1] === 0x00 &&
		bytes[2] === 0x01 &&
		bytes[3] === 0x00
	) {
		return true; // ICO
	}
	return false;
}

/**
 * The image type carried by well-known magic bytes, or null.
 * @param {Buffer} bytes
 * @returns {string | null}
 */
export function sniffImageType(bytes) {
	if (looksLikeImage(bytes) === false) return null;
	if (
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47
	) {
		return "image/png";
	}
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return "image/jpeg";
	}
	const magic = bytes.subarray(0, 6).toString("latin1");
	if (magic === "GIF87a" || magic === "GIF89a") return "image/gif";
	if (magic === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") {
		return "image/webp";
	}
	if (magic.startsWith("BM")) return "image/bmp";
	if (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01) {
		return "image/x-icon";
	}
	return null;
}

/**
 * The base URL a browser would use for the flow's request: scheme, host,
 * port (unless default) and the directory of the request target.
 * @param {{ scheme: string, host: string, port: number, target: string }} flow
 * @returns {string}
 */
export function flowBaseUrl(flow) {
	const scheme = flow.scheme === "https" ? "https" : "http";
	const defaultPort =
		(scheme === "https" && flow.port === 443) ||
		(scheme === "http" && flow.port === 80);
	const authority = defaultPort ? flow.host : `${flow.host}:${flow.port}`;
	const dir = flow.target.slice(0, flow.target.lastIndexOf("/") + 1) || "/";
	return `${scheme}://${authority}${dir}`;
}

/**
 * Builds the preview for a response body.
 * @param {object} opts
 * @param {Buffer} opts.body - decoded body bytes (no chunking, no content-encoding)
 * @param {string | null} opts.contentType - the target's Content-Type
 * @param {string | null} opts.baseUrl - base URL for relative subresources
 * @returns {Preview | null} null when the body is not previewable
 */
export function buildPreview(opts) {
	const body = opts.body;
	if (body.length === 0) return null;
	const rawType = (opts.contentType ?? "").split(";")[0].trim();
	const type = SAFE_TYPE.test(rawType) ? rawType : "";

	if (/^image\//i.test(type) || (type === "" && looksLikeImage(body))) {
		return {
			kind: "image",
			body,
			contentType:
				type === ""
					? (sniffImageType(body) ?? "application/octet-stream")
					: type.toLowerCase(),
			charset: null,
			baseUrl: opts.baseUrl ?? null,
		};
	}

	const htmlType =
		/^text\/html$/i.test(type) || /^application\/xhtml\+xml$/i.test(type);
	if (!htmlType && !looksLikeHtml(body)) return null;

	const charset = detectCharset(opts.contentType, body);
	const html = prepareDocument(decodeBytes(body, charset), {
		baseUrl: opts.baseUrl ?? null,
	});
	return {
		kind: "html",
		body: html,
		contentType: "text/html; charset=utf-8",
		charset,
		baseUrl: opts.baseUrl ?? null,
	};
}
