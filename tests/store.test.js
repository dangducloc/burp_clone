import { describe, expect, it } from "vitest";
import { BatchWriter } from "../engine/store/batch_writer.js";
import {
	addAuditEntry,
	addConnEvent,
	addScopeRule,
	createFlow,
	finishFlow,
	getFlow,
	listAuditEntries,
	listFlows,
	listScopeRules,
	openDb,
} from "../engine/store/repo.js";

/** @returns {import("better-sqlite3").Database} */
function memoryDb() {
	return openDb(":memory:");
}

/** @returns {import("../engine/store/repo.js").FlowInput} */
function flowInput() {
	return {
		source: "proxy",
		scheme: "http",
		host: "localhost",
		port: 3000,
		method: "GET",
		path: "/",
	};
}

describe("schema", () => {
	it("creates all v1 tables", () => {
		const db = memoryDb();
		const tables = /** @type {{ name: string }[]} */ (
			db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
		).map((r) => r.name);
		for (const t of [
			"project",
			"scope_rule",
			"flow",
			"conn_event",
			"browser_event",
			"ws_message",
			"rule",
			"audit_log",
		]) {
			expect(tables).toContain(t);
		}
	});
});

describe("flow lifecycle", () => {
	it("creates a pending flow and finishes it once", () => {
		const db = memoryDb();
		const id = createFlow(db, flowInput());
		const pending = getFlow(db, id);
		expect(pending?.state).toBe("pending");
		expect(pending?.in_scope).toBe(0);
		expect(pending?.fidelity).toBe("raw");

		const ok = finishFlow(db, id, {
			status: 200,
			length: 123,
			durationMs: 5,
			resRaw: Buffer.from("hi"),
		});
		expect(ok).toBe(true);
		const done = getFlow(db, id);
		expect(done?.state).toBe("complete");
		expect(done?.status).toBe(200);
		expect(done?.res_raw?.toString()).toBe("hi");

		const second = finishFlow(db, id, { status: 500 });
		expect(second).toBe(false);
		expect(getFlow(db, id)?.status).toBe(200);
	});

	it("supports aborted and error terminal states", () => {
		const db = memoryDb();
		const a = createFlow(db, flowInput());
		expect(finishFlow(db, a, { state: "aborted" })).toBe(true);
		const e = createFlow(db, flowInput());
		expect(finishFlow(db, e, { state: "error", error: "boom" })).toBe(true);
		expect(getFlow(db, e)?.error).toBe("boom");
	});

	it("links edited requests to parents and lists with filters", () => {
		const db = memoryDb();
		const original = createFlow(db, flowInput());
		const edited = createFlow(db, {
			...flowInput(),
			method: "POST",
			path: "/edit",
			parentFlowId: original,
		});
		expect(getFlow(db, edited)?.parent_flow_id).toBe(original);

		createFlow(db, { ...flowInput(), host: "other.local" });
		const all = listFlows(db, { limit: 10 });
		expect(all).toHaveLength(3);
		const onlyOther = listFlows(db, { host: "other.local" });
		expect(onlyOther).toHaveLength(1);
		const onlyProxy = listFlows(db, { source: "proxy" });
		expect(onlyProxy).toHaveLength(3);
		const newestFirst = listFlows(db, { limit: 2 });
		expect(newestFirst[0]?.id).toBeGreaterThanOrEqual(newestFirst[1]?.id ?? 0);
	});
});

describe("audit log and conn events", () => {
	it("records audit entries with confirmed hash", () => {
		const db = memoryDb();
		const id = createFlow(db, flowInput());
		addAuditEntry(db, {
			actor: "agent",
			action: "send_request",
			params: '{"method":"POST"}',
			approvedBy: "user",
			confirmedHash: "abc123",
			flowId: id,
		});
		const entries = listAuditEntries(db);
		expect(entries).toHaveLength(1);
		expect(entries[0]?.actor).toBe("agent");
		expect(entries[0]?.confirmed_hash).toBe("abc123");
		expect(entries[0]?.flow_id).toBe(id);
	});

	it("records connection events incl. tls failures", () => {
		const db = memoryDb();
		addConnEvent(db, {
			host: "pin.local",
			port: 443,
			kind: "tls_handshake_fail",
			detail: "alert bad certificate",
		});
		const row = /** @type {import("../engine/store/repo.js").ConnEventRow} */ (
			db.prepare("SELECT * FROM conn_event").get()
		);
		expect(row.kind).toBe("tls_handshake_fail");
		expect(row.flow_id).toBeNull();
	});
});

describe("scope rules", () => {
	it("inserts and lists rules, rejects invalid kind", () => {
		const db = memoryDb();
		addScopeRule(db, { kind: "include", hostRegex: ".*\\.lab\\.local" });
		addScopeRule(db, {
			kind: "exclude",
			hostRegex: "ads\\..*",
			enabled: false,
		});
		const rules = listScopeRules(db);
		expect(rules).toHaveLength(2);
		expect(rules[1]?.enabled).toBe(0);
		const badKind = /** @type {"include" | "exclude"} */ ("bogus");
		expect(() => addScopeRule(db, { kind: badKind, hostRegex: "x" })).toThrow();
	});
});

describe("BatchWriter", () => {
	it("flushes immediately when the batch is full, and stop() drains the rest", () => {
		const db = memoryDb();
		const writer = new BatchWriter(db, { maxBatch: 100, flushMs: 10_000 });
		for (let i = 0; i < 150; i++) {
			writer.enqueue(() => createFlow(db, flowInput()));
		}
		expect(listFlows(db, { limit: 1000 })).toHaveLength(100);
		writer.stop();
		expect(listFlows(db, { limit: 1000 })).toHaveLength(150);
	});

	it("flushes on the timer", async () => {
		const db = memoryDb();
		const writer = new BatchWriter(db, { maxBatch: 1000, flushMs: 10 });
		writer.enqueue(() => createFlow(db, flowInput()));
		expect(listFlows(db, { limit: 10 })).toHaveLength(0);
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(listFlows(db, { limit: 10 })).toHaveLength(1);
		writer.stop();
	});

	it("stop() flushes pending operations", () => {
		const db = memoryDb();
		const writer = new BatchWriter(db, { maxBatch: 1000, flushMs: 60_000 });
		writer.enqueue(() => createFlow(db, flowInput()));
		writer.stop();
		expect(listFlows(db, { limit: 10 })).toHaveLength(1);
	});
});
