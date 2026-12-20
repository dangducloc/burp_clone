// Tamper-evident audit log tests (Phase 3 Stage 1.3, I-22).
//
// The gate: audit edits/deletes/truncation/recompute are detected against
// the documented anchor. Every detection path gets a fixture here, plus the
// legacy backfill, the anchor signature (Ed25519, node:crypto — no new
// dependency), and the REST surface (verify + checkpoint, operator auth).
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generateApiAuth } from "../engine/api/auth.js";
import { createApiApp } from "../engine/api/rest.js";

/** @typedef {import("../engine/store/audit_chain.js").AuditChainRow} AuditChainRow */
import {
	AUDIT_GENESIS,
	addAuditEntry,
	chainAuditLog,
	computeEntryHash,
	openDb,
	signAuditCheckpoint,
	verifyAudit,
} from "../engine/store/repo.js";

/** @type {Array<() => Promise<void>>} */
const cleanups = [];
afterEach(async () => {
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
	delete process.env.BC_AUDIT_KEY_PATH;
	delete process.env.BC_AUDIT_ANCHOR_PATH;
});

/**
 * @param {import("better-sqlite3").Database} db
 * @param {number} n
 */
function addEntries(db, n) {
	for (let i = 1; i <= n; i += 1) {
		addAuditEntry(db, {
			actor: "user",
			action: `action-${i}`,
			params: JSON.stringify({ i }),
			resultSummary: `entry ${i}`,
		});
	}
}

/**
 * The SQL triggers block UPDATE/DELETE against engine bugs — not against
 * someone editing the database file directly (001_init.sql says exactly
 * this). A file-level attacker drops the triggers first; that is the threat
 * the hash chain + anchor exist to DETECT.
 * @param {import("better-sqlite3").Database} db
 */
function breakAppendOnly(db) {
	db.exec("DROP TRIGGER audit_log_no_update");
	db.exec("DROP TRIGGER audit_log_no_delete");
}

/**
 * An attacker's recomputation: rewrite one entry, then re-chain every hash
 * from `fromSeq` so the walk alone cannot tell. The checkpoint is the anchor
 * that catches it.
 * @param {import("better-sqlite3").Database} db
 * @param {number} fromSeq
 * @param {(row: AuditChainRow) => void} edit
 */
function recomputeFrom(db, fromSeq, edit) {
	const rows = /** @type {AuditChainRow[]} */ (
		db
			.prepare("SELECT * FROM audit_log WHERE seq >= ? ORDER BY seq")
			.all(fromSeq)
	);
	let prev =
		fromSeq === 1
			? AUDIT_GENESIS
			: /** @type {{ entry_hash: string }} */ (
					db
						.prepare("SELECT entry_hash FROM audit_log WHERE seq = ?")
						.get(fromSeq - 1)
				).entry_hash;
	const update = db.prepare(
		"UPDATE audit_log SET action = @action, prev_hash = @prevHash, entry_hash = @entryHash WHERE seq = @seq",
	);
	for (const row of rows) {
		edit(row);
		const entry = { ...row, prev_hash: prev, entry_hash: "" };
		const hash = computeEntryHash(entry);
		update.run({
			seq: row.seq,
			action: row.action,
			prevHash: prev,
			entryHash: hash,
		});
		prev = hash;
	}
}

describe("the hash chain", () => {
	it("chains every entry and verifies", () => {
		const db = openDb(":memory:");
		cleanups.push(async () => {
			db.close();
		});
		addEntries(db, 5);
		const rows = /** @type {Array<Record<string, any>>} */ (
			db.prepare("SELECT * FROM audit_log ORDER BY seq").all()
		);
		expect(rows).toHaveLength(5);
		expect(rows[0].seq).toBe(1);
		expect(rows[0].prev_hash).toBe(AUDIT_GENESIS);
		for (const [index, row] of rows.entries()) {
			expect(row.seq).toBe(index + 1);
			expect(row.entry_hash).toBe(
				computeEntryHash(/** @type {AuditChainRow} */ (row)),
			);
		}
		const result = verifyAudit(db);
		expect(result).toMatchObject({ ok: true, entries: 5, brokenAt: null });
	});

	it("detects an edited entry at its exact position", () => {
		const db = openDb(":memory:");
		cleanups.push(async () => {
			db.close();
		});
		addEntries(db, 4);
		breakAppendOnly(db);
		db.prepare("UPDATE audit_log SET action = 'tampered' WHERE seq = 2").run();
		const result = verifyAudit(db);
		expect(result.ok).toBe(false);
		expect(result.brokenAt).toMatchObject({ seq: 2 });
		expect(result.brokenAt?.reason).toContain("entry_hash mismatch");
	});

	it("detects a deleted middle entry (seq gap)", () => {
		const db = openDb(":memory:");
		cleanups.push(async () => {
			db.close();
		});
		addEntries(db, 4);
		breakAppendOnly(db);
		db.prepare("DELETE FROM audit_log WHERE seq = 2").run();
		const result = verifyAudit(db);
		expect(result.ok).toBe(false);
		expect(result.brokenAt).toMatchObject({ seq: 3 });
		expect(result.brokenAt?.reason).toContain("seq gap");
	});

	it("detects a deleted head", () => {
		const db = openDb(":memory:");
		cleanups.push(async () => {
			db.close();
		});
		addEntries(db, 3);
		breakAppendOnly(db);
		db.prepare("DELETE FROM audit_log WHERE seq = 1").run();
		const result = verifyAudit(db);
		expect(result.ok).toBe(false);
		expect(result.brokenAt?.reason).toContain("head deleted");
	});

	it("backfills a legacy log on open (one transaction, idempotent)", () => {
		const dir = mkdtempSync(join(tmpdir(), "bc-audit-"));
		cleanups.push(async () => {
			rmSync(dir, { recursive: true, force: true });
		});
		const dbPath = join(dir, "project.sqlite");
		// a log written "before Stage 1.3": rows with no chain columns
		const legacy = openDb(dbPath);
		legacy
			.prepare(
				"INSERT INTO audit_log (ts_ms, actor, action, params, result_summary) VALUES (?, 'user', 'legacy', '{}', '')",
			)
			.run(Date.now());
		legacy
			.prepare(
				"INSERT INTO audit_log (ts_ms, actor, action, params, result_summary) VALUES (?, 'agent', 'legacy-2', '{}', '')",
			)
			.run(Date.now());
		legacy.close();
		// the engine comes back: openDb chains the legacy rows
		const reopened = openDb(dbPath);
		cleanups.push(async () => {
			reopened.close();
		});
		addAuditEntry(reopened, {
			actor: "user",
			action: "post-backfill",
			params: "{}",
		});
		const result = verifyAudit(reopened);
		expect(result).toMatchObject({ ok: true, entries: 3 });
		// and the backfill is a no-op on a chained log
		expect(chainAuditLog(reopened)).toBe(0);
	});
});

describe("the signed anchor", () => {
	/** An operator keypair (Ed25519, node:crypto — no new dependency). */
	function operatorKey() {
		const { privateKey, publicKey } = generateKeyPairSync("ed25519");
		return {
			privatePem: privateKey
				.export({ type: "pkcs8", format: "pem" })
				.toString(),
			publicPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
		};
	}

	it("binds the chain head; appends past it stay valid", () => {
		const db = openDb(":memory:");
		cleanups.push(async () => {
			db.close();
		});
		const key = operatorKey();
		addEntries(db, 4);
		signAuditCheckpoint(db, key.privatePem);
		expect(verifyAudit(db)).toMatchObject({
			ok: true,
			checkpoint: { seq: 4, valid: true, source: "database" },
		});
		// legitimate appends after the checkpoint do not break it
		addEntries(db, 3);
		const result = verifyAudit(db);
		expect(result.ok).toBe(true);
		expect(result.checkpoint).toMatchObject({ seq: 4, valid: true });
		expect(result.entries).toBe(7);
	});

	it("detects a full-chain recomputation that bypassed the checkpoint", () => {
		const db = openDb(":memory:");
		cleanups.push(async () => {
			db.close();
		});
		const key = operatorKey();
		addEntries(db, 4);
		signAuditCheckpoint(db, key.privatePem);
		// the attacker edits entry 2 and re-chains everything from there —
		// the walk alone cannot tell, the checkpointed head can
		breakAppendOnly(db);
		recomputeFrom(db, 2, (row) => {
			if (row.seq === 2) row.action = "tampered";
		});
		const walkOnly = verifyAudit(db);
		expect(walkOnly.brokenAt).toBeNull(); // the recomputed chain is self-consistent
		const result = verifyAudit(db);
		expect(result.ok).toBe(false);
		expect(result.checkpoint).toMatchObject({ valid: false });
		expect(result.checkpoint?.reason).toContain("recomputed");
	});

	it("detects truncation below the checkpoint", () => {
		const db = openDb(":memory:");
		cleanups.push(async () => {
			db.close();
		});
		const key = operatorKey();
		addEntries(db, 7);
		signAuditCheckpoint(db, key.privatePem);
		breakAppendOnly(db);
		db.prepare("DELETE FROM audit_log WHERE seq > 4").run();
		const result = verifyAudit(db);
		expect(result.ok).toBe(false);
		expect(result.checkpoint?.valid).toBe(false);
		expect(result.checkpoint?.reason).toContain("truncated");
	});

	it("verifies an anchor file against the operator key", () => {
		const dir = mkdtempSync(join(tmpdir(), "bc-audit-"));
		cleanups.push(async () => {
			rmSync(dir, { recursive: true, force: true });
		});
		const db = openDb(":memory:");
		cleanups.push(async () => {
			db.close();
		});
		const key = operatorKey();
		const anchorPath = join(dir, "anchor.json");
		addEntries(db, 3);
		signAuditCheckpoint(db, key.privatePem, anchorPath);
		const anchored = verifyAudit(db, {
			anchorPath,
			publicKeyPem: key.publicPem,
		});
		expect(anchored).toMatchObject({
			ok: true,
			checkpoint: { source: "anchor", valid: true, seq: 3 },
		});
		// a tampered anchor file fails its signature
		const anchor = JSON.parse(readFileSync(anchorPath, "utf8"));
		anchor.seq = 99;
		writeFileSync(anchorPath, JSON.stringify(anchor));
		const tampered = verifyAudit(db, {
			anchorPath,
			publicKeyPem: key.publicPem,
		});
		expect(tampered.ok).toBe(false);
		expect(tampered.checkpoint?.reason).toContain("signature invalid");
	});
});

describe("the REST audit surface", () => {
	async function engineApp() {
		const db = openDb(":memory:");
		const auth = generateApiAuth();
		const app = createApiApp({ db, auth, blobStore: null });
		await app.listen({ port: 0, host: "127.0.0.1" });
		const address = /** @type {{ port: number }} */ (app.server.address());
		cleanups.push(async () => {
			await app.close();
			db.close();
		});
		return { db, auth, url: `http://127.0.0.1:${address.port}` };
	}

	it("verify requires the operator credential", async () => {
		const engine = await engineApp();
		const res = await fetch(`${engine.url}/v1/audit/verify`);
		expect(res.status).toBe(401);
	});

	it("verifies and checkpoints through the API", async () => {
		const engine = await engineApp();
		const headers = {
			authorization: `Bearer ${engine.auth.credential}`,
			"content-type": "application/json",
		};
		addEntries(engine.db, 3);
		const verified = await fetch(`${engine.url}/v1/audit/verify`, { headers });
		expect(verified.status).toBe(200);
		expect(await verified.json()).toMatchObject({ ok: true, entries: 3 });

		// no signing key configured: a typed error, never a silent success
		// (no JSON content-type: Fastify rejects an empty JSON body with 400
		// before the route runs — the route reads none)
		const noKey = await fetch(`${engine.url}/v1/audit/checkpoint`, {
			method: "POST",
			headers: { authorization: `Bearer ${engine.auth.credential}` },
		});
		expect(noKey.status).toBe(501);
		expect(await noKey.json()).toMatchObject({
			error: "audit-signing-key-not-configured",
		});

		// with the operator key + anchor: signed, anchored, still verifiable
		const dir = mkdtempSync(join(tmpdir(), "bc-audit-"));
		cleanups.push(async () => {
			rmSync(dir, { recursive: true, force: true });
		});
		const key = generateKeyPairSync("ed25519");
		const keyPath = join(dir, "operator.pem");
		writeFileSync(
			keyPath,
			key.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
			{ mode: 0o600 },
		);
		const anchorPath = join(dir, "anchor.json");
		process.env.BC_AUDIT_KEY_PATH = keyPath;
		process.env.BC_AUDIT_ANCHOR_PATH = anchorPath;
		const signed = await fetch(`${engine.url}/v1/audit/checkpoint`, {
			method: "POST",
			headers,
			body: "{}",
		});
		expect(signed.status).toBe(200);
		const body =
			/** @type {{ checkpoint: { seq: number, anchored: boolean, signature: string } }} */ (
				await signed.json()
			);
		expect(body.checkpoint.seq).toBe(3);
		expect(body.checkpoint.anchored).toBe(true);
		expect(body.checkpoint.signature).toMatch(/^[0-9a-f]+$/);

		const after = await fetch(`${engine.url}/v1/audit/verify`, { headers });
		expect(await after.json()).toMatchObject({
			ok: true,
			checkpoint: { source: "anchor", valid: true, seq: 3 },
		});
	});
});
