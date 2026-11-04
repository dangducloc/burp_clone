/**
 * Document preparation for the Render preview.
 *
 * The preview shows the target's markup, but it is served by the engine and
 * displayed in a sandboxed frame, so two things are adjusted:
 *
 * - a `<base>` is injected so relative subresources resolve against the
 *   target's origin (like a browser sitting on that URL would);
 * - the document's own CSP `<meta>` is dropped. The preview document has an
 *   opaque origin, so a `default-src 'self'` policy would block every
 *   subresource and the preview would show a broken page. The engine serves
 *   the preview with its own CSP header instead.
 *
 * A `<meta http-equiv="refresh">` is dropped as well: it would make the
 * preview browser re-request the target behind the user's back.
 */

/** CSP policy for the served preview document. */
export const PREVIEW_CSP = [
	"sandbox",
	"script-src 'none'",
	"object-src 'none'",
	"frame-src 'none'",
	"form-action 'none'",
	"base-uri http: https:",
	"img-src http: https: data: blob:",
	"style-src 'unsafe-inline' http: https:",
	"font-src http: https: data:",
	"media-src http: https: data: blob:",
].join("; ");

/**
 * Removes the CSP and refresh meta declarations from a document.
 * @param {string} html
 * @returns {string}
 */
export function stripMetaPolicies(html) {
	return html
		.replace(
			/<meta[^>]+http-equiv\s*=\s*["']?content-security-policy(?:-report-only)?["']?[^>]*>/gi,
			"",
		)
		.replace(/<meta[^>]+http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, "");
}

/**
 * Injects a `<base href>` unless the document already declares one.
 * @param {string} html
 * @param {string | null} baseUrl - the target's directory URL, null = no base
 * @returns {string}
 */
export function injectBase(html, baseUrl) {
	if (baseUrl === null || baseUrl === "") return html;
	if (/<base\s/i.test(html)) return html;
	const tag = `<base href="${baseUrl}">`;
	if (/<head[^>]*>/i.test(html)) {
		return html.replace(/<head[^>]*>/i, (m) => `${m}${tag}`);
	}
	return `${tag}${html}`;
}

/**
 * Prepares a document for the preview: policies stripped, base injected.
 * @param {string} html
 * @param {{ baseUrl?: string | null }} [opts]
 * @returns {string}
 */
export function prepareDocument(html, opts = {}) {
	return injectBase(stripMetaPolicies(html), opts.baseUrl ?? null);
}
