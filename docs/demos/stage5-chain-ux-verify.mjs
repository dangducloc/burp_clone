// Stage 5 Gate 3F demo: the operator chain surface end to end.
//
// deny → approve (channel=cli) → run → verify → simulated crash into
// needs-resolution → operator resolution with a mandatory reason → resume
// without duplicate steps → a plan change lands as a NEW pending run (the
// old approval never carries) → every action is audited with provenance.
// The same approval/resolution service backs the UI and `bc chain`; this
// script drives it directly (no live engine needed), the REST/CLI surfaces
// sit in front of exactly these calls.

import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runChain } from "../../engine/chain/execute.js";
import {
	approveChain,
	cancelChain,
	denyChain,
	getChain,
	planChain,
	resolveStep,
	verifyChain,
} from "../../engine/chain/service.js";
import { listRuns, reconcileCrashedSteps } from "../../engine/chain/store.js";
import {
	addScopeRule,
	listAuditEntries,
	openDb,
} from "../../engine/store/repo.js";

const root = mkdtempSync(join(tmpdir(), "bc-stage5-"));
const origin = http.createServer((req, res) => {
	res.writeHead(200, { "content-type": "application/json" });
	res.end(JSON.stringify({ ok: true, path: req.url }));
});
await new Promise((resolve) => origin.listen(0, "127.0.0.1", resolve));
const port = /** @type {import("node:net").AddressInfo} */ (origin.address())
	.port;

const db = openDb(join(root, "stage5.sqlite"));
addScopeRule(db, {
	kind: "include",
	hostRegex: "127[.]0[.]0[.]1",
	note: "stage 5 demo",
});

const contract = {
	target: `http://127.0.0.1:${port}`,
	mode: "lab",
	read_allowlist: ["GET ^/api/accounts/\\d+$"],
};
const plan = [
	{
		id: "s1",
		kind: "send",
		params: {
			request_b64: Buffer.from(
				`GET /api/accounts/1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
				"latin1",
			).toString("base64"),
		},
	},
	{
		id: "s2",
		kind: "send",
		params: {
			request_b64: Buffer.from(
				`GET /api/accounts/2 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
				"latin1",
			).toString("base64"),
		},
	},
];
const audits = () => listAuditEntries(db).map((entry) => entry.action);

// 1 — the operator DENIES a pending run (queue shows it; nothing runs)
const deniedRun = planChain(db, { contract, plan, actor: "agent" });
denyChain(db, { runId: deniedRun.run_id, actor: "user" });
if (getChain(db, deniedRun.run_id)?.run.status !== "denied")
	throw new Error("deny did not land");
if (!audits().includes("chain-denied")) throw new Error("deny was not audited");

// 2 — the operator APPROVES the next run via the CLI channel; the approval
// binds BOTH hashes and records the provenance
const planned = planChain(db, { contract, plan, actor: "agent" });
const approved = approveChain(db, {
	runId: planned.run_id,
	channel: "cli",
	approverRef: "operator@cli",
	expectedContractHash: planned.contract_hash,
	expectedPlanHash: planned.plan_hash,
});
if (
	approved.approval_channel !== "cli" ||
	approved.approval_ref !== "operator@cli"
)
	throw new Error("approval provenance was not recorded");
const approvalAudits = listAuditEntries(db).filter(
	(entry) => entry.action === "chain-approved",
);
if (approvalAudits.length !== 1)
	throw new Error("approval was not audited exactly once");

// 3 — run to completion, then verify integrity
const ran = await runChain(db, null, { runId: planned.run_id });
if (ran.status !== "completed") throw new Error(`run ended ${ran.status}`);
const verified = verifyChain(db, planned.run_id);
if (!verified.valid) throw new Error(`verify failed: ${verified.problems}`);
const stepsAfterRun = getChain(db, planned.run_id)?.steps ?? [];
if (stepsAfterRun.filter((step) => step.status === "complete").length !== 2)
	throw new Error("expected both send steps complete");

// 4 — simulated crash between intent and terminal commit → the run lands in
// needs-resolution; the operator resolves the unknown step with a reason
const crashRun = planChain(db, { contract, plan, actor: "agent" });
approveChain(db, {
	runId: crashRun.run_id,
	channel: "ui",
	approverRef: "operator@ui",
	expectedContractHash: crashRun.contract_hash,
	expectedPlanHash: crashRun.plan_hash,
});
db.prepare(
	"UPDATE chain_step SET status = 'intent', intent_ms = ? WHERE run_id = ? AND step_id = 's1'",
).run(Date.now(), crashRun.run_id);
if (reconcileCrashedSteps(db, crashRun.run_id) !== 1)
	throw new Error("crash reconciliation did not find the orphaned step");
if (getChain(db, crashRun.run_id)?.run.status !== "needs-resolution")
	throw new Error("crash did not halt the run for the operator");
const resolved = resolveStep(db, {
	runId: crashRun.run_id,
	stepId: "s1",
	resolution: "succeeded",
	reason: "demo: fixture log shows the request landed before the crash",
});
if (resolved?.status !== "approved")
	throw new Error("resolution did not unblock the run");

// 5 — resume completes the remaining step WITHOUT duplicating s1
await runChain(db, null, { runId: crashRun.run_id });
const resumed = getChain(db, crashRun.run_id);
if (resumed?.run.status !== "completed")
	throw new Error("resume did not complete the run");
const s1Rows = resumed.steps.filter((step) => step.step_id === "s1");
if (s1Rows.length !== 1) throw new Error("resume duplicated a step");
const resolvedAudits = listAuditEntries(db).filter(
	(entry) => entry.action === "chain-step-resolved",
);
if (
	resolvedAudits.length !== 1 ||
	!String(resolvedAudits[0]?.params).includes("demo: fixture log")
)
	throw new Error("resolution reason was not audited");

// 6 — a stop between steps leaves nothing running (cancellation is terminal;
// resuming a cancelled run never executes more sends)
const stopRun = planChain(db, { contract, plan, actor: "agent" });
approveChain(db, {
	runId: stopRun.run_id,
	channel: "ui",
	approverRef: "operator@ui",
	expectedContractHash: stopRun.contract_hash,
	expectedPlanHash: stopRun.plan_hash,
});
db.prepare("UPDATE chain_run SET status = 'running' WHERE id = ?").run(
	stopRun.run_id,
);
cancelChain(db, { runId: stopRun.run_id, actor: "user" });
const stopped = await runChain(db, null, { runId: stopRun.run_id });
if (stopped.status !== "cancelled")
	throw new Error("stop did not leave the run cancelled");
if (stopped.steps.some((step) => step.status === "complete"))
	throw new Error("a cancelled run executed steps");

// 7 — a plan change is a NEW run: the old approval never carries over
const planV2 = [
	...plan,
	{
		id: "s3",
		kind: "send",
		params: {
			request_b64: Buffer.from(
				`GET /api/accounts/3 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
				"latin1",
			).toString("base64"),
		},
	},
];
const v2 = planChain(db, { contract, plan: planV2, actor: "agent" });
if (v2.run_id === planned.run_id) throw new Error("plan change reused the run");
if (v2.status !== "pending-approval")
	throw new Error("changed plan did not demand fresh approval");
if (v2.plan_hash === planned.plan_hash)
	throw new Error("plan change did not move the plan hash");
const queue = listRuns(db);
if (
	!queue.some(
		(run) => run.id === v2.run_id && run.status === "pending-approval",
	)
)
	throw new Error("the queue does not show the fresh pending run");

// 8 — the whole story is audited
const expected = [
	"chain-planned",
	"chain-denied",
	"chain-approved",
	"chain-send-intent",
	"chain-step-result",
	"chain-step-resolved",
	"chain-cancelled",
];
for (const action of expected) {
	if (!audits().includes(action)) throw new Error(`missing audit: ${action}`);
}

console.log("STAGE 5 CHAIN UX VERIFY: PASS");
console.log(
	`queue: ${queue.map((run) => `#${run.id} ${run.status}`).join(", ")}`,
);
db.close();
origin.closeAllConnections?.();
await new Promise((resolve) => origin.close(resolve));
rmSync(root, { recursive: true, force: true });
