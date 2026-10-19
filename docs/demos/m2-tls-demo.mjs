import { mkdtempSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { startProxyListener } from "../../engine/proxy/listener.js";
import { loadOrCreateCa } from "../../engine/proxy/tls/ca.js";
import { LeafCertCache } from "../../engine/proxy/tls/certs.js";
import { listFlows, openDb } from "../../engine/store/repo.js";

// M2 demo: HTTPS MITM end-to-end. Starts a small HTTPS origin, then walks a
// client through CONNECT → TLS (trusting the proxy CA) → inner GET, and shows
// the recorded flow with scheme https + tls_info. Usage:
//   node docs/demos/m2-tls-demo.mjs

// 1. a plain HTTPS origin with its own CA (stands in for the lab)
const originCa = await loadOrCreateCa(
	mkdtempSync(join(tmpdir(), "m2-origin-")),
);
const originLeaf = await new LeafCertCache(originCa).forHost("127.0.0.1");
const origin = tls.createServer(
	{ key: originLeaf.key, cert: originLeaf.cert },
	(s) => {
		s.on("data", (d) => {
			if (d.toString("latin1").startsWith("GET")) {
				s.write(
					"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 6\r\n\r\nhello!",
				);
			}
		});
	},
);
await new Promise((r) => origin.listen(0, "127.0.0.1", () => r(undefined)));
const originPort = /** @type {{ port: number }} */ (origin.address()).port;

// 2. the proxy with its MITM CA (persisted under data/ca in real use)
const ca = await loadOrCreateCa(mkdtempSync(join(tmpdir(), "m2-proxy-")));
const db = openDb(":memory:");
const proxy = await startProxyListener({ port: 0, db, ca });
console.log(
	`proxy listening on 127.0.0.1:${proxy.port} (CA: ${ca.cert.subject})`,
);

// 3. client: CONNECT, then TLS to the proxy trusting the proxy CA
const raw = net.connect(proxy.port, "127.0.0.1");
await new Promise((r) => raw.on("connect", r));
raw.write(
	`CONNECT 127.0.0.1:${originPort} HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\n\r\n`,
);
let head = "";
raw.on("data", function onData(d) {
	head += d.toString("latin1");
	if (head.includes("\r\n\r\n")) raw.removeListener("data", onData);
});
await new Promise((r) => setTimeout(r, 100));
console.log(`CONNECT -> ${head.split("\r\n")[0]}`);

const tlsSock = tls.connect({
	socket: raw,
	servername: "127.0.0.1",
	ca: ca.certPem,
	rejectUnauthorized: true,
});
await new Promise((r) => tlsSock.once("secureConnect", r));
console.log(
	`TLS to proxy: ${tlsSock.getCipher()?.name}, verified=${tlsSock.authorized} (leaf SAN covers 127.0.0.1)`,
);

// 4. inner request — plaintext HTTP inside the tunnel; the proxy decrypts,
//    records it as a flow, then re-encrypts to the real origin
tlsSock.write("GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
const response = await new Promise((resolve) => {
	let buf = "";
	tlsSock.on("data", (d) => {
		buf += d.toString("latin1");
		if (buf.includes("hello!")) resolve(buf);
	});
});
console.log(`inner GET -> ${response.split("\r\n")[0]}`);
tlsSock.destroy();

await new Promise((r) => setTimeout(r, 150));
for (const f of listFlows(db)) {
	console.log("---");
	console.log(
		`flow #${f.id}  ${f.method} ${f.scheme}://${f.host}:${f.port}${f.target}`,
	);
	console.log(
		`  state=${f.state} status=${f.status} in_scope=${f.in_scope} res_body="${f.res_body?.toString()}"`,
	);
	console.log(`  tls_info=${f.tls_info}`);
}
console.log("---");
console.log(
	"CA files were written to a temp dir; real use persists them under data/ca (gitignored).",
);

await proxy.close();
origin.close();
