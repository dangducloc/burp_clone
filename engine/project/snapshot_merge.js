// Live project merge. Offline restore intentionally has different semantics:
// it preserves session tables, while merge excludes them by manifest policy.
import { BlobStore } from "../store/blobs.js";
import { openSnapshot } from "./snapshot_io.js";
import { mergeFlows } from "./snapshot_merge_flows.js";
import { mergeOastEvidence } from "./snapshot_merge_oast.js";
import {
	mergeCaseTables,
	mergeConfiguration,
	mergeExtensionRuns,
	mergeFlowTables,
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
			const { counts: tables, rowIds } = mergeFlowTables(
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
			const extensionRuns = mergeExtensionRuns(
				db,
				snap,
				manifest.formatVersion,
			);
			const config = mergeConfiguration(db, snap, manifest.formatVersion);
			const cases = mergeCaseTables(
				db,
				snap,
				manifest.formatVersion,
				flows.idMap,
				rowIds,
				oast.interactionIds,
				extensionRuns.runIds,
			);
			return { flows, tables, oast, config, extensionRuns, cases };
		});
		const { flows, tables, oast, config, extensionRuns, cases } = mergeAll();
		return {
			flows: flows.count,
			findings: tables.passive_finding ?? 0,
			events: (tables.browser_event ?? 0) + (tables.conn_event ?? 0),
			blobs: blobs.length,
			ws_messages: tables.ws_message ?? 0,
			trailers: tables.flow_trailer ?? 0,
			dom_sinks: tables.dom_sink_event ?? 0,
			repeater_pocs: tables.repeater_poc ?? 0,
			extension_runs: extensionRuns.count,
			oast_tokens: oast.tokens,
			oast_interactions: oast.interactions,
			reused_oast_tokens: oast.reused,
			scope_rules: config.scope_rule ?? 0,
			rules: config.rule ?? 0,
			hooks: config.hook ?? 0,
			macros: config.macro ?? 0,
			role_profiles: config.role_profile ?? 0,
			remapped_exchange_ids: flows.remappedExchangeIds,
			investigations: cases.investigations,
			evidence_links: cases.evidence_links,
			flow_relations: cases.flow_relations,
			missing_blobs: manifest.missingBlobs.length,
		};
	} finally {
		snap.close();
	}
}
