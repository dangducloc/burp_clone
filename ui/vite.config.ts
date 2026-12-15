import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import type { Duplex } from "node:stream";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const apiPort = Number(process.env.BC_API_PORT ?? 8081);
const apiOrigin = `http://127.0.0.1:${apiPort}`;
const runtimePath = resolve(
	import.meta.dirname,
	"..",
	"data",
	"runtime",
	`api-${apiPort}.json`,
);
let runtime: { credential?: string } = {};
try {
	runtime = JSON.parse(readFileSync(runtimePath, "utf8"));
} catch {
	// start.ps1 waits for this file before starting Vite; standalone Vite may
	// start first and will simply forward unauthenticated requests until restart.
}
const credential = process.env.BC_API_TOKEN ?? runtime.credential;

function loopbackAuthority(value: string | undefined): URL | null {
	if (value === undefined || value === "") return null;
	try {
		const url = new URL(`http://${value}`);
		return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
			url.pathname === "/" &&
			url.username === ""
			? url
			: null;
	} catch {
		return null;
	}
}

/** Validate the browser-facing authority before any credential is injected. */
function validOriginal(req: IncomingMessage, websocket: boolean): boolean {
	const host = loopbackAuthority(req.headers.host);
	if (host === null) return false;
	const origin = req.headers.origin;
	const mutation = !["GET", "HEAD", "OPTIONS"].includes(req.method ?? "GET");
	if (origin === undefined) return !websocket && !mutation;
	try {
		const parsed = new URL(origin);
		return (
			(parsed.protocol === "http:" || parsed.protocol === "https:") &&
			parsed.origin === origin &&
			parsed.host.toLowerCase() === host.host.toLowerCase() &&
			loopbackAuthority(parsed.host) !== null
		);
	} catch {
		return false;
	}
}

function denyHttp(res: ServerResponse): void {
	if (!res.headersSent) res.writeHead(403, { "content-type": "text/plain" });
	res.end("forbidden");
}

function denyWs(socket: Duplex): void {
	socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
}

export default defineConfig({
	plugins: [react()],
	server: {
		port: 5175,
		proxy: {
			"/v1": {
				// BC_API_PORT lets a second stack (demos, tests) point its own UI at
				// its own engine without editing this file.
				target: apiOrigin,
				changeOrigin: true,
				ws: true,
				configure: (proxy) => {
					proxy.on("proxyReq", (proxyReq, req, res) => {
						if (!validOriginal(req, false)) {
							denyHttp(res);
							proxyReq.destroy();
							return;
						}
						proxyReq.removeHeader("cookie");
						proxyReq.setHeader("origin", apiOrigin);
						// Session bootstrap uses its independent one-time secret.
						if (
							!req.url?.startsWith("/v1/session") &&
							credential !== undefined
						) {
							proxyReq.setHeader("authorization", `Bearer ${credential}`);
						}
					});
					proxy.on("proxyReqWs", (proxyReq, req, socket) => {
						if (!validOriginal(req, true)) {
							denyWs(socket);
							proxyReq.destroy();
							return;
						}
						proxyReq.removeHeader("cookie");
						proxyReq.setHeader("origin", apiOrigin);
						if (credential !== undefined) {
							proxyReq.setHeader("authorization", `Bearer ${credential}`);
						}
					});
				},
			},
		},
	},
});
