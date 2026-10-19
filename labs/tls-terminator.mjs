import { mkdtempSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { loadOrCreateCa } from "../engine/proxy/tls/ca.js";
import { LeafCertCache } from "../engine/proxy/tls/certs.js";

// TLS terminator for the Gate A lab: HTTPS on :8443 forwarded to Juice Shop's
// plain HTTP on :3000 (Juice Shop itself does not speak TLS). The certificate
// is generated with the project's own modules; only SAN "localhost" matters —
// browsers never see this cert, they see the proxy's MITM leaf.
// Usage: node labs/tls-terminator.mjs [upstreamPort=3000] [listenPort=8443]

const upstreamPort = Number(process.argv[2] ?? 3000);
const listenPort = Number(process.argv[3] ?? 8443);

const ca = await loadOrCreateCa(mkdtempSync(join(tmpdir(), "bc-terminator-")));
const leaf = await new LeafCertCache(ca).forHost("localhost");

const server = tls.createServer({ key: leaf.key, cert: leaf.cert }, (sock) => {
	const upstream = net.connect(upstreamPort, "127.0.0.1");
	upstream.on("error", () => {
		sock.destroy();
	});
	sock.on("error", () => {
		upstream.destroy();
	});
	upstream.pipe(sock);
	sock.pipe(upstream);
});

server.on("tlsClientError", () => {});

await new Promise((resolve) =>
	server.listen(listenPort, "127.0.0.1", () => resolve(undefined)),
);
console.log(
	`tls-terminator: https://localhost:${listenPort} -> http://127.0.0.1:${upstreamPort}`,
);
