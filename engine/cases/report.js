// Deterministic, metadata-only Case Files Markdown. Raw bodies, headers,
// cookies and DOM values never enter the report; hashes prove byte identity.
// Stage 1.2: the metadata that DOES enter (targets, paths, page URLs) is
// redacted before escaping — query tokens and secret shapes stay out.
import { createHash } from "node:crypto";
import { flowMessage } from "../api/rest_serialize.js";
import { getFlow } from "../store/repo.js";
import { compareMessages } from "../tools/comparer.js";
import { redactText } from "../tools/redact.js";
import { getCaseVerdict } from "./verdict.js";

/**
 * redact + escape a dynamic string for the report.
 * @param {unknown} value
 */
function rd(value) {
	return md(redactText(String(value ?? "")).text);
}

/** @param {unknown} value */
function md(value) {
	return String(value ?? "")
		.replaceAll("\\", "\\\\")
		.replaceAll("`", "\\`")
		.replaceAll("*", "\\*")
		.replaceAll("_", "\\_")
		.replaceAll("[", "\\[")
		.replaceAll("]", "\\]")
		.replaceAll("<", "\\<")
		.replaceAll(">", "\\>")
		.replaceAll("#", "\\#")
		.replaceAll("|", "\\|")
		.replaceAll("\r", " ")
		.replaceAll("\n", " ");
}

/** @param {number | string} value */
function iso(value) {
	return new Date(Number(value)).toISOString();
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {import("../store/blobs.js").BlobStore | null} blobStore
 * @param {number} flowId
 * @param {"req" | "res"} side
 */
function messageHash(db, blobStore, flowId, side) {
	const bytes = flowMessage(db, blobStore, flowId, side) ?? Buffer.alloc(0);
	return createHash("sha256").update(bytes).digest("hex");
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {import("../store/blobs.js").BlobStore | null} blobStore
 * @param {Record<string, any>} flow
 * @param {"req" | "res"} side
 */
function hashLine(db, blobStore, flow, side) {
	return `- ${side} sha256: \`${messageHash(db, blobStore, flow.id, side)}\`; stored=${flow[`${side}_body_len`]} B; truncated=${flow[`${side}_body_truncated`] === 1 ? "yes" : "no"}; fidelity=${md(flow.fidelity)}`;
}

/**
 * Verdict provenance line (Stage 2.5): the export states the verdict, its
 * source, the rule id/version or the operator reason, and staleness — a
 * reader can tell a rule-derived conclusion from an override or a legacy
 * free-text value.
 * @param {import("better-sqlite3").Database} db
 * @param {Record<string, any>} investigation
 */
function verdictLine(db, investigation) {
	const verdict = getCaseVerdict(db, Number(investigation.id));
	if (verdict === null || verdict === undefined) return "- Verdict: unrecorded";
	const staleSuffix =
		verdict.stale === true ? "; **INVALIDATED** (evidence deleted)" : "";
	if (verdict.legacy === true)
		return `- Verdict: ${md(String(verdict.verdict))} (legacy free-text — unverified, never rule-derived)`;
	if (verdict.verdict_source === "rule") {
		return `- Verdict: **${md(String(verdict.verdict))}** (rule-derived: ${md(String(verdict.rule_id))}@${md(String(verdict.rule_version))}; verified_by=${md(String(verdict.verified_by))})${staleSuffix}\n- Verdict reason: ${rd(verdict.verdict_reason)}`;
	}
	return `- Verdict: **${md(String(verdict.verdict))}** (operator override by ${md(String(verdict.verified_by || "operator"))})${staleSuffix}\n- Verdict reason: ${rd(verdict.verdict_reason)}`;
}

/**
 * @param {import("better-sqlite3").Database} db
 * @param {import("../store/blobs.js").BlobStore | null} blobStore
 * @param {Record<string, any>} bundle
 */
export function exportCaseMarkdown(db, blobStore, bundle) {
	const investigation = bundle.investigation;
	const lines = [
		`# ${rd(investigation.title)}`,
		"",
		`- Severity: **${md(investigation.severity)}**`,
		`- Status: **${md(investigation.status)}**`,
		verdictLine(db, investigation),
		`- Created: ${iso(investigation.created_ms)}`,
		`- Updated: ${iso(investigation.updated_ms)}`,
		"",
		"## Summary",
		"",
		rd(investigation.summary || "(none)"),
		"",
		"## Remediation",
		"",
		rd(investigation.remediation || "(none)"),
		"",
		"## Notes",
		"",
		rd(investigation.notes || "(none)"),
		"",
		"## Evidence timeline",
		"",
	];
	for (const link of bundle.evidence) {
		lines.push(`### ${md(link.role)} — ${md(link.kind)} #${link.evidence_id}`);
		lines.push("");
		lines.push(`- Linked: ${iso(link.created_ms)}`);
		if (link.note) lines.push(`- Operator note: ${md(link.note)}`);
		const evidence = link.evidence;
		if (evidence === null) {
			lines.push("- Evidence row is missing.");
		} else if (link.kind === "flow") {
			lines.push(
				`- Flow #${evidence.id}: ${md(evidence.method)} ${md(evidence.scheme)}://${md(evidence.host)}:${evidence.port}${rd(evidence.target)}`,
				`- Recorded: ${iso(evidence.ts_ms)}; status=${md(evidence.status ?? evidence.state)}; parent=${md(evidence.parent_flow_id ?? "none")}`,
				hashLine(db, blobStore, evidence, "req"),
				hashLine(db, blobStore, evidence, "res"),
			);
		} else if (link.kind === "oast_interaction") {
			lines.push(
				`- Callback #${evidence.id}: ${md(evidence.method)} ${rd(evidence.path)}`,
				`- Received: ${iso(evidence.ts_ms)}; remote=${md(evidence.remote_addr)}; stored=${evidence.body_len} B; truncated=${evidence.truncated === 1 ? "yes" : "no"}`,
			);
		} else if (link.kind === "dom_sink_event") {
			lines.push(
				`- DOM sink #${evidence.id}: ${md(evidence.sink)} on ${rd(evidence.target)}`,
				`- Page: ${rd(evidence.page_url)}; flow=${md(evidence.flow_id ?? "unlinked")}`,
			);
		} else if (link.kind === "passive_finding") {
			lines.push(
				`- Finding #${evidence.id}: ${md(evidence.severity)} ${md(evidence.title)}`,
				`- Check: ${md(evidence.check_id)}; flow #${evidence.flow_id}`,
			);
		} else if (link.kind === "repeater_poc") {
			lines.push(
				`- POC #${evidence.id}: ${md(evidence.name)} ${md(evidence.method)} ${rd(evidence.target)}`,
				`- Claimed: ${evidence.claimed_at === null ? "pending" : iso(evidence.claimed_at)}`,
			);
		}
		lines.push("");
	}
	lines.push("## Retest comparisons", "");
	const retests = /** @type {Array<Record<string, any>>} */ (
		bundle.relations
	).filter((relation) => relation.kind === "retest_of");
	if (retests.length === 0) lines.push("No retests recorded.");
	for (const relation of /** @type {Array<Record<string, any>>} */ (retests)) {
		const before =
			flowMessage(db, blobStore, relation.to_flow_id, "res") ?? Buffer.alloc(0);
		const after =
			flowMessage(db, blobStore, relation.from_flow_id, "res") ??
			Buffer.alloc(0);
		const summary = compareMessages(before, after).summary;
		const retestLink = /** @type {Array<Record<string, any>>} */ (
			bundle.evidence
		).find(
			(link) =>
				link.kind === "flow" &&
				link.evidence_id === relation.from_flow_id &&
				link.role === "retest",
		);
		lines.push(
			`- Baseline #${relation.to_flow_id} → retest #${relation.from_flow_id}: equal=${summary.equal}; changed=${summary.changed}; only-baseline=${summary.only_a}; only-retest=${summary.only_b}; truncated=${summary.truncated}; verdict=${md(retestLink?.note ?? "unrecorded")}`,
		);
	}
	lines.push(
		"",
		"---",
		"Metadata and hashes only. No raw headers, cookies, request/response bodies, or DOM values are exported.",
		"",
	);
	return lines.join("\n");
}

/**
 * Returns the baseline flow of a case, if one was linked.
 * @param {Record<string, any>} bundle
 */
export function caseBaselineFlowId(bundle) {
	const baseline = /** @type {Array<Record<string, any>>} */ (
		bundle.evidence
	).find((link) => link.role === "baseline" && link.kind === "flow");
	return baseline?.evidence_id ?? null;
}

/**
 * Loads a flow used by a caller constructing an explicit retest.
 * @param {import("better-sqlite3").Database} db
 * @param {number} id
 */
export function caseFlow(db, id) {
	return getFlow(db, id);
}
