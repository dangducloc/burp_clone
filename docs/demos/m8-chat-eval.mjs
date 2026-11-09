// M8 eval: the regression baseline for the read-only chatbot (ADR-S1).
//
// Runs the S1 question set through the REAL ChatManager (agent loop +
// engine tools + audit), not the throwaway spike loop. One fresh session
// per question, matching the spike's per-question independence.
//
//   node docs/demos/m8-chat-eval.mjs                 # nim, original 15, thr 90%
//   node docs/demos/m8-chat-eval.mjs --set full      # all 22
//   node docs/demos/m8-chat-eval.mjs --provider local --model qwen3:8b
//   node docs/demos/m8-chat-eval.mjs --db data/proxy.sqlite --threshold 70
//
// The traffic must match the S1 crawl (Juice Shop :3000 + DVWA :4280 +
// demo.testfire.net) — collect it with spikes/s1_chatbot_har/collect*.mjs
// or point --db at that project database.
// Results land in data/eval-results-m8-<model>.json (git-ignored).

import { mkdirSync, writeFileSync } from "node:fs";
import {
	failedPatterns,
	MAX_TOOL_OUTPUT_BYTES,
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

const setFlag = flagValue("--set") ?? "original";
const threshold = Number(flagValue("--threshold") ?? 90);
const dbPath = flagValue("--db") ?? "data/proxy.sqlite";

if (flagValue("--provider") === "local") {
	process.env.BC_LLM_PROVIDER = "local";
}
const modelFlag = flagValue("--model");
if (modelFlag !== undefined) {
	if (process.env.BC_LLM_PROVIDER === "local") {
		process.env.BC_LOCAL_MODEL = modelFlag;
	} else {
		process.env.BC_NIM_MODEL = modelFlag;
	}
}

const provider = makeProviderFromEnv();
if (provider === null) {
	console.error(
		"no LLM provider configured — set BC_LLM_PROVIDER + NVIDIA_API_KEY, or BC_LLM_PROVIDER=local + BC_LOCAL_MODEL",
	);
	process.exit(2);
}

const questions =
	setFlag === "full" ? QUESTIONS : QUESTIONS.slice(0, ORIGINAL_SET_COUNT);

const db = openDb(dbPath);
const blobStore = new BlobStore("data/blobs");
const chat = new ChatManager({ db, blobStore, provider });

console.log(
	`eval: provider=${provider.id} model=${provider.model} questions=${questions.length} threshold=${threshold}%\n`,
);

/** @type {object[]} */
const results = [];
for (const [i, item] of questions.entries()) {
	process.stdout.write(
		`${String(i + 1).padStart(2)}/${questions.length} ${item.q.slice(0, 58)}... `,
	);
	const session = chat.createSession({ title: `m8-eval q${i + 1}` });
	try {
		const run = await chat.sendMessage(session.id, { content: item.q });
		const missingTools = item.tools.filter(
			(t) => run.toolCalls.some((c) => c.name === t) === false,
		);
		const failed = failedPatterns(item.mustMatch, run.answer);
		const overBudget = run.toolOutputBytes > MAX_TOOL_OUTPUT_BYTES;
		const correct =
			missingTools.length === 0 && failed.length === 0 && !overBudget;
		results.push({
			q: item.q,
			correct,
			missingTools,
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
				: `FAIL (missing=${missingTools} failed=${failed.length} overBudget=${overBudget})`,
		);
	} catch (err) {
		results.push({ q: item.q, correct: false, error: String(err) });
		console.log(`ERROR ${String(err).slice(0, 110)}`);
	}
}

const passed = results.filter((r) => r.correct).length;
const percent = Math.round((passed / questions.length) * 100);
const totalTokens = results.reduce(
	(sum, r) => sum + (r.promptTokens ?? 0) + (r.completionTokens ?? 0),
	0,
);
const maxOutput = Math.max(0, ...results.map((r) => r.toolOutputBytes ?? 0));

console.log(`\n=== ${provider.id}/${provider.model} ===`);
console.log(`correct:    ${passed}/${questions.length} (${percent}%)`);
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
console.log(
	percent >= threshold
		? `GATE: PASS (>= ${threshold}%)`
		: `GATE: FAIL (< ${threshold}% — M8 done-when not met)`,
);
process.exit(percent >= threshold ? 0 : 1);
