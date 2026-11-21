// M8 eval: the regression baseline for the read-only chatbot (ADR-S1).
//
// Runs the S1 question set through the REAL ChatManager (agent loop +
// engine tools + audit), not the throwaway spike loop. One fresh session
// per question, matching the spike's per-question independence.
//
//   node docs/demos/m8-chat-eval.mjs                 # nim, original 15, thr 90%
//   node docs/demos/m8-chat-eval.mjs --set full      # all 50
//   node docs/demos/m8-chat-eval.mjs --provider local --model qwen3:8b
//   node docs/demos/m8-chat-eval.mjs --provider cloudflare           # gpt-oss-120b
//   node docs/demos/m8-chat-eval.mjs --provider cloudflare --model @cf/openai/gpt-oss-20b
//   node docs/demos/m8-chat-eval.mjs --db data/proxy.sqlite --threshold 70
//
// The default DB is the S1 crawl the question set was written against
// (data/s1-crawl/s1.sqlite: Juice Shop :3000 + DVWA :4280 + demo.testfire.net);
// its blob dir sits next to the DB file. Any --db is supported — the blob dir
// is always derived from the DB path. If the fixture is missing, rebuild it
// with docs/demos/m8-eval-collect.mjs + m8-eval-collect-testfire.mjs.
// Results land in data/eval-results-m8-<model>.json (git-ignored).

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	failedPatterns,
	MAX_TOOL_OUTPUT_BYTES,
	missingTools,
	ORIGINAL_SET_COUNT,
	QUESTIONS,
} from "../../agent/evals/index.js";
import { makeProviderFromEnv } from "../../agent/providers/index.js";
import { ChatManager } from "../../engine/chat/manager.js";
import { BlobStore } from "../../engine/store/blobs.js";
import { openDb } from "../../engine/store/repo.js";

/** @param {string} name @returns {string | undefined} */
function flagValue(name) {
	const i = process.argv.indexOf(name);
	return i === -1 ? undefined : process.argv[i + 1];
}

// Providers read their keys from the environment. Load .env the way `bc` does
// (process.loadEnvFile keeps real environment variables), so the documented
// command works without --env-file. A missing .env is fine.
try {
	process.loadEnvFile(".env");
} catch {
	// no .env file — rely on the real environment
}

const setFlag = flagValue("--set") ?? "original";
const threshold = Number(flagValue("--threshold") ?? 90);
const dbPath = flagValue("--db") ?? "data/s1-crawl/s1.sqlite";

if (!existsSync(dbPath)) {
	console.error(
		`eval fixture DB not found: ${dbPath}\n` +
			"rebuild it with docs/demos/m8-eval-collect.mjs + m8-eval-collect-testfire.mjs\n" +
			"(labs up, engine serving on :8088), or pass --db <project db>",
	);
	process.exit(2);
}

if (flagValue("--provider") === "local") {
	process.env.BC_LLM_PROVIDER = "local";
}
if (flagValue("--provider") === "cloudflare") {
	process.env.BC_LLM_PROVIDER = "cloudflare";
}
const modelFlag = flagValue("--model");
if (modelFlag !== undefined) {
	if (process.env.BC_LLM_PROVIDER === "local") {
		process.env.BC_LOCAL_MODEL = modelFlag;
	} else if (process.env.BC_LLM_PROVIDER === "cloudflare") {
		process.env.BC_CF_MODEL = modelFlag;
	} else {
		process.env.BC_NIM_MODEL = modelFlag;
	}
}

const provider = makeProviderFromEnv();
if (provider === null) {
	console.error(
		"no LLM provider configured — set NVIDIA_API_KEY (nim, default), or BC_LLM_PROVIDER=local + BC_LOCAL_MODEL, or BC_LLM_PROVIDER=cloudflare + CLOUDFLARE_ACCOUNT_ID/CLOUDFLARE_API_TOKEN",
	);
	process.exit(2);
}

const questions =
	setFlag === "full" ? QUESTIONS : QUESTIONS.slice(0, ORIGINAL_SET_COUNT);

const db = openDb(dbPath);
const blobStore = new BlobStore(join(dirname(dbPath), "blobs"));
const chat = new ChatManager({ db, blobStore, provider });

console.log(
	`eval: provider=${provider.id} model=${provider.model} questions=${questions.length} threshold=${threshold}%\n`,
);

/**
 * A failure that says nothing about answer quality: the provider was
 * unreachable, hung or dropped the stream. NIM does this (ADR-S1: "usable but
 * flaky"), and counting it as a wrong answer turns a network blip into a gate
 * failure — so it is retried once and reported separately. "empty final
 * answer" is the cloudflare provider giving up after two consecutive 200s
 * with an empty gpt-oss final channel (2026-11-21) — equally silent about
 * answer quality.
 * @param {unknown} err
 * @returns {boolean}
 */
function isProviderError(err) {
	return /TimeoutError|AI_APICallError|AI_RetryError|ECONNRESET|ENOTFOUND|ETIMEDOUT|ECONNREFUSED|fetch failed|aborted due to timeout|empty final answer/i.test(
		String(err),
	);
}

/**
 * One question, in a fresh session (the set is per-question independent).
 * @param {object} item
 * @param {number} index
 */
async function askOnce(item, index) {
	const session = chat.createSession({ title: `m8-eval q${index + 1}` });
	return chat.sendMessage(session.id, { content: item.q });
}

/** @type {object[]} */
const results = [];
for (const [i, item] of questions.entries()) {
	process.stdout.write(
		`${String(i + 1).padStart(2)}/${questions.length} ${item.q.slice(0, 58)}... `,
	);
	try {
		let run;
		let retried = false;
		try {
			run = await askOnce(item, i);
		} catch (err) {
			if (!isProviderError(err)) throw err;
			retried = true;
			process.stdout.write("retry(provider) ");
			run = await askOnce(item, i);
		}
		const missing = missingTools(
			item.tools,
			run.toolCalls.map((c) => c.name),
		);
		const failed = failedPatterns(item.mustMatch, run.answer);
		const overBudget = run.toolOutputBytes > MAX_TOOL_OUTPUT_BYTES;
		const correct = missing.length === 0 && failed.length === 0 && !overBudget;
		results.push({
			q: item.q,
			correct,
			retried,
			missingTools: missing,
			failed,
			overBudget,
			answer: run.answer,
			rounds: run.rounds,
			toolCalls: run.toolCalls,
			promptTokens: run.promptTokens,
			completionTokens: run.completionTokens,
			toolOutputBytes: run.toolOutputBytes,
		});
		console.log(
			correct
				? "PASS"
				: `FAIL (missing=${missing} failed=${failed.length} overBudget=${overBudget})`,
		);
	} catch (err) {
		const providerError = isProviderError(err);
		results.push({
			q: item.q,
			correct: false,
			providerError,
			error: String(err).slice(0, 400),
		});
		console.log(
			`${providerError ? "PROVIDER-ERROR" : "ERROR"} ${String(err).slice(0, 90)}`,
		);
	}
}

const passed = results.filter((r) => r.correct).length;
const percent = Math.round((passed / questions.length) * 100);
const totalTokens = results.reduce(
	(sum, r) => sum + (r.promptTokens ?? 0) + (r.completionTokens ?? 0),
	0,
);
const maxOutput = Math.max(0, ...results.map((r) => r.toolOutputBytes ?? 0));

const providerErrors = results.filter((r) => r.providerError === true).length;
const retried = results.filter((r) => r.retried === true).length;

console.log(`\n=== ${provider.id}/${provider.model} ===`);
console.log(`correct:    ${passed}/${questions.length} (${percent}%)`);
if (retried > 0 || providerErrors > 0) {
	console.log(
		`provider:   ${retried} question(s) retried, ${providerErrors} never answered (not an answer-quality failure)`,
	);
}
console.log(
	`tokens:     ${totalTokens} total, ~${Math.round(totalTokens / questions.length)}/question`,
);
console.log(
	`max tool output/question: ${maxOutput} bytes (budget ${MAX_TOOL_OUTPUT_BYTES})`,
);

mkdirSync("data", { recursive: true });
const slug = provider.model.replace(/[^a-z0-9.-]+/gi, "_");
const file = `data/eval-results-m8-${slug}.json`;
writeFileSync(
	file,
	JSON.stringify(
		{ provider: provider.id, model: provider.model, passed, results },
		null,
		"\t",
	),
);
console.log(`results -> ${file}`);
// A provider outage makes the score meaningless rather than bad: exit 2 so a
// caller can tell "re-run" from "the model regressed".
if (percent >= threshold) {
	console.log(`GATE: PASS (>= ${threshold}%)`);
	process.exit(0);
}
if (providerErrors > 0) {
	console.log(
		`GATE: INCONCLUSIVE (< ${threshold}% with ${providerErrors} question(s) lost to provider errors — re-run)`,
	);
	process.exit(2);
}
console.log(`GATE: FAIL (< ${threshold}% — M8 done-when not met)`);
process.exit(1);
