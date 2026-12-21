// Stage 2 (format v4) conclusion tables copied during live snapshot merge:
// verdict history (case_verdict) and POC v1 replay templates (poc_template).
// Both hang off an investigation, so the caller passes the merged case-id map.
import { requiredValue } from "./snapshot_merge_flows.js";
import { snapshotRows } from "./snapshot_policy.js";

const VERDICT_FLOW_KEYS = [
	"control_flow_ids",
	"probe_flow_ids",
	"fixed_probe_flow_ids",
	"positive_control_flow_ids",
];

/**
 * Merges case_verdict and poc_template rows. Flow references inside a
 * verdict's inputs_json are remapped; a verdict whose evidence did not travel
 * imports already-invalidated so it can never pose as current.
 * @param {import("better-sqlite3").Database} db
 * @param {import("better-sqlite3").Database} snap
 * @param {number} formatVersion
 * @param {Map<number, number>} investigationIds
 * @param {Map<number, number>} flowIds
 * @returns {{ verdicts: number, poc_templates: number }}
 */
export function mergeConclusionTables(
	db,
	snap,
	formatVersion,
	investigationIds,
	flowIds,
) {
	const verdicts = snapshotRows(snap, "case_verdict", formatVersion);
	const insertVerdict = db.prepare(
		`INSERT INTO case_verdict (investigation_id, verdict, verdict_source, rule_id, rule_version,
		 verdict_reason, verified_by, environment_fingerprint, plan_ref, run_ref, inputs_json,
		 invalidated_ms, verdict_ms)
		 VALUES (@investigation_id, @verdict, @verdict_source, @rule_id, @rule_version,
		 @verdict_reason, @verified_by, @environment_fingerprint, @plan_ref, @run_ref, @inputs_json,
		 @invalidated_ms, @verdict_ms)`,
	);
	for (const row of verdicts) {
		const investigationId = investigationIds.get(Number(row.investigation_id));
		if (investigationId === undefined) {
			throw new Error(
				"malformed project snapshot: verdict investigation missing",
			);
		}
		let inputsJson = "";
		let evidenceMissing = false;
		const rawInputs = requiredValue(row, "inputs_json", formatVersion, "");
		if (typeof rawInputs === "string" && rawInputs !== "") {
			try {
				const inputs = /** @type {Record<string, unknown>} */ (
					JSON.parse(rawInputs)
				);
				for (const key of VERDICT_FLOW_KEYS) {
					const list = inputs[key];
					if (!Array.isArray(list)) continue;
					const mapped = [];
					for (const id of list) {
						const remapped = flowIds.get(Number(id));
						if (remapped === undefined) evidenceMissing = true;
						else mapped.push(remapped);
					}
					inputs[key] = mapped;
				}
				inputsJson = JSON.stringify(inputs);
			} catch {
				inputsJson = "";
			}
		}
		const invalidatedMs = requiredValue(
			row,
			"invalidated_ms",
			formatVersion,
			null,
		);
		insertVerdict.run({
			investigation_id: investigationId,
			verdict: requiredValue(row, "verdict", formatVersion, undefined),
			verdict_source: requiredValue(
				row,
				"verdict_source",
				formatVersion,
				undefined,
			),
			rule_id: requiredValue(row, "rule_id", formatVersion, null),
			rule_version: requiredValue(row, "rule_version", formatVersion, null),
			verdict_reason: requiredValue(row, "verdict_reason", formatVersion, ""),
			verified_by: requiredValue(row, "verified_by", formatVersion, ""),
			environment_fingerprint: requiredValue(
				row,
				"environment_fingerprint",
				formatVersion,
				"",
			),
			plan_ref: requiredValue(row, "plan_ref", formatVersion, ""),
			run_ref: requiredValue(row, "run_ref", formatVersion, ""),
			inputs_json: inputsJson,
			invalidated_ms:
				evidenceMissing && invalidatedMs === null
					? row.verdict_ms
					: invalidatedMs,
			verdict_ms: requiredValue(row, "verdict_ms", formatVersion, undefined),
		});
	}
	// Current-verdict pointer: newest imported verdict per case, or NULL when
	// none merged (the compatibility free-text column carries the snapshot's
	// legacy value unchanged).
	db.exec(`UPDATE investigation SET current_verdict_id = (
		SELECT cv.id FROM case_verdict cv
		WHERE cv.investigation_id = investigation.id
		ORDER BY cv.verdict_ms DESC, cv.id DESC LIMIT 1
	) WHERE investigation.id IN (SELECT DISTINCT investigation_id FROM case_verdict)`);

	const pocs = snapshotRows(snap, "poc_template", formatVersion);
	const insertPoc = db.prepare(
		`INSERT INTO poc_template (investigation_id, name, template_json, template_hash,
		 expectation_json, environment_fingerprint, created_ms, expires_ms)
		 VALUES (@investigation_id, @name, @template_json, @template_hash,
		 @expectation_json, @environment_fingerprint, @created_ms, @expires_ms)`,
	);
	for (const row of pocs) {
		const investigationId =
			row.investigation_id === null || row.investigation_id === undefined
				? null
				: investigationIds.get(Number(row.investigation_id));
		if (
			row.investigation_id !== null &&
			row.investigation_id !== undefined &&
			investigationId === undefined
		) {
			throw new Error("malformed project snapshot: poc template case missing");
		}
		insertPoc.run({
			investigation_id: investigationId,
			name: requiredValue(row, "name", formatVersion, ""),
			template_json: requiredValue(
				row,
				"template_json",
				formatVersion,
				undefined,
			),
			template_hash: requiredValue(
				row,
				"template_hash",
				formatVersion,
				undefined,
			),
			expectation_json: requiredValue(
				row,
				"expectation_json",
				formatVersion,
				"",
			),
			environment_fingerprint: requiredValue(
				row,
				"environment_fingerprint",
				formatVersion,
				"",
			),
			created_ms: requiredValue(row, "created_ms", formatVersion, undefined),
			expires_ms: requiredValue(row, "expires_ms", formatVersion, null),
		});
	}
	return { verdicts: verdicts.length, poc_templates: pocs.length };
}
