// Stage 6 Gate 3G demo: the retest pack end to end against a local fixture.
//
// A confirmed case yields a replay recipe from its POC v1 template; every
// retest run — read-only included — executes under its OWN approved retest
// contract. Nothing sends before approval; the replay reproduces the
// confirmed verdict; a crash mid-retest halts in needs-resolution until the
// operator resolves and the resume never duplicates steps; a patched fixture
// flips to `fixed` only with a valid still-vulnerable positive control on the
// same environment; a broken positive control blocks fixed.

import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPocTemplate } from "../../engine/cases/poc_v1.js";
import { planRetest } from "../../engine/cases/retest_pack.js";
import { createCase } from "../../engine/cases/service.js";
import { getCaseVerdict } from "../../engine/cases/verdict.js";
import { runChain } from "../../engine/chain/execute.js";
import {
	approveChain,
	getChain,
	resolveStep,
} from "../../engine/chain/service.js";
import { reconcileCrashedSteps } from "../../engine/chain/store.js";
import { addScopeRule, openDb } from "../../engine/store/repo.js";
import { recordGet } from "../../tests/helpers/flow.js";

const MARKER = "STAGE6-XSS-MARKER";
/** @type {import("node:http").Server | undefined} */
let origin;

/** @param {{ vulnerable?: boolean }} [opts] */
async function startOrigin(opts = {}) {
	const vulnerable = opts.vulnerable ?? true;
	const server = http.createServer((req, res) => {
		const probe = req.url === "/api/download?avatar=1";
		const oldRoute = req.url?.startsWith("/old/vuln") === true;
		const body = probe
			? vulnerable
				? MARKER
				: "patched-safe-output"
			: oldRoute
				? MARKER
				: "benign-normal-content";
		res.writeHead(200, { "content-type": "text/plain" });
		res.end(body);
	});
	await new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve(undefined)),
	);
	origin = server;
	const port = /** @type {import("node:net").AddressInfo} */ (server.address())
		.port;
	return { port };
}

const root = mkdtempSync(join(tmpdir(), "bc-stage6-"));
const db = openDb(join(root, "stage6.sqlite"));
addScopeRule(db, {
	kind: "include",
	hostRegex: "127[.]0[.]0[.]1",
	note: "stage 6 demo",
});

// 1 — confirm the case the normal way: baseline evidence + POC v1 template.
// The baseline is recorded with the full Host (non-default port), the way
// the proxy records real traffic.
let { port } = await startOrigin();
const baseline = await recordGet(db, port, "/api/profile", {
	host: `127.0.0.1:${port}`,
});
const caseId = createCase(db, {
	title: "Stage 6 demo case — reflected XSS in avatar download",
	severity: "high",
	baselineFlowId: baseline.flowId,
}).investigation.id;
const poc = createPocTemplate(db, {
	investigationId: caseId,
	name: "avatar xss probe",
	template: {
		version: 1,
		request: {
			method: "GET",
			scheme: "http",
			host: "127.0.0.1",
			port,
			path: "/api/download?avatar=1",
		},
	},
	expectation: { probe_contains: MARKER },
});
const pocId = Number(poc.id);

/** @param {{ run_id: number, contract_hash: string, plan_hash: string }} planned */
const approve = (planned) =>
	approveChain(db, {
		runId: planned.run_id,
		channel: "cli",
		approverRef: "operator@cli",
		expectedContractHash: planned.contract_hash,
		expectedPlanHash: planned.plan_hash,
	});

// 2 — NO pre-contract send: running a pending retest is refused
const unapproved = planRetest(db, caseId, pocId, { repetitions: 2 });
let refusedBeforeSocket = false;
try {
	await runChain(db, null, { runId: unapproved.run_id });
} catch (error) {
	refusedBeforeSocket = /pending-approval/.test(
		error instanceof Error ? error.message : String(error),
	);
}
if (!refusedBeforeSocket)
	throw new Error("a pending retest was allowed to run");

// 3 — the approved replay reproduces the verdict: fresh benign control + 3
// identical probe exchanges with per-replay token materialization
const replay = planRetest(db, caseId, pocId, { repetitions: 3 });
if (replay.contract_target !== `http://127.0.0.1:${port}`)
	throw new Error("retest contract did not pin the POC origin");
const contract = getChain(db, replay.run_id)?.run.contract;
if (
	contract?.read_allowlist.length !== 2 ||
	contract?.probe_allowlist.length !== 1 ||
	contract?.probe_budget !== 3 ||
	contract?.write_budget !== 0
)
	throw new Error(
		`retest contract is not minimal: ${JSON.stringify(contract)}`,
	);
approve(replay);
const replayRan = await runChain(db, null, { runId: replay.run_id });
if (replayRan.status !== "completed")
	throw new Error(`replay ended ${replayRan.status}`);
const confirmed = getCaseVerdict(db, caseId);
if (confirmed?.verdict !== "confirmed" || confirmed?.verdict_source !== "rule")
	throw new Error(`replay did not confirm: ${JSON.stringify(confirmed)}`);

// 4 — a crash mid-retest halts in needs-resolution; the operator resolves
// with a mandatory reason and the resume never duplicates steps
const crashPlan = planRetest(db, caseId, pocId, { repetitions: 1 });
approve(crashPlan);
db.prepare(
	"UPDATE chain_step SET status = 'intent', intent_ms = ? WHERE run_id = ? AND step_id = 'control-send'",
).run(Date.now(), crashPlan.run_id);
if (reconcileCrashedSteps(db, crashPlan.run_id) !== 1)
	throw new Error("crash was not reconciled");
let haltedForOperator = false;
try {
	await runChain(db, null, { runId: crashPlan.run_id });
} catch (error) {
	haltedForOperator = /needs-resolution/.test(
		error instanceof Error ? error.message : String(error),
	);
}
if (!haltedForOperator) throw new Error("crash did not halt for the operator");
resolveStep(db, {
	runId: crashPlan.run_id,
	stepId: "control-send",
	resolution: "succeeded",
	reason: "demo: fixture log shows the control landed before the crash",
});
const resumed = await runChain(db, null, { runId: crashPlan.run_id });
if (resumed.status !== "completed") throw new Error("resume failed");
const probeSends = getChain(db, crashPlan.run_id)?.steps.filter((step) =>
	step.step_id.startsWith("probe-send-"),
);
if (probeSends?.length !== 1) throw new Error("resume duplicated a step");

// 5 — the target is patched (new fixture origin); a still-vulnerable
// positive control exists on the SAME origin (/old/vuln demonstrates the
// class is detectable there)
origin?.closeAllConnections?.();
await new Promise((resolve) => origin?.close(resolve));
({ port } = await startOrigin({ vulnerable: false }));
const poc2 = createPocTemplate(db, {
	investigationId: caseId,
	name: "patched target probe",
	template: {
		version: 1,
		request: {
			method: "GET",
			scheme: "http",
			host: "127.0.0.1",
			port,
			path: "/api/download?avatar=1",
		},
	},
	expectation: { probe_contains: MARKER },
});
// fixed without a positive control is refused at plan time
let refusedFixed = false;
try {
	planRetest(db, caseId, Number(poc2.id), { mode: "fixed" });
} catch {
	refusedFixed = true;
}
if (!refusedFixed) throw new Error("fixed was planned without a control");
// a broken positive control (the benign route, no marker) blocks fixed
const benign = await recordGet(db, port, "/api/profile", {
	host: `127.0.0.1:${port}`,
});
const broken = planRetest(db, caseId, Number(poc2.id), {
	mode: "fixed",
	positiveControlFlowId: benign.flowId,
});
approve(broken);
await runChain(db, null, { runId: broken.run_id });
const brokenStep = getChain(db, broken.run_id)?.steps.find(
	(step) => step.kind === "verdict",
);
if (brokenStep?.status !== "failed")
	throw new Error("a broken positive control did not block fixed");
if (getCaseVerdict(db, caseId)?.verdict === "fixed")
	throw new Error("fixed recorded from a broken control");
// the valid positive control: fixed lands
const stillVulnerable = await recordGet(db, port, "/old/vuln", {
	host: `127.0.0.1:${port}`,
});
const fixedPlan = planRetest(db, caseId, Number(poc2.id), {
	mode: "fixed",
	positiveControlFlowId: stillVulnerable.flowId,
	repetitions: 2,
});
approve(fixedPlan);
const fixedRan = await runChain(db, null, { runId: fixedPlan.run_id });
if (fixedRan.status !== "completed")
	throw new Error(`fixed run ended ${fixedRan.status}`);
const fixed = getCaseVerdict(db, caseId);
if (fixed?.verdict !== "fixed" || fixed?.verdict_source !== "rule")
	throw new Error(`fixed not recorded: ${JSON.stringify(fixed)}`);

db.close();
origin?.closeAllConnections?.();
await new Promise((resolve) => origin?.close(resolve));
rmSync(root, { recursive: true, force: true });

console.log("STAGE 6 RETEST VERIFY: PASS");
console.log(
	`verdicts: replay=confirmed, crash=resolved+resumed, broken-control=refused, valid-control=fixed`,
);
