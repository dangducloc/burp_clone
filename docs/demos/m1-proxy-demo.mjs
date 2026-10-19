import http from "node:http";
import { startProxyListener } from "../../engine/proxy/listener.js";
import { listFlows, openDb } from "../../engine/store/repo.js";

// M1 demo: start the plaintext proxy, fetch an HTTP lab page through it,
// then show the recorded flow with both raw sides. Usage:
//   node docs/demos/m1-proxy-demo.mjs [originUrl]   (default http://localhost:3000)

const originUrl = new URL(process.argv[2] ?? "http://localhost:3000/");
const db = openDb(":memory:");
const proxy = await startProxyListener({ port: 0, db });
console.log(`proxy listening on 127.0.0.1:${proxy.port}`);

const result = await new Promise((resolve, reject) => {
	const req = http.request(
		{
			host: "127.0.0.1",
			port: proxy.port,
			path: originUrl.href,
			headers: { Host: originUrl.host, "User-Agent": "m1-demo" },
		},
		(res) => {
			/** @type {Buffer[]} */
			const chunks = [];
			res.on("data", (c) => chunks.push(/** @type {Buffer} */ (c)));
			res.on("end", () =>
				resolve({ status: res.statusCode, body: Buffer.concat(chunks) }),
			);
		},
	);
	req.on("error", reject);
	req.end();
});

console.log(
	`via proxy -> ${originUrl.href}: HTTP ${result.status}, ${result.body.length} bytes`,
);
console.log(
	`body head: ${JSON.stringify(result.body.subarray(0, 80).toString("latin1"))}`,
);

await new Promise((r) => setTimeout(r, 100));
for (const f of listFlows(db)) {
	console.log("---");
	console.log(`flow #${f.id}  ${f.method} ${f.host}:${f.port}${f.target}`);
	console.log(
		`  source=${f.source} state=${f.state} status=${f.status} in_scope=${f.in_scope}`,
	);
	console.log(
		`  req_head=${f.req_head.length}B req_body=${f.req_body_len}B  res_head=${f.res_head?.length ?? 0}B res_body=${f.res_body_len}B  duration=${f.duration_ms}ms`,
	);
}

await proxy.close();
