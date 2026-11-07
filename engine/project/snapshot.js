/**
 * Project export (Burp-style "save state to disk").
 *
 * A project snapshot is one self-contained SQLite file: the live database
 * is `VACUUM INTO` a clean copy and every referenced blob file (large
 * request/response bodies) is inlined into a `_export_blob` table, so a
 * single file carries flows, text, findings, macros, jobs, audit — plus
 * the bodies. Restore moves the blobs back out to the blob directory and
 * installs the file as the project database.
 *
 * Restoring over a running engine's database is not supported: the
 * REST/UI path only exports; restore is an offline CLI operation
 * (`bc project restore`).
 */

import { copyFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { BlobStore } from "../store/blobs.js";

/**
 * @param {import("better-sqlite3").Database} d
 * @param {string} sql
 * @returns {number}
 */
function countOf(d, sql) {
	const row = /** @type {{ n: number }} */ (d.prepare(sql).get());
	return row.n;
}

/**
 * Writes a self-contained snapshot of the project to `outPath`.
 * The live database is only read (`VACUUM INTO`), never locked long.
 *
 * @param {import("better-sqlite3").Database} db - the live project database
 * @param {string} blobDir - the live blob directory (bodies over 256 KB)
 * @param {string} outPath - must not exist
 * @returns {{ flows: number, blobs: number }}
 */
export function exportProjectSnapshot(db, blobDir, outPath) {
	// fails when outPath exists — the caller owns the overwrite policy
	db.prepare("VACUUM INTO ?").run(outPath);
	const snap = new Database(outPath);
	try {
		snap.exec(
			"CREATE TABLE IF NOT EXISTS _export_blob (ref TEXT PRIMARY KEY, data BLOB NOT NULL) WITHOUT ROWID",
		);
		const store = new BlobStore(blobDir);
		const refRows = /** @type {{ ref: string }[]} */ (
			snap
				.prepare(
					"SELECT DISTINCT ref FROM (SELECT req_body_ref AS ref FROM flow WHERE req_body_ref IS NOT NULL UNION SELECT res_body_ref FROM flow WHERE res_body_ref IS NOT NULL)",
				)
				.all()
		);
		const insert = snap.prepare(
			"INSERT INTO _export_blob (ref, data) VALUES (?, ?)",
		);
		const writeAll = snap.transaction(() => {
			for (const { ref } of refRows) {
				const data = store.read(ref);
				if (data === null) {
					// the body was captured before this blob dir existed — the
					// flow row survives with its truncated flag; nothing to do
					continue;
				}
				insert.run(ref, data);
			}
		});
		writeAll();
		const stats = {
			flows: countOf(snap, "SELECT COUNT(*) AS n FROM flow"),
			blobs: countOf(snap, "SELECT COUNT(*) AS n FROM _export_blob"),
		};
		return stats;
	} finally {
		snap.close();
	}
}

/**
 * Installs a snapshot as the project database and materializes its
 * inlined blobs into `blobDir`. Run with the engine stopped.
 *
 * @param {string} snapshotPath - file produced by exportProjectSnapshot
/**
 * Opens a snapshot read-only and verifies it is a burpclone export.
 * @param {string} snapshotPath
 * @returns {import("better-sqlite3").Database}
 */
function openSnapshot(snapshotPath) {
	let snap;
	try {
		snap = new Database(snapshotPath, { readonly: true });
		if (
			countOf(
				snap,
				"SELECT COUNT(*) AS n FROM sqlite_master WHERE name = '_export_blob'",
			) !== 1
		) {
			throw new Error("missing _export_blob");
		}
		countOf(snap, "SELECT COUNT(*) AS n FROM flow");
		return snap;
	} catch (err) {
		snap?.close();
		if (err instanceof Error && /not a burpclone/.test(err.message)) {
			throw err;
		}
		throw new Error(`not a burpclone project snapshot: ${snapshotPath}`);
	}
}

/**
 * Restores a snapshot over the project database (offline). The snapshot's
 * inlined blobs are materialized back into `blobDir` and the `_export_blob`
 * table is dropped from the installed database.
 *
 * @param {string} snapshotPath - file produced by exportProjectSnapshot
 * @param {string} dbPath - the project database path to replace
 * @param {string} blobDir - the blob directory to (re)populate
 * @returns {{ flows: number, blobs: number }}
 */
export function restoreProjectSnapshot(snapshotPath, dbPath, blobDir) {
	const probe = openSnapshot(snapshotPath);
	probe.close();

	copyFileSync(snapshotPath, dbPath);
	const store = new BlobStore(blobDir);
	const db = new Database(dbPath);
	try {
		const rows = /** @type {{ ref: string, data: Buffer }[]} */ (
			db.prepare("SELECT ref, data FROM _export_blob").all()
		);
		const writeAll = db.transaction(() => {
			for (const row of rows) {
				store.write(row.data);
			}
			db.exec("DROP TABLE _export_blob");
		});
		writeAll();
		const stats = {
			flows: countOf(db, "SELECT COUNT(*) AS n FROM flow"),
			blobs: rows.length,
		};
		return stats;
	} finally {
		db.close();
	}
}

/** Flow columns copied as-is during a merge (id and parent get remapped). */
const MERGE_FLOW_COLUMNS = [
	"ts_ms",
	"duration_ms",
	"source",
	"state",
	"error",
	"fidelity",
	"in_scope",
	"scheme",
	"host",
	"port",
	"method",
	"target",
	"http_version",
	"status",
	"req_content_type",
	"res_content_type",
	"req_head",
	"req_body",
	"req_body_ref",
	"req_body_len",
	"req_body_seen",
	"req_body_truncated",
	"res_head",
	"res_body",
	"res_body_ref",
	"res_body_len",
	"res_body_seen",
	"res_body_truncated",
];

/**
 * Merges a snapshot's flows into the LIVE project database — the merge
 * counterpart of the UI's "save project". Every flow (with its text,
 * findings, browser/conn/ws events) is re-inserted with fresh ids, so
 * ids never collide and nothing currently in the project is lost. Blob
 * bodies are re-linked by their content hash (re-imports dedupe for
 * free). Intruder jobs/results and the audit log are not merged — they
 * belong to the session that produced them.
 *
 * Runs while the engine is up: one transaction on the live database.
 *
 * @param {import("better-sqlite3").Database} db - the live project database
 * @param {string} blobDir - the live blob directory
 * @param {string} snapshotPath - file produced by exportProjectSnapshot
 * @returns {{ flows: number, findings: number, events: number, blobs: number }}
 */
export function mergeProjectSnapshot(db, blobDir, snapshotPath) {
	const snap = openSnapshot(snapshotPath);
	try {
		const store = new BlobStore(blobDir);
		const snapBlobs = /** @type {{ ref: string, data: Buffer }[]} */ (
			snap.prepare("SELECT ref, data FROM _export_blob").all()
		);
		const snapFlows = /** @type {Record<string, unknown>[]} */ (
			snap.prepare(`SELECT * FROM flow ORDER BY id`).all()
		);
		const insertFlow = db.prepare(
			`INSERT INTO flow (${MERGE_FLOW_COLUMNS.join(", ")}, parent_flow_id)
			 VALUES (${MERGE_FLOW_COLUMNS.map((c) => `@${c}`).join(", ")}, @parent_flow_id)`,
		);
		const insertText = db.prepare(
			`INSERT INTO flow_text (flow_id, host, target, req_headers, res_headers, req_body, res_body)
			 VALUES (@flow_id, @host, @target, @req_headers, @res_headers, @req_body, @res_body)`,
		);
		const snapText = snap.prepare("SELECT * FROM flow_text WHERE flow_id = ?");
		const insertFinding = db.prepare(
			`INSERT INTO passive_finding (flow_id, ts_ms, check_id, severity, title, detail)
			 VALUES (@flow_id, @ts_ms, @check_id, @severity, @title, @detail)`,
		);
		const snapFindings = snap.prepare(
			"SELECT * FROM passive_finding WHERE flow_id = ?",
		);
		const insertBrowserEvent = db.prepare(
			`INSERT INTO browser_event (flow_id, kind, url, ts_ms, confidence)
			 VALUES (@flow_id, @kind, @url, @ts_ms, @confidence)`,
		);
		const snapBrowserEvents = snap.prepare(
			"SELECT * FROM browser_event WHERE flow_id = ?",
		);
		const insertConnEvent = db.prepare(
			`INSERT INTO conn_event (flow_id, kind, ts_ms, detail, host, port)
			 VALUES (@flow_id, @kind, @ts_ms, @detail, @host, @port)`,
		);
		const snapConnEvents = snap.prepare(
			"SELECT * FROM conn_event WHERE flow_id = ?",
		);

		let findings = 0;
		let events = 0;
		const mergeAll = db.transaction(() => {
			// blobs first: flow rows reference them by content hash
			for (const blob of snapBlobs) {
				store.write(blob.data);
			}
			/** @type {Map<number, number>} */
			const idMap = new Map();
			/** @type {Array<{ oldId: number, parentFlowId: number | null }>} */
			const staged = [];
			for (const flow of snapFlows) {
				/** @type {Record<string, unknown>} */
				const params = { parent_flow_id: null };
				for (const col of MERGE_FLOW_COLUMNS) {
					params[col] = flow[col];
				}
				staged.push({
					oldId: Number(flow.id),
					/** @type {number | null} */
					parentFlowId:
						typeof flow.parent_flow_id === "number"
							? flow.parent_flow_id
							: null,
				});
				const info = insertFlow.run(params);
				idMap.set(Number(flow.id), Number(info.lastInsertRowid));
			}
			// second pass: parents + per-flow dependents
			for (const { oldId, parentFlowId } of staged) {
				const newId = idMap.get(oldId);
				if (newId === undefined) continue;
				if (parentFlowId !== null) {
					const mapped = idMap.get(parentFlowId);
					if (mapped !== undefined) {
						db.prepare("UPDATE flow SET parent_flow_id = ? WHERE id = ?").run(
							mapped,
							newId,
						);
					}
				}
				const text = /** @type {Record<string, unknown> | undefined} */ (
					snapText.get(oldId)
				);
				if (text !== undefined) {
					insertText.run({
						flow_id: newId,
						host: text.host,
						target: text.target,
						req_headers: text.req_headers,
						res_headers: text.res_headers,
						req_body: text.req_body,
						res_body: text.res_body,
					});
				}
				for (const f of snapFindings.all(oldId)) {
					const finding = /** @type {Record<string, unknown>} */ (f);
					insertFinding.run({
						flow_id: newId,
						ts_ms: finding.ts_ms,
						check_id: finding.check_id,
						severity: finding.severity,
						title: finding.title,
						detail: finding.detail,
					});
					findings += 1;
				}
				for (const e of snapBrowserEvents.all(oldId)) {
					const event = /** @type {Record<string, unknown>} */ (e);
					insertBrowserEvent.run({
						flow_id: newId,
						kind: event.kind,
						url: event.url,
						ts_ms: event.ts_ms,
						confidence: event.confidence,
					});
					events += 1;
				}
				for (const e of snapConnEvents.all(oldId)) {
					const event = /** @type {Record<string, unknown>} */ (e);
					insertConnEvent.run({
						flow_id: newId,
						kind: event.kind,
						ts_ms: event.ts_ms,
						detail: event.detail,
						host: event.host,
						port: event.port,
					});
					events += 1;
				}
			}
		});
		mergeAll();
		return {
			flows: snapFlows.length,
			findings,
			events,
			blobs: snapBlobs.length,
		};
	} finally {
		snap.close();
	}
}

/** Snapshot filename for a timestamp. */
export function snapshotFilename(now = Date.now()) {
	return `burpclone-project-${new Date(now)
		.toISOString()
		.replace(/[:.]/g, "-")}.sqlite`;
}

/**
 * Removes the temp export file (the REST layer streams it to the client).
 * @param {string} path
 */
export function removeTempFile(path) {
	rmSync(path, { force: true });
}

/**
 * Default temp location next to the blob dir.
 * @param {string} blobDir
 * @param {string} name
 */
export function tempSnapshotPath(blobDir, name) {
	return join(blobDir, name);
}
