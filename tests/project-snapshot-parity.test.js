import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { restoreProjectSnapshot } from "../engine/project/restore.js";
import {
	exportProjectSnapshot,
	mergeProjectSnapshot,
} from "../engine/project/snapshot.js";
import { openSnapshot } from "../engine/project/snapshot_io.js";
import { readSnapshotManifest } from "../engine/project/snapshot_policy.js";
import { BlobStore } from "../engine/store/blobs.js";
import {
	getRepeaterPocBody,
	openDb,
	searchFlows,
} from "../engine/store/repo.js";
import { seedGoldenProject } from "./helpers/project_fixture.js";

/** @type {string[]} */
const tempDirs = [];
afterEach(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	tempDirs.length = 0;
});

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "bc-snapshot-parity-"));
	tempDirs.push(root);
	return {
		root,
		blobs: join(root, "source-blobs"),
		liveBlobs: join(root, "live-blobs"),
		path: join(root, "golden.sqlite"),
	};
}

/** @param {import("better-sqlite3").Database} db @param {string} sql */
function rows(db, sql) {
	return /** @type {Record<string, unknown>[]} */ (db.prepare(sql).all());
}

/** @param {ReturnType<typeof fixture>} f */
function exportedSnapshot(f) {
	const source = seedGoldenProject(f.blobs);
	const stats = exportProjectSnapshot(source.db, f.blobs, f.path);
	source.db.close();
	return { source, stats };
}

describe("versioned snapshot semantic parity", () => {
	it("merges every portable evidence table and imports behavior inertly", () => {
		const f = fixture();
		const { stats } = exportedSnapshot(f);
		expect(stats).toMatchObject({ flows: 2, blobs: 1, missing_blobs: 0 });
		const snap = openSnapshot(f.path);
		// v5 (Phase 5): ws_message gains disposition/via/original_payload;
		// v0–v4 imports stay compatible (older rows default the new columns)
		expect(readSnapshotManifest(snap).formatVersion).toBe(5);
		snap.close();

		const live = openDb(":memory:");
		const merged = mergeProjectSnapshot(live, f.liveBlobs, f.path);
		expect(merged).toMatchObject({
			flows: 2,
			findings: 1,
			events: 4,
			ws_messages: 2,
			trailers: 2,
			dom_sinks: 2,
			repeater_pocs: 2,
			oast_tokens: 1,
			oast_interactions: 2,
			scope_rules: 1,
			rules: 1,
			hooks: 1,
			macros: 1,
			role_profiles: 0,
			investigations: 1,
			evidence_links: 5,
			flow_relations: 1,
		});
		const parent = /** @type {Record<string, any>} */ (
			live.prepare("SELECT * FROM flow WHERE target = '/parent'").get()
		);
		const child = /** @type {Record<string, any>} */ (
			live.prepare("SELECT * FROM flow WHERE target = '/child'").get()
		);
		expect(child.parent_flow_id).toBe(parent.id);
		expect(child.tls_info).toContain("TLSv1.3");
		expect(child.tags).toBe('["golden","parity"]');
		expect(child.notes).toBe("proof notes");
		expect(child.exchange_id).toBe("exchange-child");
		expect(searchFlows(live, "golden-needle").map((flow) => flow.id)).toEqual([
			child.id,
		]);

		const browser = rows(live, "SELECT * FROM browser_event ORDER BY id");
		expect(browser[0]).toMatchObject({
			flow_id: child.id,
			tab_id: "tab-1",
			frame_id: "frame-1",
			resource_type: "document",
			request_id: "cdp-1",
		});
		expect(browser[1]).toMatchObject({ flow_id: null, kind: "nav_blocked" });
		expect(
			rows(live, "SELECT * FROM conn_event WHERE flow_id IS NULL"),
		).toHaveLength(1);
		const ws = rows(live, "SELECT * FROM ws_message ORDER BY id");
		expect(ws[0]).toMatchObject({
			flow_id: child.id,
			size: 5,
			note: null,
			disposition: "forwarded",
			via: null,
			original_payload: null,
		});
		expect(ws[1]).toMatchObject({
			size: 20,
			note: "truncated",
			disposition: "edited",
			via: "intercept",
		});
		expect(
			Buffer.from(/** @type {Buffer} */ (ws[1].original_payload)).toString(),
		).toBe("original");
		expect(
			rows(live, "SELECT name, value FROM flow_trailer ORDER BY id"),
		).toEqual([
			{ name: "x-proof", value: "one" },
			{ name: "x-proof", value: "two" },
		]);
		expect(
			rows(live, "SELECT * FROM dom_sink_event ORDER BY id").map(
				(row) => row.flow_id,
			),
		).toEqual([child.id, null]);

		const token = /** @type {Record<string, any>} */ (
			live.prepare("SELECT * FROM oast_token").get()
		);
		expect(token).toMatchObject({
			token: "golden-oast",
			flow_id: child.id,
			label: "payload-label",
		});
		const interactions = rows(
			live,
			"SELECT * FROM oast_interaction ORDER BY id",
		);
		expect(interactions[0]).toMatchObject({ token_id: token.id, body_len: 8 });
		expect(interactions[1]).toMatchObject({
			token_id: null,
			token: "unknown-oast",
		});
		const pocs = rows(live, "SELECT * FROM repeater_poc ORDER BY id");
		expect(pocs[0]).toMatchObject({ flow_id: child.id, claimed_at: null });
		expect(pocs[1]).toMatchObject({ flow_id: null, claimed_at: 19 });
		expect(
			getRepeaterPocBody(
				live,
				new BlobStore(f.liveBlobs),
				Number(pocs[0].id),
			)?.equals(Buffer.alloc(300_000, 0x5a)),
		).toBe(true);

		const investigation = /** @type {Record<string, any>} */ (
			live.prepare("SELECT * FROM investigation").get()
		);
		expect(investigation.title).toBe("golden case");
		const evidence = rows(
			live,
			"SELECT kind, evidence_id, role FROM evidence_link ORDER BY id",
		);
		expect(evidence[0]).toEqual({
			kind: "flow",
			evidence_id: child.id,
			role: "baseline",
		});
		expect(evidence[1]).toEqual({
			kind: "oast_interaction",
			evidence_id: interactions[0].id,
			role: "proof",
		});
		expect(evidence[2]).toEqual({
			kind: "dom_sink_event",
			evidence_id: rows(live, "SELECT * FROM dom_sink_event")[0].id,
			role: "proof",
		});
		expect(evidence[3]).toEqual({
			kind: "passive_finding",
			evidence_id: rows(live, "SELECT * FROM passive_finding")[0].id,
			role: "proof",
		});
		expect(evidence[4]).toEqual({
			kind: "repeater_poc",
			evidence_id: pocs[0].id,
			role: "proof",
		});
		expect(
			rows(live, "SELECT from_flow_id, to_flow_id, kind FROM flow_relation"),
		).toEqual([
			{
				from_flow_id: child.id,
				to_flow_id: parent.id,
				kind: "derived_from",
			},
		]);

		expect(live.prepare("SELECT enabled FROM scope_rule").get()).toEqual({
			enabled: 0,
		});
		expect(live.prepare("SELECT enabled FROM rule").get()).toEqual({
			enabled: 0,
		});
		expect(live.prepare("SELECT enabled FROM hook").get()).toEqual({
			enabled: 0,
		});
		expect(
			live
				.prepare(
					"SELECT tokens, last_run_ms, last_status, last_error FROM macro",
				)
				.get(),
		).toEqual({
			tokens: "{}",
			last_run_ms: null,
			last_status: null,
			last_error: null,
		});
		expect(rows(live, "SELECT * FROM audit_log")).toHaveLength(0);
		expect(rows(live, "SELECT * FROM intruder_job")).toHaveLength(0);
		expect(rows(live, "SELECT * FROM intruder_result")).toHaveLength(0);
		live.close();
	});

	it("resolves exchange and OAST identity collisions on repeated imports", () => {
		const f = fixture();
		exportedSnapshot(f);
		const live = openDb(":memory:");
		live
			.prepare(`INSERT INTO flow (ts_ms, scheme, host, port, method, target, state, source, req_head, exchange_id)
		 VALUES (1, 'http', 'live.local', 80, 'GET', '/', 'complete', 'proxy', ?, 'exchange-child')`)
			.run(Buffer.from("GET / HTTP/1.1\r\n\r\n"));
		live
			.prepare(
				"INSERT INTO oast_token (token, ts_ms) VALUES ('golden-oast', 1)",
			)
			.run();
		const first = mergeProjectSnapshot(live, f.liveBlobs, f.path);
		expect(first.remapped_exchange_ids).toBe(1);
		expect(first.reused_oast_tokens).toBe(1);
		expect(rows(live, "SELECT * FROM oast_token")).toHaveLength(1);
		const imported = /** @type {Record<string, any>} */ (
			live.prepare("SELECT * FROM flow WHERE target = '/child'").get()
		);
		expect(imported.exchange_id).not.toBe("exchange-child");
		expect(imported.exchange_id).toMatch(/^[0-9a-f-]{36}$/);
		expect(() => mergeProjectSnapshot(live, f.liveBlobs, f.path)).not.toThrow();
		expect(rows(live, "SELECT * FROM oast_token")).toHaveLength(1);
		live.close();
	});

	it("reads a genuinely older v0 shape with legacy defaults and absent tables", () => {
		const f = fixture();
		exportedSnapshot(f);
		const snap = openDb(f.path);
		snap.exec(`DROP TABLE _export_manifest;
			DROP INDEX idx_flow_exchange_id;
			ALTER TABLE flow DROP COLUMN exchange_id;
			DROP INDEX idx_browser_event_ts;
			ALTER TABLE browser_event DROP COLUMN kind;
			ALTER TABLE browser_event DROP COLUMN url;
			ALTER TABLE browser_event DROP COLUMN ts_ms;
			ALTER TABLE ws_message DROP COLUMN size;
			ALTER TABLE ws_message DROP COLUMN note;
			ALTER TABLE ws_message DROP COLUMN disposition;
			ALTER TABLE ws_message DROP COLUMN via;
			ALTER TABLE ws_message DROP COLUMN original_payload;
			DROP TABLE oast_interaction;
			DROP TABLE oast_token;
			DROP TABLE repeater_poc;
			DROP TABLE dom_sink_event;
			DROP TABLE flow_trailer;
			DROP TABLE passive_finding;
			DROP TABLE flow_relation;
			DROP TABLE evidence_link;
			DROP TABLE investigation;`);
		snap.close();
		const live = openDb(":memory:");
		expect(() => mergeProjectSnapshot(live, f.liveBlobs, f.path)).not.toThrow();
		expect(
			live
				.prepare("SELECT exchange_id FROM flow WHERE target = '/child'")
				.get(),
		).toEqual({ exchange_id: null });
		expect(
			live
				.prepare(
					"SELECT kind, url, ts_ms FROM browser_event ORDER BY id LIMIT 1",
				)
				.get(),
		).toEqual({ kind: "correlation", url: null, ts_ms: 0 });
		expect(
			live
				.prepare(
					"SELECT size, note, disposition, via, original_payload FROM ws_message ORDER BY id LIMIT 1",
				)
				.get(),
		).toEqual({
			size: 0,
			note: null,
			disposition: "forwarded",
			via: null,
			original_payload: null,
		});
		live.close();
	});

	it("imports a v4 snapshot whose ws_message lacks the v5 columns", () => {
		const f = fixture();
		exportedSnapshot(f);
		const snap = openDb(f.path);
		snap.exec(`UPDATE _export_manifest SET format_version = 4;
			ALTER TABLE ws_message DROP COLUMN disposition;
			ALTER TABLE ws_message DROP COLUMN via;
			ALTER TABLE ws_message DROP COLUMN original_payload;`);
		snap.close();
		const live = openDb(":memory:");
		mergeProjectSnapshot(live, f.liveBlobs, f.path);
		expect(
			live
				.prepare(
					"SELECT disposition, via, original_payload FROM ws_message ORDER BY id",
				)
				.all(),
		).toEqual([
			{ disposition: "forwarded", via: null, original_payload: null },
			{ disposition: "forwarded", via: null, original_payload: null },
		]);
		live.close();
	});

	it("rejects future formats and keeps offline restore semantics intact", () => {
		const f = fixture();
		exportedSnapshot(f);
		const future = openDb(f.path);
		future.prepare("UPDATE _export_manifest SET format_version = 99").run();
		future.close();
		const live = openDb(":memory:");
		expect(() => mergeProjectSnapshot(live, f.liveBlobs, f.path)).toThrow(
			/unsupported project snapshot format version 99/,
		);
		live.close();

		const current = openDb(f.path);
		current.prepare("UPDATE _export_manifest SET format_version = 1").run();
		current.close();
		const restored = restoreProjectSnapshot(
			f.path,
			join(f.root, "restored.sqlite"),
			join(f.root, "restored-blobs"),
		);
		expect(restored.flows).toBe(2);
		const restoredDb = openDb(join(f.root, "restored.sqlite"));
		expect(rows(restoredDb, "SELECT * FROM audit_log")).toHaveLength(1);
		expect(rows(restoredDb, "SELECT * FROM intruder_job")).toHaveLength(1);
		expect(
			rows(
				restoredDb,
				"SELECT * FROM sqlite_master WHERE name IN ('_export_blob', '_export_manifest')",
			),
		).toHaveLength(0);
		restoredDb.close();
	});
});
