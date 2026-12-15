import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlobStore } from "../../engine/store/blobs.js";
import { listFlows, openDb, searchFlows } from "../../engine/store/repo.js";
import {
	createApiTestApp,
	TEST_API_CREDENTIAL,
} from "../../tests/helpers/api.js";

// M2b demo: HAR import end-to-end. Starts the engine API with POST /v1/import
// on a random localhost port, imports a HAR over real HTTP (default: the
// synthetic docs/demos/sample.har), then shows the stored flows and an FTS
// query over them. To import a real session, export one from Chrome DevTools
// (or browse the Juice Shop lab via the proxy) and pass its path:
//   node docs/demos/m2b-har-import.mjs [path/to/session.har] [fts query]

const harPath = process.argv[2] ?? join(import.meta.dirname, "sample.har");
const query = process.argv[3] ?? "Apple Juice";

// 1. the engine store: one temp project (database + blob files)
const dir = mkdtempSync(join(tmpdir(), "m2b-demo-"));
const db = openDb(join(dir, "project.db"));
const blobs = new BlobStore(join(dir, "blobs"));

// 2. the API app, listening like the real engine will
const app = createApiTestApp({ db, blobStore: blobs });
await app.listen({ port: 0, host: "127.0.0.1" });
const addr = /** @type {{ port: number }} */ (app.server.address());
console.log(`api listening on http://127.0.0.1:${addr.port}`);

// 3. import a HAR over HTTP
const har = readFileSync(harPath, "utf8");
const res = await fetch(`http://127.0.0.1:${addr.port}/v1/import`, {
	method: "POST",
	headers: {
		"content-type": "application/json",
		authorization: `Bearer ${TEST_API_CREDENTIAL}`,
	},
	body: har,
});
console.log(`POST /v1/import (${harPath}) -> ${res.statusCode}`);
console.log(JSON.stringify(await res.json()));

// 4. what the store now holds
const flows = listFlows(db, { source: "import" });
console.log(`\n${flows.length} imported flows (newest first):`);
for (const f of flows) {
	console.log(
		`  #${f.id} ${new Date(f.ts_ms).toISOString()} ${f.method} ` +
			`${f.scheme}://${f.host}:${f.port}${f.target} -> ${f.status ?? "?"} ` +
			`(${f.fidelity}, ${f.req_body_len}B req / ${f.res_body_len}B res)`,
	);
}

// 5. FTS over imported traffic — the S1 chatbot's data source
const hits = searchFlows(db, query);
console.log(`\nFTS "${query}" -> ${hits.length} hit(s)`);
for (const h of hits) {
	console.log(`  #${h.id} ${h.method} ${h.host}${h.target} [${h.status}]`);
}

await app.close();
db.close();
console.log(`\ntemp project kept at ${dir}`);
