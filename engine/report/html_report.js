// Stage 7 — the self-contained HTML deliverable. No scripts, strict CSP,
// print CSS, deterministic bytes (every timestamp comes from the recorded
// data; the only wall-clock value is the bundle manifest's documented
// `generated_at`). One shared redaction pipeline: every dynamic string is
// redacted (secret shapes) and HTML-escaped — the report is class-3
// redacted evidence, safe to hand to a client.
import { createHash } from "node:crypto";
import { flowMessage } from "../api/rest_serialize.js";
import { getCaseVerdict } from "../cases/verdict.js";
import { redactText } from "../tools/redact.js";

/**
 * redact + escape a dynamic string for HTML.
 * @param {unknown} value
 */
function rd(value) {
	return esc(redactText(String(value ?? "")).text);
}

/** @param {unknown} value */
function esc(value) {
	return String(value ?? "")
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

/** @param {number | string} value */
function iso(value) {
	return new Date(Number(value)).toISOString();
}

/** @param {string} severity */
function sevClass(severity) {
	return ["critical", "high", "medium", "low", "info"].includes(severity)
		? `sev-${severity}`
		: "sev-info";
}

/**
 * The verdict provenance line (Stage 2.5 semantics): rule-derived vs
 * operator override vs legacy, with staleness.
 * @param {import("better-sqlite3").Database} db
 * @param {Record<string, any>} investigation
 */
function verdictBlock(db, investigation) {
	const verdict = getCaseVerdict(db, Number(investigation.id));
	if (verdict === null || verdict === undefined)
		return `<p class="verdict">Verdict: <strong>unrecorded</strong></p>`;
	const stale =
		verdict.stale === true
			? ` <span class="stale">INVALIDATED (${esc(verdict.stale_reason ?? "evidence deleted")})</span>`
			: "";
	if (verdict.legacy === true)
		return `<p class="verdict">Verdict: <strong>${rd(verdict.verdict)}</strong> — legacy free-text, unverified, never rule-derived${stale}</p>`;
	const provenance =
		verdict.verdict_source === "rule"
			? `rule-derived: ${rd(verdict.rule_id)}@${rd(verdict.rule_version)}; verified_by=${rd(verdict.verified_by)}`
			: `operator override by ${rd(verdict.verified_by || "operator")}`;
	return `<p class="verdict">Verdict: <strong>${rd(verdict.verdict)}</strong> (${provenance})${stale}</p><p class="reason">Reason: ${rd(verdict.verdict_reason)}</p>`;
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
 * One case's findings section: metadata, verdict provenance, the evidence
 * timeline (metadata + hashes only — no raw bodies, no credential headers).
 * @param {import("better-sqlite3").Database} db
 * @param {import("../store/blobs.js").BlobStore | null} blobStore
 * @param {Record<string, any>} bundle
 */
function caseSection(db, blobStore, bundle) {
	const investigation = bundle.investigation;
	/** @type {string[]} */
	const parts = [
		`<section class="case" id="case-${investigation.id}">`,
		`<h2>#${investigation.id} — ${rd(investigation.title)}</h2>`,
		`<p class="meta">Severity: <strong class="${sevClass(String(investigation.severity))}">${rd(investigation.severity)}</strong> · Status: <strong>${rd(investigation.status)}</strong> · Created: ${iso(investigation.created_ms)} · Updated: ${iso(investigation.updated_ms)}</p>`,
		verdictBlock(db, investigation),
		`<h3>Summary</h3><p>${rd(investigation.summary || "(none)")}</p>`,
		`<h3>Remediation</h3><p>${rd(investigation.remediation || "(none)")}</p>`,
		`<h3>Evidence timeline</h3><ul class="timeline">`,
	];
	for (const link of bundle.evidence) {
		const evidence = link.evidence ?? {};
		parts.push(
			`<li><span class="role">${esc(link.role)}</span> ${esc(link.kind)} #${link.evidence_id}`,
		);
		if (link.kind === "flow" && evidence.id !== undefined) {
			parts.push(
				` — <span class="mono">${rd(evidence.method)} ${rd(evidence.scheme)}://${rd(evidence.host)}${rd(evidence.target)}</span> (status ${rd(evidence.status ?? evidence.state)})`,
			);
			for (const side of /** @type {const} */ (["req", "res"])) {
				parts.push(
					`<br><span class="hash">${side} sha256: <code>${messageHash(db, blobStore, Number(evidence.id), side)}</code></span>`,
				);
			}
		} else if (link.kind === "oast_interaction") {
			parts.push(
				` — <span class="mono">${rd(evidence.method)} ${rd(evidence.path)}</span> received ${iso(evidence.ts_ms)}`,
			);
		} else if (link.kind === "dom_sink_event") {
			parts.push(
				` — <span class="mono">${rd(evidence.sink)}</span> on ${rd(evidence.target)}`,
			);
		} else if (link.kind === "passive_finding") {
			parts.push(
				` — ${rd(evidence.severity)} ${rd(evidence.title)} (${rd(evidence.check_id)})`,
			);
		} else if (link.kind === "repeater_poc") {
			parts.push(
				` — <span class="mono">${rd(evidence.method)} ${rd(evidence.target)}</span>`,
			);
		}
		if (link.note) parts.push(` — note: ${rd(link.note)}`);
		parts.push(`</li>`);
	}
	parts.push(`</ul>`);
	const retests = /** @type {Array<Record<string, any>>} */ (
		bundle.relations
	).filter((relation) => relation.kind === "retest_of");
	parts.push(`<h3>Retests</h3>`);
	if (retests.length === 0) {
		parts.push(`<p>No retests recorded.</p>`);
	} else {
		parts.push(`<ul class="retests">`);
		for (const relation of retests) {
			const link = /** @type {Array<Record<string, any>>} */ (
				bundle.evidence
			).find(
				(entry) =>
					entry.kind === "flow" &&
					entry.evidence_id === relation.from_flow_id &&
					entry.role === "retest",
			);
			parts.push(
				`<li>Baseline #${relation.to_flow_id} → retest #${relation.from_flow_id}${link?.note ? ` — ${rd(link.note)}` : " — verdict unrecorded"}</li>`,
			);
		}
		parts.push(`</ul>`);
	}
	parts.push(`</section>`);
	return parts.join("\n");
}

const REPORT_CSS = `:root { color-scheme: light; --ink: #1c2321; --dim: #5c6663; --line: #d8ddd8; --accent: #0c6e5a; }
* { box-sizing: border-box; }
body { font: 13px/1.5 Georgia, "Times New Roman", serif; color: var(--ink); margin: 0 auto; max-width: 860px; padding: 32px 24px; }
h1, h2, h3 { font-family: "Segoe UI", system-ui, sans-serif; line-height: 1.25; }
h1 { font-size: 22px; border-bottom: 2px solid var(--ink); padding-bottom: 8px; }
h2 { font-size: 17px; margin-top: 28px; }
h3 { font-size: 13.5px; color: var(--dim); text-transform: uppercase; letter-spacing: 0.04em; margin-top: 18px; }
code, .mono, .hash { font-family: Consolas, monospace; font-size: 11px; }
.meta { color: var(--dim); }
.verdict { background: #f2f5f2; border-left: 3px solid var(--accent); padding: 8px 12px; }
.reason { color: var(--dim); margin-top: 4px; }
.stale { color: #b3261e; font-weight: bold; }
.timeline { list-style: none; padding-left: 0; }
.timeline li { border-bottom: 1px solid var(--line); padding: 6px 0; }
.role { display: inline-block; min-width: 58px; text-align: center; font-family: Consolas, monospace; font-size: 10px; text-transform: uppercase; background: #eef2ee; border-radius: 3px; padding: 1px 4px; }
.sev-critical, .sev-high { color: #b3261e; }
.sev-medium { color: #9a5a08; }
.sev-low, .sev-info { color: var(--dim); }
table.summary { border-collapse: collapse; width: 100%; margin: 12px 0; }
table.summary th, table.summary td { border: 1px solid var(--line); padding: 5px 8px; text-align: left; font-size: 12px; }
.toc a { color: var(--ink); text-decoration: none; }
.appendix { margin-top: 40px; border-top: 2px solid var(--ink); padding-top: 12px; color: var(--dim); font-size: 12px; }
@media print {
	body { max-width: none; padding: 0; font-size: 11px; }
	h2 { page-break-after: avoid; }
	.case { page-break-inside: avoid; }
}`;

/**
 * The full report document — deterministic bytes for identical data.
 * @param {import("better-sqlite3").Database} db
 * @param {import("../store/blobs.js").BlobStore | null} blobStore
 * @param {Array<Record<string, any>>} bundles case bundles (getCase output)
 * @returns {string}
 */
export function renderHtmlReport(db, blobStore, bundles) {
	/** @type {string[]} */
	const parts = [];
	parts.push(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Penetration test report</title>
<style>
${REPORT_CSS}
</style>
</head>
<body>`);
	parts.push(
		`<h1>Penetration test report</h1>`,
		`<p class="meta">Generated by burpclone — metadata and hashes only; raw request/response bodies, credential headers, cookies and DOM values are excluded by construction. Deterministic bytes; the bundle manifest carries the only generation timestamp, documented as such.</p>`,
	);
	// --- executive summary ---
	const counts = new Map();
	for (const bundle of bundles) {
		const verdict = getCaseVerdict(db, Number(bundle.investigation.id));
		const key = String(verdict?.verdict ?? "unrecorded");
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	parts.push(
		`<h2>Executive summary</h2>`,
		`<p>${bundles.length} finding case(s) reported. Conclusions: ${[...counts.entries()].map(([verdict, count]) => `${count} ${esc(verdict)}`).join(", ")}.</p>`,
		`<table class="summary"><tr><th>Case</th><th>Severity</th><th>Status</th><th>Verdict</th></tr>`,
	);
	for (const bundle of bundles) {
		const verdict = getCaseVerdict(db, Number(bundle.investigation.id));
		const source =
			verdict?.verdict_source === "rule"
				? " (rule)"
				: verdict?.verdict_source === "operator"
					? " (operator override)"
					: "";
		parts.push(
			`<tr><td><a href="#case-${bundle.investigation.id}">#${bundle.investigation.id} ${rd(bundle.investigation.title)}</a></td><td class="${sevClass(String(bundle.investigation.severity))}">${rd(bundle.investigation.severity)}</td><td>${rd(bundle.investigation.status)}</td><td>${rd(verdict?.verdict ?? "unrecorded")}${source}</td></tr>`,
		);
	}
	parts.push(`</table>`);
	// --- table of contents ---
	parts.push(
		`<h2>Findings</h2><div class="toc"><ul>`,
		...bundles.map(
			(bundle) =>
				`<li><a href="#case-${bundle.investigation.id}">#${bundle.investigation.id} ${rd(bundle.investigation.title)}</a></li>`,
		),
		`</ul></div>`,
	);
	// --- findings ---
	for (const bundle of bundles) {
		parts.push(caseSection(db, blobStore, bundle));
	}
	// --- appendix ---
	parts.push(`<div class="appendix"><h2>Appendix — reading this report</h2>
<p><strong>Conclusions</strong>: a verdict labelled <em>(rule)</em> was produced by a versioned deterministic rule (id@version shown on the finding) over a benign control exchange, an observed marker differential and repeated identical probes. A verdict labelled <em>(operator override)</em> is a recorded human decision with its reason — it is never rule-derived. <em>Inconclusive</em> is a first-class outcome, never promoted.</p>
<p><strong>Evidence</strong>: every flow entry carries the SHA-256 of the stored request and response bytes; the raw bytes stay in the operator's project (trusted-local) and are not part of this report.</p>
<p><strong>Reproduction</strong>: live replay requires the burpclone engine, the operator's role profiles and an approved retest contract; the accompanying bundle carries the POC templates (placeholders only — no credentials) and a manifest whose hashes and signature <code>bc bundle verify</code> checks offline.</p>
</div>
</body>
</html>`);
	return parts.join("\n");
}
