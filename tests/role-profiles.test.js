// Named role profiles (Phase 3 Stage 1.7).
//
// The gate: roles are name-only, consumed only by the sender. These tests
// prove: values are encrypted at rest and never appear in listings, results,
// audit or exports; the matrix resolves names inside the engine; unknown and
// unconfigured roles are refused before anything is sent; inline headers are
// a deprecated one-shot with a warning; snapshot imports carry names with
// values reset; and the CLI round-trips through a real child process.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMcpServer } from "../engine/api/mcp_server.js";
import { runAuthzMatrix } from "../engine/authz/manager.js";
import {
	deleteRole,
	listRoles,
	resolveRoleHeaders,
	roleFingerprint,
	setRole,
} from "../engine/authz/roles.js";
import { sendRaw } from "../engine/pipeline/sender.js";
import { exportProjectSnapshot } from "../engine/project/snapshot.js";
import { mergeProjectSnapshot } from "../engine/project/snapshot_merge.js";
import { listAuditEntries, listFlows, openDb } from "../engine/store/repo.js";

/** @type {Array<() => Promise<void>>} */
const cleanups = [];
/** @type {string[]} */
const dirs = [];

beforeEach(() => {
	// every test gets an isolated local role key — the store never shares a
	// key with another test (and never touches the repo's data/ directory)
	const dir = mkdtempSync(join(tmpdir(), "bc-roles-"));
	dirs.push(dir);
	process.env.BC_ROLE_KEY_PATH = join(dir, "role-key");
});

afterEach(async () => {
	delete process.env.BC_ROLE_KEY_PATH;
	for (const c of cleanups.reverse()) await c();
	cleanups.length = 0;
	for (const dir of dirs.splice(0)) {
		rmSync(dir, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 50,
		});
	}
});

/**
 * An origin that answers per credential: anonymous sees "public", the admin
 * token sees "admin-panel", anything else sees "forbidden" (403).
 * @returns {Promise<{ port: number, seen: string[] }>}
 */
async function credentialOrigin() {
	/** @type {string[]} */
	const seen = [];
	const server = http.createServer((req, res) => {
		const auth = req.headers.authorization ?? "";
		seen.push(auth);
		const body =
			auth === "Bearer admin-token"
				? "admin-panel"
				: auth === ""
					? "public"
					: "forbidden";
		res.writeHead(auth === "" || auth === "Bearer admin-token" ? 200 : 403, {
			"content-type": "text/plain",
			"content-length": Buffer.byteLength(body),
		});
		res.end(body);
	});
	await new Promise((r) => server.listen(0, "127.0.0.1", () => r(undefined)));
	cleanups.push(
		() =>
			new Promise((r) => {
				server.closeAllConnections?.();
				server.close(() => r(undefined));
			}),
	);
	return {
		port: /** @type {import("node:net").AddressInfo} */ (server.address()).port,
		seen,
	};
}

describe("the role store", () => {
	it("stores values encrypted; listings carry metadata only", () => {
		const db = openDb(":memory:");
		cleanups.push(async () => {
			db.close();
		});
		setRole(db, "admin", { Authorization: "Bearer admin-token" });
		const roles = listRoles(db);
		expect(roles).toHaveLength(1);
		expect(roles[0]).toMatchObject({
			name: "admin",
			header_count: 1,
		});
		expect(roles[0].fingerprint).toMatch(/^[0-9a-f]{64}$/);
		// the value is nowhere in the listing…
		expect(JSON.stringify(roles)).not.toContain("admin-token");
		// …nor in the stored cipher (base64 of iv|tag|ciphertext)
		const row = /** @type {{ cipher: string }} */ (
			db.prepare("SELECT cipher FROM role_profile WHERE name = 'admin'").get()
		);
		expect(row.cipher).not.toContain("admin-token");
		expect(Buffer.from(row.cipher, "base64").toString("latin1")).not.toContain(
			"admin-token",
		);
		// …and resolution round-trips for the sender only
		expect(resolveRoleHeaders(db, "admin")).toEqual({
			Authorization: "Bearer admin-token",
		});
	});

	it("fingerprints are stable, distinct, and not the value's hash", () => {
		const a = roleFingerprint({ Authorization: "Bearer x", Cookie: "s=1" });
		// header order does not change the role
		const b = roleFingerprint({ Cookie: "s=1", Authorization: "Bearer x" });
		const c = roleFingerprint({ Authorization: "Bearer y" });
		expect(a).toBe(b);
		expect(a).not.toBe(c);
		// the fingerprint is an HMAC under the local key — not a plain hash
		// of the value (which would be offline-checkable against guesses)
		expect(a).not.toBe(createHash("sha256").update("Bearer x").digest("hex"));
	});

	it("deleting a role makes runs that reference it fail unknown-role", () => {
		const db = openDb(":memory:");
		cleanups.push(async () => {
			db.close();
		});
		setRole(db, "temp-role", { Authorization: "Bearer t" });
		expect(deleteRole(db, "temp-role")).toBe(true);
		expect(deleteRole(db, "temp-role")).toBe(false);
		expect(() => resolveRoleHeaders(db, "temp-role")).toThrow(/unknown-role/);
	});

	it("a rotated local key leaves roles unconfigured (never silently wrong)", () => {
		const db = openDb(":memory:");
		cleanups.push(async () => {
			db.close();
		});
		setRole(db, "admin", { Authorization: "Bearer admin-token" });
		// a NEW key location = key rotation: the old cipher cannot be read
		const rotated = mkdtempSync(join(tmpdir(), "bc-roles-rot-"));
		dirs.push(rotated);
		process.env.BC_ROLE_KEY_PATH = join(rotated, "role-key");
		expect(() => resolveRoleHeaders(db, "admin")).toThrow(
			/role-not-configured/,
		);
	});
});

describe("the authorization matrix with named roles", () => {
	/** @param {import("better-sqlite3").Database} db */
	function seedScope(db) {
		db.prepare(
			`INSERT INTO scope_rule (kind, host_regex, path_regex, enabled, note)
			 VALUES ('include', '127\\.0\\.0\\.1', NULL, 1, 'test lab')`,
		).run();
	}

	it("resolves the role inside the engine and keeps values out of everything", async () => {
		const db = openDb(":memory:");
		seedScope(db);
		cleanups.push(async () => {
			db.close();
		});
		const lab = await credentialOrigin();
		setRole(db, "admin", { Authorization: "Bearer admin-token" });
		const baseline = await sendRaw({
			db,
			blobStore: null,
			raw: Buffer.from(
				`GET / HTTP/1.1\r\nHost: 127.0.0.1:${lab.port}\r\nConnection: close\r\n\r\n`,
				"latin1",
			),
			source: "agent",
			scheme: "http",
			port: lab.port,
		});
		const result = await runAuthzMatrix(db, null, {
			baselineFlowId: baseline.flowId,
			roles: [{ name: "admin" }],
			actor: "user",
		});
		// anonymous + admin, and the admin replay carried the configured header
		expect(result.runs.map((run) => run.role)).toEqual(["anonymous", "admin"]);
		expect(lab.seen).toContain("Bearer admin-token");
		const adminRun = result.runs[1];
		expect(adminRun.role_fingerprint).toBe(
			roleFingerprint({ Authorization: "Bearer admin-token" }),
		);
		expect(adminRun.divergent).toBe(true);
		// the value appears nowhere in the result, the audit or the flows
		const entries = listAuditEntries(db);
		expect(JSON.stringify(result)).not.toContain("admin-token");
		expect(JSON.stringify(entries)).not.toContain("admin-token");
		const matrixAudit = entries.find(
			(entry) => entry.action === "authz-matrix",
		);
		expect(matrixAudit).toBeDefined();
		expect(
			/** @type {{ roles?: string[] }} */ (
				JSON.parse(matrixAudit?.params ?? "{}")
			).roles,
		).toEqual(["admin"]);
		// the replays are recorded like any other traffic
		const authzFlows = listFlows(db).filter((flow) => flow.source === "authz");
		expect(authzFlows).toHaveLength(2);
	});

	it("refuses an unknown role before anything is sent", async () => {
		const db = openDb(":memory:");
		seedScope(db);
		cleanups.push(async () => {
			db.close();
		});
		const lab = await credentialOrigin();
		const baseline = await sendRaw({
			db,
			blobStore: null,
			raw: Buffer.from(
				`GET / HTTP/1.1\r\nHost: 127.0.0.1:${lab.port}\r\nConnection: close\r\n\r\n`,
				"latin1",
			),
			source: "agent",
			scheme: "http",
			port: lab.port,
		});
		const before = listFlows(db).length;
		// the baseline above legitimately hit the origin once; the refused run
		// must add nothing — not even the anonymous hop
		const seenBefore = lab.seen.length;
		await expect(
			runAuthzMatrix(db, null, {
				baselineFlowId: baseline.flowId,
				roles: [{ name: "ghost" }],
			}),
		).rejects.toThrow(/unknown-role/);
		expect(listFlows(db)).toHaveLength(before);
		expect(lab.seen).toHaveLength(seenBefore);
	});

	it("accepts inline headers only as a deprecated, warned one-shot", async () => {
		const db = openDb(":memory:");
		seedScope(db);
		cleanups.push(async () => {
			db.close();
		});
		const lab = await credentialOrigin();
		const baseline = await sendRaw({
			db,
			blobStore: null,
			raw: Buffer.from(
				`GET / HTTP/1.1\r\nHost: 127.0.0.1:${lab.port}\r\nConnection: close\r\n\r\n`,
				"latin1",
			),
			source: "agent",
			scheme: "http",
			port: lab.port,
		});
		const result = await runAuthzMatrix(db, null, {
			baselineFlowId: baseline.flowId,
			roles: [
				{ name: "inline", headers: { Authorization: "Bearer admin-token" } },
			],
		});
		expect(result.warnings?.join(" ")).toContain("deprecated");
		expect(lab.seen).toContain("Bearer admin-token");
		// the value transited the caller (documented) but lands nowhere local
		expect(JSON.stringify(result)).not.toContain("admin-token");
		const audit = listAuditEntries(db)
			.map((entry) => entry.params)
			.join("\n");
		expect(audit).not.toContain("admin-token");
		expect(audit).toContain("inline_headers");
	});
});

describe("MCP and snapshots", () => {
	it("list_role_profiles exposes names and fingerprints, never values", async () => {
		const db = openDb(":memory:");
		setRole(db, "admin", { Authorization: "Bearer admin-token" });
		const server = createMcpServer({ db, blobStore: null });
		const client = new Client({ name: "roles-test", version: "0.0.0" });
		const [clientT, serverT] = InMemoryTransport.createLinkedPair();
		await server.connect(serverT);
		await client.connect(clientT);
		cleanups.push(async () => {
			await client.close();
			db.close();
		});
		const res = await client.callTool({
			name: "list_role_profiles",
			arguments: {},
		});
		const text =
			/** @type {{ content: Array<{ text?: string }> }} */ (res).content[0]
				.text ?? "";
		expect(text).toContain("admin");
		expect(text).not.toContain("admin-token");
	});

	it("snapshot merge carries the name with the values reset", () => {
		const dir = mkdtempSync(join(tmpdir(), "bc-roles-snap-"));
		dirs.push(dir);
		const source = openDb(":memory:");
		setRole(source, "admin", { Authorization: "Bearer admin-token" });
		setRole(source, "viewer", { Authorization: "Bearer viewer-token" });
		const snapshotPath = join(dir, "project.sqlite");
		exportProjectSnapshot(source, join(dir, "blobs"), snapshotPath);
		const target = openDb(":memory:");
		mergeProjectSnapshot(target, join(dir, "blobs"), snapshotPath);
		cleanups.push(async () => {
			source.close();
			target.close();
			rmSync(dir, { recursive: true, force: true });
		});
		// names survive…
		const roles = listRoles(target);
		expect(roles.map((role) => role.name).sort()).toEqual(["admin", "viewer"]);
		// …values are reset: the roles are inert until re-configured
		expect(() => resolveRoleHeaders(target, "admin")).toThrow(
			/role-not-configured/,
		);
		// and the source project keeps working
		expect(resolveRoleHeaders(source, "admin")).toEqual({
			Authorization: "Bearer admin-token",
		});
	});
});

describe("the bc roles CLI", () => {
	// the CLI spawns real `bc roles` child processes (openDb + 27 migrations
	// each) — under a loaded parallel suite that needs headroom
	it("sets, lists and deletes through stdin and metadata-only reads", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bc-roles-cli-"));
		dirs.push(dir);
		const dbPath = join(dir, "project.sqlite");
		const env = { ...process.env, BC_ROLE_KEY_PATH: join(dir, "role-key") };
		// the child must see the isolated key + the temp db
		const set = await spawnCli(
			["set", "admin", "--db", dbPath],
			JSON.stringify({ Authorization: "Bearer cli-secret" }),
			env,
		);
		expect(set.code).toBe(0);
		expect(set.text).toContain("configured");
		// the secret never comes back out
		expect(set.text).not.toContain("cli-secret");
		const list = await spawnCli(["list", "--db", dbPath], undefined, env);
		expect(list.text).toContain("admin");
		expect(list.text).not.toContain("cli-secret");
		const del = await spawnCli(
			["delete", "admin", "--db", dbPath],
			undefined,
			env,
		);
		expect(del.text).toContain("deleted");
		const missing = await spawnCli(
			["delete", "admin", "--db", dbPath],
			undefined,
			env,
		);
		expect(missing.code).toBe(1);
		expect(missing.text).toContain("unknown-role");
	}, 30_000);
});

/**
 * @param {string[]} args
 * @param {string | undefined} stdin
 * @param {NodeJS.ProcessEnv} env
 */
function spawnCli(args, stdin, env) {
	return new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(
			process.execPath,
			[resolve("engine/bin/bc.js"), "roles", ...args],
			{
				cwd: resolve("."),
				env,
			},
		);
		/** @type {Buffer[]} */
		const out = [];
		child.stdout.on("data", (chunk) => out.push(chunk));
		child.stderr.on("data", (chunk) => out.push(chunk));
		child.on("error", rejectPromise);
		child.on("exit", (code) =>
			resolvePromise({ code, text: Buffer.concat(out).toString("utf8") }),
		);
		child.stdin.end(stdin ?? "");
	});
}
