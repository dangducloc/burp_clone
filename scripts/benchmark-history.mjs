// Reproducible Stage 2.3 History benchmark. Run: node scripts/benchmark-history.mjs
// Environment: BC_BENCH_FLOWS, BC_BENCH_BODY_BYTES, BC_BENCH_CONCURRENCY.
// It reports scalar-query latency, keyset page size, true FTS count, RSS, and
// direct-vs-proxy p95 for the requested number of simultaneous connections.
import { mkdirSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startProxyListener } from "../engine/proxy/listener.js";
import {
	countSearchFlows,
	listFlowSummaries,
	listFlows,
	openDb,
	searchFlowSummaries,
} from "../engine/store/repo.js";

const FLOWS = Number(process.env.BC_BENCH_FLOWS ?? 10_000);
const BODY_BYTES = Number(process.env.BC_BENCH_BODY_BYTES ?? 4096);
const CONCURRENCY = Number(process.env.BC_BENCH_CONCURRENCY ?? 200);
const PAGE = 500;
const START = Date.now();

const root = join(tmpdir(), `bc-history-bench-${process.pid}`);
mkdirSync(root, { recursive: true });
const db = openDb(join(root, "history.sqlite"));

/** @param {number[]} samples */
function percentile(samples, p) {
	const sorted = [...samples].sort((a, b) => a - b);
	return (
		sorted[
			Math.min(sorted.length - 1, Math.floor((sorted.length * p) / 100))
		] ?? 0
	);
}

/** @param {string} label @param {() => number} run */
function measure(label, run) {
	run();
	const samples = [];
	for (let i = 0; i < 7; i++) {
		const started = performance.now();
		const value = run();
		samples.push(performance.now() - started);
		if (i === 6 && typeof value === "number") {
			console.log(
				`${label}: ${samples.map((n) => n.toFixed(2)).join(", ")} ms`,
			);
			return {
				p50: percentile(samples, 50),
				p95: percentile(samples, 95),
				value,
			};
		}
	}
	return { p50: percentile(samples, 50), p95: percentile(samples, 95) };
}

function seed() {
	const body = Buffer.alloc(BODY_BYTES, 0x61).toString("latin1");
	const marker = `bench marker unique-token-${process.pid}`;
	const insert = db.prepare(
		`INSERT INTO flow (ts_ms, scheme, host, port, method, target, state, source,
		 req_head, status, res_head, res_body, res_body_len, in_scope)
		 VALUES (?, 'http', 'bench.local', 80, 'GET', ?, 'complete', 'proxy', ?, 200, ?, ?, ?, 1)`,
	);
	const text = db.prepare(
		"INSERT INTO flow_text (flow_id, host, target, res_body) VALUES (?, 'bench.local', ?, ?)",
	);
	const insertAll = db.transaction(() => {
		for (let i = 0; i < FLOWS; i++) {
			const target = `/item/${i}?marker=${i}`;
			const info = insert.run(
				START + i,
				target,
				Buffer.from(
					`GET ${target} HTTP/1.1\r\nHost: bench.local\r\n\r\n`,
					"latin1",
				),
				Buffer.from(
					`HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${BODY_BYTES}\r\n\r\n`,
					"latin1",
				),
				Buffer.from(`${marker}\n${body}`, "latin1"),
				BODY_BYTES + marker.length + 1,
			);
			text.run(Number(info.lastInsertRowid), target, `${marker}\n${body}`);
		}
	});
	insertAll();
	console.log(
		`seeded ${FLOWS} flows with ${BODY_BYTES}-byte inline bodies in ${Date.now() - START} ms`,
	);
}

/** @param {number} port @param {string} target */
function requestOnce(port, target) {
	return new Promise((resolve, reject) => {
		const started = performance.now();
		const socket = net.connect(port, "127.0.0.1");
		let response = Buffer.alloc(0);
		let settled = false;
		socket.on("data", (chunk) => {
			if (settled) return;
			response = Buffer.concat([response, chunk]);
			const headEnd = response.indexOf("\r\n\r\n");
			if (headEnd === -1) return;
			const length = Number(
				response
					.subarray(0, headEnd)
					.toString("latin1")
					.match(/Content-Length:\s*(\d+)/i)?.[1] ?? 0,
			);
			if (response.length < headEnd + 4 + length) return;
			settled = true;
			resolve(performance.now() - started);
			socket.end();
		});
		socket.on("error", reject);
		socket.on("close", () => {
			if (!settled) resolve(performance.now() - started);
		});
		socket.end(
			`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
			"latin1",
		);
	});
}

async function measureProxy() {
	/** @type {Set<import("node:net").Socket>} */
	const sockets = new Set();
	const origin = net.createServer((socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		const body = "benchmark-origin-response-32-bytes";
		socket.on("data", () => {
			socket.end(
				`HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
				"latin1",
			);
		});
	});
	await new Promise((resolve) => origin.listen(0, "127.0.0.1", resolve));
	const originPort = /** @type {import("node:net").AddressInfo} */ (
		origin.address()
	).port;
	const benchDb = openDb(":memory:");
	const proxy = await startProxyListener({ port: 0, db: benchDb });
	try {
		const path = `http://127.0.0.1:${originPort}/benchmark`;
		// Warm listeners/DNS/backlog first so the measured delta is proxy work,
		// not first-accept latency under a simultaneous 200-connection burst.
		await Promise.all(
			Array.from({ length: 20 }, () => requestOnce(originPort, "/benchmark")),
		);
		await Promise.all(
			Array.from({ length: 20 }, () => requestOnce(proxy.port, path)),
		);
		const direct = await Promise.all(
			Array.from({ length: CONCURRENCY }, () =>
				requestOnce(originPort, "/benchmark"),
			),
		);
		const through = await Promise.all(
			Array.from({ length: CONCURRENCY }, () => requestOnce(proxy.port, path)),
		);
		return {
			connections: CONCURRENCY,
			direct_p95_ms: Number(percentile(direct, 95).toFixed(2)),
			proxy_p95_ms: Number(percentile(through, 95).toFixed(2)),
			proxy_added_p95_ms: Number(
				(percentile(through, 95) - percentile(direct, 95)).toFixed(2),
			),
		};
	} finally {
		for (const socket of sockets) socket.destroy();
		await new Promise((resolve) => origin.close(resolve));
		await proxy.close();
		benchDb.close();
	}
}

seed();
const full = listFlows(db, { limit: 10_000 });
const oldJsonBytes = Buffer.byteLength(JSON.stringify(full));
const oldList = measure(
	"full list 10k",
	() => listFlows(db, { limit: 10_000 }).length,
);
const pageList = measure(
	`summary list page ${PAGE}`,
	() => listFlowSummaries(db, { limit: PAGE }).length,
);
const filtered = measure(
	"summary filter host+scope",
	() =>
		listFlowSummaries(db, { limit: PAGE, host: "bench.local", inScope: true })
			.length,
);
const search = measure(
	"summary search page",
	() => searchFlowSummaries(db, "unique-token", { limit: PAGE }).length,
);
const searchCount = countSearchFlows(db, "unique-token");
const pageJsonBytes = Buffer.byteLength(
	JSON.stringify(listFlowSummaries(db, { limit: PAGE })),
);
const rssBytes = process.memoryUsage().rss;
const proxy = await measureProxy();

console.log(
	JSON.stringify(
		{
			environment: {
				node: process.version,
				platform: `${process.platform}-${process.arch}`,
				flows: FLOWS,
				inline_body_bytes: BODY_BYTES,
				page_limit: PAGE,
				seed_elapsed_ms: Date.now() - START,
			},
			queries: {
				full_list_rows: oldList.value,
				full_list_p95_ms: Number(oldList.p95.toFixed(2)),
				summary_page_rows: pageList.value,
				summary_page_p95_ms: Number(pageList.p95.toFixed(2)),
				summary_filter_p95_ms: Number(filtered.p95.toFixed(2)),
				summary_search_p95_ms: Number(search.p95.toFixed(2)),
				fts_total_matches: searchCount,
			},
			refresh_work: {
				old_json_bytes: oldJsonBytes,
				new_page_json_bytes: pageJsonBytes,
				old_to_new_ratio: Number((oldJsonBytes / pageJsonBytes).toFixed(1)),
			},
			proxy,
			memory: {
				rss_bytes: rssBytes,
				rss_mib: Number((rssBytes / 1024 / 1024).toFixed(1)),
			},
		},
		null,
		2,
	),
);

db.close();
rmSync(root, { recursive: true, force: true });
