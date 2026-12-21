// Stage 2.4 — reproducibility runner: runs the SAME probe N times, each an
// explicit send through the shared sender (charged to the network budget —
// never auto-retried, never re-sent on failure). Compares terminal state,
// status and normalized body evidence; disagreement is a `flaky` execution
// outcome that blocks confirmation (I-26) — it is never a verdict.
import { sendRaw } from "../pipeline/sender.js";
import { getFlow } from "../store/repo.js";
import { normalizedEvidenceHash } from "./normalize.js";

export const MAX_RUNS = 10;

/**
 * @param {import("better-sqlite3").Database} db
 * @param {import("../store/blobs.js").BlobStore | null} blobStore
 * @param {{
 *   raw: Buffer, scheme?: "http" | "https", port?: number,
 *   repetitions?: number, source?: "repeater" | "agent" | "retest",
 *   timeoutMs?: number, hooks?: import("../pipeline/hooks.js").HookRegistry,
 *   execution?: import("../pipeline/execution.js").ExecutionContext,
 * }} input
 * @returns {Promise<{ runs: Array<{ flowId: number, status: unknown, state: unknown, normalized_hash: string, resRaw: Buffer }>, outcome: "stable" | "flaky" }>}
 */
export async function runRepetitions(db, blobStore, input) {
	const repetitions = input.repetitions ?? 3;
	if (
		!Number.isInteger(repetitions) ||
		repetitions < 1 ||
		repetitions > MAX_RUNS
	)
		throw new Error(`repetitions must be 1..${MAX_RUNS}`);
	/** @type {Array<{ flowId: number, status: unknown, state: unknown, normalized_hash: string, resRaw: Buffer }>} */
	const runs = [];
	for (let index = 0; index < repetitions; index++) {
		// Every repetition is an explicit send: it consumes its own network
		// budget and is never retried when it fails (default non-idempotent).
		const result = await sendRaw({
			db,
			blobStore,
			raw: input.raw,
			source: input.source ?? "retest",
			...(input.scheme === undefined ? {} : { scheme: input.scheme }),
			...(input.port === undefined ? {} : { port: input.port }),
			...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
			...(input.hooks === undefined ? {} : { hooks: input.hooks }),
			...(input.execution === undefined ? {} : { execution: input.execution }),
		});
		const flow = getFlow(db, result.flowId);
		runs.push({
			flowId: result.flowId,
			status: flow?.status ?? result.status,
			state: flow?.state,
			normalized_hash: normalizedEvidenceHash(result.resRaw),
			resRaw: result.resRaw,
		});
	}
	const first = runs[0];
	const stable = runs.every(
		(run) =>
			run.status === first.status &&
			run.state === first.state &&
			run.normalized_hash === first.normalized_hash,
	);
	return { runs, outcome: stable ? "stable" : "flaky" };
}
