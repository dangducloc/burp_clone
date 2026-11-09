// The M8 eval set — ported 1:1 from the S1 spike (spikes/s1_chatbot_har/eval.mjs),
// which measured it on 2026-11-09 (ADR-S1). It is the regression baseline:
// M8's gate is 90% on the first 15 questions (the "original set" — Juice Shop
// + DVWA traffic), measured through the real ChatManager instead of the
// throwaway spike loop.
//
// Ground truth was verified against the collected crawl (25 flows on
// localhost:3000 Juice Shop + localhost:4280 DVWA, 18 on demo.testfire.net:443)
// before the spike's first run. Questions assume THAT database — collect it
// with the spike's collect.mjs / collect-testfire.mjs or point the runner at
// the matching project DB.
//
// This module is pure data + pure functions (no imports) so it can be
// asserted on in unit tests and shared by any harness.

/**
 * @typedef {Object} EvalQuestion
 * @property {string} q
 * @property {string[]} tools - every listed tool must be called at least once
 * @property {string[]} mustMatch - regexes (case-insensitive, "(?i)" ok)
 */

/** @type {EvalQuestion[]} */
export const QUESTIONS = [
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

/** The ADR-S1 baseline set: the first 15 questions (Juice Shop + DVWA). */
export const ORIGINAL_SET_COUNT = 15;

/** Per-question tool-output budget in bytes (S1 lesson — kept from the spike). */
export const MAX_TOOL_OUTPUT_BYTES = 16384;

/**
 * Normalizes model output for assertion matching: models emit unicode
 * lookalikes (non-breaking hyphen U+2011, thin spaces, curly quotes);
 * NFKC + an explicit fold brings them back to ASCII (S1 eval iteration 3).
 * @param {string} answer
 * @returns {string}
 */
export function normalizeAnswer(answer) {
	return answer
		.normalize("NFKC")
		.replace(/[\u2010-\u2015\u2212]/g, "-")
		.replace(/[\u00a0\u2000-\u200b\u202f\u205f\u3000]/g, " ")
		.replace(/[\u2018\u2019]/g, "'")
		.replace(/[\u201c\u201d]/g, '"');
}

/**
 * Returns the patterns that did NOT match the answer. Patterns are
 * case-insensitive; a "(?i)" prefix is stripped and `i` applied instead.
 * @param {string[]} mustMatch
 * @param {string} answer
 * @returns {string[]} failed patterns
 */
export function failedPatterns(mustMatch, answer) {
	const normalized = normalizeAnswer(answer);
	return mustMatch.filter((p) => {
		const body = p.replace(/^\(\?i\)/, "");
		try {
			return new RegExp(body, "i").test(normalized) === false;
		} catch {
			return true;
		}
	});
}
