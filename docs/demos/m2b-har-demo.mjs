import { readFileSync } from "node:fs";
import { importHar } from "../../engine/import/har.js";
import { listFlows, openDb, searchFlows } from "../../engine/store/repo.js";

// M2b demo: import a HAR (Chrome DevTools export or the repo fixture) into a
// fresh in-memory project database, then show the flows and FTS searches that
// the S1 chatbot spike will rely on.
// Usage: node docs/demos/m2b-har-demo.mjs [path/to/capture.har]

const harPath =
	process.argv[2] ??
	new URL(
		"../../tests/har/juice-shop-sample.har",
		import.meta.url,
	).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const harText = readFileSync(harPath, "utf8");

const db = openDb(":memory:");
const summary = importHar(db, null, harText);
console.log(
	`imported ${summary.imported}, skipped ${summary.skipped} from ${harPath}`,
);

console.table(
	listFlows(db, { source: "import" }).map((f) => ({
		id: f.id,
		m: f.method,
		scheme: f.scheme,
		host: f.host,
		target: f.target,
		status: f.status,
		fidelity: f.fidelity,
		state: f.state,
	})),
);

for (const query of ["juice", "wrongpass", "invalid"]) {
	const hits = searchFlows(db, query);
	console.log(
		`FTS "${query}": ${hits.length} hit(s) -> ${hits.map((f) => `#${f.id} ${f.target}`).join(", ") || "-"}`,
	);
}

const audits = db
	.prepare("SELECT actor, action, result_summary FROM audit_log")
	.all();
console.log(
	"audit:",
	audits.map((a) => `${a.actor}/${a.action}: ${a.result_summary}`).join(" | "),
);
