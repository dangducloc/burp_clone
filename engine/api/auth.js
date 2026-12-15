// Local API authentication and browser session bootstrap.
//
// The loopback listener is not a trust boundary by itself: a web page can make
// requests to localhost. Every /v1 request therefore needs the per-run bearer
// or its host-only cookie, and browser mutations also need a matching Origin.
import { randomBytes, timingSafeEqual } from "node:crypto";

export const API_COOKIE = "bc_api";

/**
 * @typedef {Object} ApiAuthOptions
 * @property {string} credential - per-run API bearer
 * @property {string} bootstrapSecret - one-time browser session secret
 */

/** @returns {ApiAuthOptions} */
export function generateApiAuth() {
	return {
		credential: randomBytes(32).toString("base64url"),
		bootstrapSecret: randomBytes(32).toString("base64url"),
	};
}

/**
 * Constant-time string comparison. Length is checked first because
 * timingSafeEqual requires equally sized buffers.
 * @param {unknown} candidate
 * @param {string} expected
 */
function secretEquals(candidate, expected) {
	if (typeof candidate !== "string") return false;
	const left = Buffer.from(candidate);
	const right = Buffer.from(expected);
	return left.length === right.length && timingSafeEqual(left, right);
}

/** @param {string | undefined} value */
function loopbackUrl(value) {
	if (value === undefined || value === "") return null;
	try {
		const url = new URL(`http://${value}`);
		// A Host is an authority, never a URL path or userinfo.
		if (
			url.username !== "" ||
			url.password !== "" ||
			url.pathname !== "/" ||
			url.search !== "" ||
			url.hash !== ""
		) {
			return null;
		}
		const hostname = url.hostname.toLowerCase();
		if (
			hostname !== "127.0.0.1" &&
			hostname !== "localhost" &&
			hostname !== "[::1]"
		) {
			return null;
		}
		return url;
	} catch {
		return null;
	}
}

/** @param {import("fastify").FastifyRequest} request */
function validHost(request) {
	const header = request.headers.host;
	return (
		typeof header === "string" &&
		header === header.trim() &&
		loopbackUrl(header) !== null
	);
}

/**
 * Browser origins must be HTTP(S), loopback, and match the request authority.
 * Vite rewrites Origin to the API authority before forwarding, so this rule is
 * identical for packaged and development UI requests.
 * @param {import("fastify").FastifyRequest} request
 * @param {boolean} extensionBearer
 */
function validOrigin(request, extensionBearer = false) {
	const origin = request.headers.origin;
	if (typeof origin !== "string") return false;
	if (
		extensionBearer &&
		/^(chrome-extension|moz-extension):\/\/[a-z0-9-]+$/i.test(origin)
	) {
		return true;
	}
	const host = loopbackUrl(request.headers.host);
	try {
		const url = new URL(origin);
		return (
			host !== null &&
			(url.protocol === "http:" || url.protocol === "https:") &&
			url.origin === origin &&
			url.host.toLowerCase() === host.host.toLowerCase() &&
			loopbackUrl(url.host) !== null
		);
	} catch {
		return false;
	}
}

/** @param {import("fastify").FastifyRequest} request */
function bearer(request) {
	const header = request.headers.authorization;
	if (typeof header !== "string" || !header.startsWith("Bearer ")) {
		return undefined;
	}
	return header.slice(7);
}

/** @param {import("fastify").FastifyRequest} request */
function requestCookie(request) {
	const header = request.headers.cookie;
	if (typeof header !== "string") return undefined;
	let found;
	for (const part of header.split(";")) {
		const equals = part.indexOf("=");
		if (equals === -1 || part.slice(0, equals).trim() !== API_COOKIE) continue;
		if (found !== undefined) return undefined;
		found = part.slice(equals + 1).trim();
	}
	return found;
}

/** @param {import("fastify").FastifyReply} reply @param {401 | 403} code */
function deny(reply, code) {
	return reply
		.code(code)
		.header("cache-control", "no-store")
		.send({ error: code === 401 ? "unauthorized" : "forbidden" });
}

/**
 * Installs the one-time session route and protects every other /v1 route.
 * Static UI files deliberately do not pass through this hook.
 * @param {import("fastify").FastifyInstance} app
 * @param {ApiAuthOptions} options
 */
export function registerApiAuth(app, options) {
	if (
		typeof options?.credential !== "string" ||
		options.credential.length < 32 ||
		typeof options.bootstrapSecret !== "string" ||
		options.bootstrapSecret.length < 32
	) {
		throw new Error("createApiApp requires per-run auth credentials");
	}
	let bootstrapAvailable = true;

	app.post("/v1/session", async (request, reply) => {
		if (!validHost(request) || !validOrigin(request)) return deny(reply, 403);
		if (
			!bootstrapAvailable ||
			!secretEquals(bearer(request), options.bootstrapSecret)
		) {
			return deny(reply, 401);
		}
		bootstrapAvailable = false;
		return reply
			.code(204)
			.header(
				"set-cookie",
				`${API_COOKIE}=${options.credential}; HttpOnly; SameSite=Strict; Path=/v1`,
			)
			.header("cache-control", "no-store")
			.send();
	});

	app.addHook("onRequest", async (request, reply) => {
		// Static assets stay token-free, but a rebinding Host is rejected for
		// every route so the shell cannot be used as a same-origin foothold.
		if (!validHost(request)) return deny(reply, 403);
		if (!request.url.startsWith("/v1")) return;
		if (
			request.url === "/v1/session" ||
			request.url.startsWith("/v1/session?")
		) {
			return;
		}

		const suppliedBearer = bearer(request);
		const hasAuthorization = request.headers.authorization !== undefined;
		const bearerValid = secretEquals(suppliedBearer, options.credential);
		const cookieValid =
			!hasAuthorization &&
			secretEquals(requestCookie(request), options.credential);
		if (!bearerValid && !cookieValid) return deny(reply, 401);

		const isWebsocket = request.headers.upgrade?.toLowerCase() === "websocket";
		const mutation = !["GET", "HEAD", "OPTIONS"].includes(request.method);
		const originRequired = cookieValid && (isWebsocket || mutation);
		const origin = request.headers.origin;
		if (originRequired && origin === undefined) return deny(reply, 403);
		if (
			(origin !== undefined || originRequired) &&
			!validOrigin(request, bearerValid)
		) {
			return deny(reply, 403);
		}
	});
}
