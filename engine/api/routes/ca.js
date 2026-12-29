// Engine API routes: the CA certificate download. The public root cert is
// what the operator installs into another browser or trust store
// (docs/ca.md); the private key is never served.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * @param {import("fastify").FastifyInstance} app
 * @param {import("./index.js").RouteDeps} deps
 */
export function registerCaRoutes(app, deps) {
	const { opts } = deps;
	app.get("/v1/ca/cert", async (_request, reply) => {
		const certPath = join(opts.caDir ?? join("data", "ca"), "ca.cert.pem");
		if (!existsSync(certPath)) {
			return reply.code(404).send({
				error: "no-ca",
				message: `${certPath} does not exist — open the browser once (Open Browser or bc serve) to generate the CA, then retry`,
			});
		}
		return reply
			.code(200)
			.header("content-type", "application/x-x509-ca-cert")
			.header("content-disposition", 'attachment; filename="burpclone-ca.crt"')
			.header("cache-control", "no-store")
			.send(readFileSync(certPath));
	});
}
