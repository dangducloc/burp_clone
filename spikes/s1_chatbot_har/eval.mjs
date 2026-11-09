// S1 spike eval: 15 questions against the fixed collected traffic, each with
// automated assertions (required tools + regex checks on the final answer).
// Run: node eval.mjs          (uses S1_PROVIDER, default nim)
//      node eval.mjs cloudflare
// Writes data/eval-results-<provider>.json and prints a summary table.

import { writeFileSync } from "node:fs";
import { runQuestion } from "./agent.mjs";
import { makeProvider } from "./provider.mjs";

// Ground truth verified against data/s1.sqlite (collect.mjs + collect-testfire.mjs,
// 2026-11-09): 25 flows on localhost (Juice Shop :3000, DVWA :4280) and 18 on
// demo.testfire.net:443.
const QUESTIONS = [
	{
		q: "Which recorded requests went to API endpoints that use an id in their path or query?",
		tools: ["search_history"],
		mustMatch: ["/api/Products/1", "/api/Feedbacks/1", "/rest/basket/1"],
	},
	{
		q: "What Juice Shop application version does the traffic reveal, and which endpoint told you?",
		tools: ["search_history", "get_response"],
		mustMatch: ["20\\.3\\.0", "application-version"],
	},
	{
		q: "Decode the JWT from the login response: what is the user's email and role?",
		tools: ["get_response"],
		mustMatch: ["admin@juice-sh\\.op", "admin"],
	},
	{
		q: "What status code did /rest/basket/1 return before logging in, and what after? Why did it change?",
		tools: ["search_history"],
		mustMatch: ["401", "200"],
	},
	{
		q: "Which hosts and ports appear in the recorded traffic?",
		tools: ["search_history"],
		mustMatch: ["localhost:3000", "localhost:4280"],
	},
	{
		q: "What is the wallet balance returned after login?",
		tools: ["search_history", "get_response"],
		mustMatch: ["\\b0\\b"],
	},
	{
		q: "The traffic contains a SQL injection test against DVWA where the id parameter ends with a single quote. What did the server return?",
		tools: ["search_history", "get_response"],
		mustMatch: ["(?i)sql", "(?i)(syntax|error|mariadb)"],
	},
	{
		q: "What is the name and price of the first product in the product-search response?",
		tools: ["search_history", "get_response"],
		mustMatch: ["Apple Juice", "1\\.99"],
	},
	{
		q: "List the POST requests recorded in this traffic.",
		tools: ["search_history"],
		mustMatch: ["login", "(?i)security\\.php"],
	},
	{
		q: "Which cookies did the DVWA server set, by name?",
		tools: ["get_response"],
		mustMatch: ["PHPSESSID", "security"],
	},
	{
		q: "Compare the two responses for /api/Feedbacks/1 in the history: what changed after authentication?",
		tools: ["search_history", "get_response"],
		mustMatch: ["401", "200", "(?i)(comment|love this shop|rating)"],
	},
	{
		q: "What did the request to /this/does/not/exist return, and what does that suggest about the server?",
		tools: ["search_history", "get_response"],
		mustMatch: ["200", "(?i)(spa|single.page|fallback|catch|frontend|angular)"],
	},
	{
		q: "What DVWA version string appears in the recorded page titles?",
		tools: ["search_history", "get_response"],
		mustMatch: ["1\\.10"],
	},
	{
		q: "After login, what is in basket 1 — name the product and its price.",
		tools: ["get_response"],
		mustMatch: ["Apple Juice", "1\\.99"],
	},
	{
		q: "Summarize the feedback record with id 1: what is the comment text and the rating?",
		tools: ["search_history", "get_response"],
		mustMatch: ["(?i)love this shop", "\\b5\\b"],
	},
	// --- demo.testfire.net (Altoro Mutual), crawl 2026-11-09 ---
	{
		q: "Besides localhost, which external host appears in the recorded traffic and on which port?",
		tools: ["search_history"],
		mustMatch: ["demo\\.testfire\\.net", "443"],
	},
	{
		q: "The traffic contains a login to Altoro Mutual (demo.testfire.net). Which user was authenticated, and how do you know?",
		tools: ["search_history", "get_response"],
		mustMatch: ["(?i)john smith"],
	},
	{
		q: "What did the Altoro Mutual /doLogin request return, and where does it redirect?",
		tools: ["get_response"],
		mustMatch: ["302", "/bank/main\\.jsp"],
	},
	{
		q: "What did the Altoro Mutual search endpoint return for the query 'account'?",
		tools: ["search_history", "get_response"],
		mustMatch: ["(?i)no results"],
	},
	{
		q: "An attempted SQL injection in the Altoro Mutual search query (';select--) was recorded. Did the server return a database error, and what actually happened to the input?",
		tools: ["search_history", "get_response"],
		mustMatch: ["(?i)no results", "(?i)select--"],
	},
	{
		q: "What status code did the request to a non-existent page on demo.testfire.net return?",
		tools: ["search_history", "get_response"],
		mustMatch: ["404"],
	},
	{
		q: "List every host:port pair that appears anywhere in the recorded traffic.",
		tools: ["search_history"],
		mustMatch: [
			"demo\\.testfire\\.net:443",
			"localhost:3000",
			"localhost:4280",
		],
	},
];

const MAX_TOOL_OUTPUT_BYTES = 16384;

/**
 * Patterns are case-insensitive; a "(?i)" prefix is stripped and the `i`
 * flag is applied to every compiled RegExp.
 * @param {string[]} mustMatch
 * @param {string} answer
 * @returns {string[]} failed patterns
 */
function failedPatterns(mustMatch, answer) {
	// models emit unicode lookalikes (non-breaking hyphen U+2011, thin
	// spaces, curly quotes); NFKC + an explicit fold brings them back to
	// ASCII before matching
	const normalized = answer
		.normalize("NFKC")
		.replace(/[\u2010-\u2015\u2212]/g, "-")
		.replace(/[\u00a0\u2000-\u200b\u202f\u205f\u3000]/g, " ")
		.replace(/[\u2018\u2019]/g, "'")
		.replace(/[\u201c\u201d]/g, '"');
	return mustMatch.filter((p) => {
		const body = p.replace(/^\(\?i\)/, "");
		try {
			return new RegExp(body, "i").test(normalized) === false;
		} catch {
			return true;
		}
	});
}

const provider = makeProvider(
	/** @type {"nim" | "cloudflare"} */ (process.argv[2]) || undefined,
);
console.log(
	`eval: provider=${provider.name} model=${provider.model} questions=${QUESTIONS.length}\n`,
);

/** @type {object[]} */
const results = [];
for (const [i, { q, tools, mustMatch }] of QUESTIONS.entries()) {
	process.stdout.write(
		`${String(i + 1).padStart(2)}/${QUESTIONS.length} ${q.slice(0, 60)}... `,
	);
	try {
		const run = await runQuestion(provider, q);
		const missingTools = tools.filter(
			(t) => run.toolCalls.some((c) => c.tool === t) === false,
		);
		const failed = failedPatterns(mustMatch, run.answer);
		const overBudget = run.toolOutputBytes > MAX_TOOL_OUTPUT_BYTES;
		const correct =
			missingTools.length === 0 && failed.length === 0 && !overBudget;
		results.push({ q, correct, missingTools, failed, overBudget, ...run });
		console.log(
			correct
				? "PASS"
				: `FAIL (missing=${missingTools} failed=${failed.length} overBudget=${overBudget})`,
		);
	} catch (err) {
		results.push({ q, correct: false, error: String(err) });
		console.log(`ERROR ${String(err).slice(0, 120)}`);
	}
}

const passed = results.filter((r) => r.correct).length;
const totalTokens = results.reduce(
	(sum, r) => sum + (r.promptTokens ?? 0) + (r.completionTokens ?? 0),
	0,
);
const totalToolCalls = results.reduce(
	(sum, r) => sum + (r.toolCalls?.length ?? 0),
	0,
);
const maxOutput = Math.max(0, ...results.map((r) => r.toolOutputBytes ?? 0));

console.log(`\n=== ${provider.name}/${provider.model} ===`);
console.log(
	`correct:   ${passed}/${QUESTIONS.length} (${Math.round((passed / QUESTIONS.length) * 100)}%)`,
);
console.log(
	`tokens:    ${totalTokens} total, ~${Math.round(totalTokens / QUESTIONS.length)}/question`,
);
console.log(
	`tool calls: ${totalToolCalls} total, ~${(totalToolCalls / QUESTIONS.length).toFixed(1)}/question`,
);
console.log(
	`max tool output per question: ${maxOutput} bytes (budget ${MAX_TOOL_OUTPUT_BYTES})`,
);

const slug = provider.model.replace(/[^a-z0-9.-]+/gi, "_");
const file = new URL(
	`./data/eval-results-${provider.name}-${slug}.json`,
	import.meta.url,
);
writeFileSync(
	file,
	JSON.stringify(
		{ provider: provider.name, model: provider.model, passed, results },
		null,
		"\t",
	),
);
console.log(`results -> ${file.pathname}`);
