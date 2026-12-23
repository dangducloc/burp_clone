/**
 * Static serving for the built UI (post-MVP: portable bundle).
 *
 * In development the UI is served by Vite, which also proxies `/v1` to the
 * engine. A packaged bundle has no Vite, so the engine serves `ui/dist`
 * itself. The UI is then same-origin with the API, so its relative `/v1`
 * calls need no proxy at all.
 *
 * The requested path is attacker-controlled (anyone who can reach the port),
 * so resolution is deliberately paranoid: percent-decoding (once), NUL
 * rejection, `..` rejection, a whitelist of extensions, and a final check
 * that the resolved file really is inside the root. Reading a file outside
 * the UI directory is the one thing this module must never do.
 */

import { readFileSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";

/**
 * Extensions the bundle ships, and how to label them. Typed as a plain
 * record so a lookup by `extname()` result stays honest for the checker.
 * @type {Record<string, string>}
 */
export const UI_MIME = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".map": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".txt": "text/plain; charset=utf-8",
	".webmanifest": "application/manifest+json",
};

/**
 * The UI shell's policy. It is NOT the policy for target data — responses
 * from the target are still served through `/v1/flows/:id/render` with the
 * stricter sandbox policy (PREVIEW_CSP). This one only has to be tight
 * enough for our own bundle: same-origin scripts, the events WebSocket
 * (`ws:`), inline style attributes, and the preview iframe.
 */
export const UI_CSP = [
	"default-src 'self'",
	"script-src 'self'",
	// React sets style attributes (column widths, status colors), and the
	// build inlines small stylesheets
	"style-src 'self' 'unsafe-inline'",
	"img-src 'self' data: blob:",
	"font-src 'self' data:",
	"connect-src 'self' ws: wss:",
	"frame-src 'self'",
	"object-src 'none'",
	"base-uri 'none'",
	"form-action 'none'",
].join("; ");

/**
 * Resolves a request path to a servable file inside `root`, or null.
 * @param {string} root - absolute UI directory
 * @param {string} urlPath - the raw request path (query string ignored)
 * @returns {string | null}
 */
export function resolveStaticPath(root, urlPath) {
	if (typeof urlPath !== "string" || urlPath === "") return null;
	const raw = urlPath.split("?")[0] ?? "";
	let decoded;
	try {
		decoded = decodeURIComponent(raw);
	} catch {
		return null; // malformed percent-encoding is never a valid path
	}
	if (decoded.includes("\0")) return null;
	const trimmed = decoded.replace(/^\/+/, "");
	if (trimmed === "") return resolveFile(root, "index.html");
	const segments = trimmed.split("/");
	if (segments.some((segment) => segment === ".." || segment === ".")) {
		return null;
	}
	// a backslash is a separator on Windows and a plain character elsewhere:
	// reject it outright rather than reason about both behaviors
	if (trimmed.includes("\\")) return null;
	const file = resolveFile(root, segments.join("/"));
	if (file !== null) return file;
	// SPA fallback: a UI route (/repeater, /repeater/3) has no file behind
	// it — serve the shell and let the app's router take over. Only
	// extension-less paths fall back, so a missing asset still 404s honestly.
	if (segments.every((segment) => !segment.includes("."))) {
		return resolveFile(root, "index.html");
	}
	return null;
}

/**
 * @param {string} root
 * @param {string} relative
 * @returns {string | null}
 */
function resolveFile(root, relative) {
	const mime = UI_MIME[extname(relative).toLowerCase()];
	if (mime === undefined) return null;
	const full = resolve(root, relative);
	const prefix = root.endsWith(sep) ? root : root + sep;
	if (!full.startsWith(prefix)) return null;
	const stat = statSync(full, { throwIfNoEntry: false });
	if (stat === undefined || !stat.isFile()) return null;
	return full;
}

/**
 * Registers the UI routes on a Fastify app. Explicit routes win over the
 * wildcard, so `/v1/*` and `/events` keep working exactly as before.
 * @param {import("fastify").FastifyInstance} app
 * @param {{ dir: string }} opts
 * @returns {boolean} whether the directory exists and was registered
 */
export function registerStaticUi(app, opts) {
	const root = resolve(opts.dir);
	const stat = statSync(root, { throwIfNoEntry: false });
	if (stat === undefined || !stat.isDirectory()) return false;

	app.get("/*", async (request, reply) => {
		const file = resolveStaticPath(root, request.url);
		if (file === null) {
			return reply.code(404).send({ error: "not-found" });
		}
		const isHtml = extname(file).toLowerCase() === ".html";
		/** @type {Record<string, string>} */
		const headers = {
			"content-type":
				UI_MIME[extname(file).toLowerCase()] ?? "application/octet-stream",
			"x-content-type-options": "nosniff",
			// Vite fingerprints asset names, the shell must never be stale
			"cache-control": isHtml ? "no-store" : "public, max-age=3600",
		};
		if (isHtml) headers["content-security-policy"] = UI_CSP;
		return reply.headers(headers).send(readFileSync(file));
	});
	return true;
}
