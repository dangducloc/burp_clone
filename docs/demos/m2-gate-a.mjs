import crypto from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startProxyListener } from "../../engine/proxy/listener.js";
import { loadOrCreateCa } from "../../engine/proxy/tls/ca.js";
import { BlobStore } from "../../engine/store/blobs.js";
import { openDb } from "../../engine/store/repo.js";

// Gate A runner (M2): starts the MITM proxy on :8080 with a persistent CA
// under data/ca and a project database under data/gate-a.sqlite. Pair it with
// labs/tls-terminator.mjs and a Chrome profile trusting the CA SPKI printed
// below. Usage: node docs/demos/m2-gate-a.mjs [proxyPort=8080]

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const dataDir = join(root, "data");
mkdirSync(dataDir, { recursive: true });

const caDir = join(dataDir, "ca");
const dbPath = join(dataDir, "gate-a.sqlite");
const blobsDir = join(dataDir, "blobs");

const ca = await loadOrCreateCa(caDir);
const db = openDb(dbPath);
const proxy = await startProxyListener({
	port: Number(process.argv[2] ?? 8080),
	db,
	ca,
	blobStore: new BlobStore(blobsDir),
});
console.log(`proxy listening on 127.0.0.1:${proxy.port}`);
console.log(`CA:  ${ca.cert.subject}`);
console.log(`DB:  ${dbPath}`);

// SPKI pin for --ignore-certificate-errors-spki-list: hash of the CA's
// SubjectPublicKeyInfo DER, base64 — trusts ONLY this CA. (Node's
// X509Certificate is used here because the peculiar key object is async.)
// NOTE: Chromium expects the plain RFC 7469 base64 fingerprint — NO
// "sha256/" prefix. With the prefix the flag silently matches nothing.
const nodeCert = new crypto.X509Certificate(ca.certPem);
const spki = crypto
	.createHash("sha256")
	.update(nodeCert.publicKey.export({ type: "spki", format: "der" }))
	.digest("base64");

const proxyPort = proxy.port;
console.log(`
Next steps:
  1) pnpm lab:up
  2) node labs/tls-terminator.mjs 3000 8443
  3) open Chrome (PowerShell):
     chrome --user-data-dir="$env:TEMP\\bc-gate-a" \`
       --proxy-server=127.0.0.1:${proxyPort} \`
       --proxy-bypass-list="<-loopback>" \`
       --ignore-certificate-errors-spki-list=${spki} \`
       --disable-quic
  4) browse https://localhost:8443 — no certificate warning should appear.

Inspect what was captured:
  node -e "const {openDb,listFlows}=await import('./engine/store/repo.js');const db=openDb('data/gate-a.sqlite');console.table(listFlows(db,{limit:20}).map(f=>({id:f.id,scheme:f.scheme,host:f.host,port:f.port,m:f.method,t:f.target,s:f.status})))" --input-type=module
`);

process.on("SIGINT", async () => {
	await proxy.close();
	process.exit(0);
});
