// Live project merge. Offline restore intentionally has different semantics:
// it preserves session tables, while merge excludes them by manifest policy.
import { BlobStore } from "../store/blobs.js";
import { openSnapshot } from "./snapshot_io.js";
import { mergeFlows } from "./snapshot_merge_flows.js";
import {
	mergeConfiguration,
	mergeFlowTables,
	mergeOastEvidence,
} from "./snapshot_merge_tables.js";
import { readSnapshotManifest } from "./snapshot_policy.js";

/**
 * Merges portable evidence into a running project in one transaction. Every
 * dependent flow reference uses the single map returned by mergeFlows.
 * Intruder execution state and audit history stay session-local; flow_fts is
 * rebuilt by the flow_text triggers.
 *
 * @param {import("better-sqlite3").Database} db
 * @param {string} blobDir
 * @param {string} snapshotPath
 */
export function mergeProjectSnapshot(db, blobDir, snapshotPath) {
	const snap = openSnapshot(snapshotPath);
	try {
		const manifest = readSnapshotManifest(snap);
		const store = new BlobStore(blobDir);
		const blobs = /** @type {{ ref: string, data: Buffer }[]} */ (
			snap.prepare("SELECT ref, data FROM _export_blob").all()
		);
		const mergeAll = db.transaction(() => {
			for (const blob of blobs) store.write(blob.data);
			const flows = mergeFlows(db, snap, manifest.formatVersion);
			const tables = mergeFlowTables(
				db,
				snap,
				manifest.formatVersion,
				flows.idMap,
			);
			const oast = mergeOastEvidence(
				db,
				snap,
				manifest.formatVersion,
				flows.idMap,
			);
			const config = mergeConfiguration(db, snap, manifest.formatVersion);
			return { flows, tables, oast, config };
		});
		const { flows, tables, oast, config } = mergeAll();
		return {
			flows: flows.count,
			findings: tables.passive_finding ?? 0,
			events: (tables.browser_event ?? 0) + (tables.conn_event ?? 0),
			blobs: blobs.length,
			ws_messages: tables.ws_message ?? 0,
			trailers: tables.flow_trailer ?? 0,
			dom_sinks: tables.dom_sink_event ?? 0,
			repeater_pocs: tables.repeater_poc ?? 0,
			oast_tokens: oast.tokens,
			oast_interactions: oast.interactions,
			reused_oast_tokens: oast.reused,
			scope_rules: config.scope_rule ?? 0,
			rules: config.rule ?? 0,
			hooks: config.hook ?? 0,
			macros: config.macro ?? 0,
			remapped_exchange_ids: flows.remappedExchangeIds,
			missing_blobs: manifest.missingBlobs.length,
		};
	} finally {
		snap.close();
	}
}
