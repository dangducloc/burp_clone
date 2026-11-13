// The M8 eval set — ported 1:1 from the S1 spike (spikes/s1_chatbot_har/eval.mjs),
// which measured it on 2026-11-09 (ADR-S1). It is the regression baseline:
// M8's gate is 90% on the first 15 questions (the "original set" — Juice Shop
// + DVWA traffic), measured through the real ChatManager instead of the
// throwaway spike loop.
//
// Ground truth was verified against the collected crawl (25 flows on
// localhost:3000 Juice Shop + localhost:4280 DVWA, 18 on demo.testfire.net:443)
// before the spike's first run. Questions assume THAT database — the fixture
// lives at data/s1-crawl/s1.sqlite (git-ignored), rebuildable with
// docs/demos/m8-eval-collect.mjs + m8-eval-collect-testfire.mjs, or point the
// runner at any matching project DB with --db.
//
// This module is pure data + pure functions (no imports) so it can be
// asserted on in unit tests and shared by any harness.

/**
 * @typedef {Object} EvalQuestion
 * @property {string} q
 * @property {Array<string | string[]>} tools - every entry must be satisfied:
 *   a string tool must be called; a group needs at least one of its members
 *   (M8 sync: get_sitemap / diff_responses are the purpose-built tools for
 *   host-port and compare questions, so those accept them as alternatives)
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
		tools: [["search_history", "get_sitemap"]],
		// port may be table-separated from the host (models render columns)
		mustMatch: ["localhost.{0,8}3000", "localhost.{0,8}4280"],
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
		tools: [["search_history", "get_sitemap"]],
		mustMatch: ["login", "(?i)security\\.php"],
	},
	{
		q: "Which cookies did the DVWA server set, by name?",
		tools: ["get_response"],
		mustMatch: ["PHPSESSID", "security"],
	},
	{
		q: "Compare the two responses for /api/Feedbacks/1 in the history: what changed after authentication?",
		tools: ["search_history", ["get_response", "diff_responses"]],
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
	// --- expanded set (2026-11-11): 28 questions, ground truth re-verified
	// against the same crawl. New angles: request bodies (get_response now
	// returns them), aggregate/status questions, per-host deep dives. ---
	{
		q: "Which product does /api/Products/1 return? Give its name, price and deluxe price.",
		tools: ["search_history", "get_response"],
		mustMatch: ["(?i)apple juice", "1\\.99", "0\\.99"],
	},
	{
		q: "What did GET /rest/user/whoami return before the login, and what does that say about the session?",
		tools: ["get_response"],
		mustMatch: ["(?i)(\\{\\}|empty|anonymous)"],
	},
	{
		q: "What status did GET /redirect?to=https://github.com/bkimminich/juice-shop return, why, and which URL was being redirected?",
		tools: ["search_history", "get_response"],
		mustMatch: ["406", "(?i)unrecognized", "github\\.com"],
	},
	{
		q: "How large is the /main.js response in bytes, and why should a chatbot not read it whole?",
		tools: [["search_history", "get_response"]],
		// thousands separator may be dot, comma, or space
		mustMatch: ["(?i)(1[.,\\s]?242[.,\\s]?633|1\\.2\\s?(mb|megabyte)s?)"],
	},
	{
		q: "What credentials were POSTed to /rest/user/login?",
		tools: ["get_response"],
		mustMatch: ["admin@juice-sh\\.op", "admin123"],
	},
	{
		q: "Which signing algorithm does the JWT from the Juice Shop login response declare?",
		tools: ["get_response"],
		mustMatch: ["RS256"],
	},
	{
		q: "The comment of feedback record 1 contains an email address. Quote it exactly as the server stored it.",
		tools: ["get_response"],
		mustMatch: ["\\*{3}in@juice-sh\\.op"],
	},
	{
		q: "What X-Frame-Options value do the Juice Shop JSON API responses carry?",
		tools: ["get_response"],
		mustMatch: ["(?i)sameorigin"],
	},
	{
		q: "What username and password were POSTed to the DVWA /login.php?",
		tools: ["get_response"],
		mustMatch: ["(?i)username", "\\badmin\\b"],
	},
	{
		q: "What status did the DVWA login POST return and where does it redirect?",
		tools: ["get_response"],
		mustMatch: ["302", "index\\.php"],
	},
	{
		q: "The DVWA SQL injection page was queried with id=1. What First name and Surname did it display?",
		tools: ["search_history", "get_response"],
		mustMatch: ["(?i)first.?name", "(?i)surname", "(?i)admin"],
	},
	{
		q: "What payload was sent to the DVWA reflected XSS page and how was it reflected back?",
		tools: ["search_history", "get_response"],
		mustMatch: ["alert\\(1\\)", "(?i)hello"],
	},
	{
		q: "What security level did the DVWA security.php POST set, and what level was active afterwards?",
		tools: ["get_response"],
		mustMatch: ["(?i)\\blow\\b"],
	},
	{
		q: "Which web server and version do the DVWA responses announce in the Server header?",
		tools: ["get_response"],
		mustMatch: ["(?i)apache", "2\\.4\\.25"],
	},
	{
		q: "What credentials were POSTed to the Altoro Mutual /doLogin?",
		tools: ["get_response"],
		mustMatch: ["jsmith", "demo1234"],
	},
	{
		q: "Which content pages were fetched from Altoro Mutual via the index.jsp?content= parameter?",
		tools: ["search_history"],
		mustMatch: ["personal\\.htm", "privacy\\.htm"],
	},
	{
		q: "Which fields does the Altoro Mutual feedback form collect?",
		tools: ["get_response"],
		mustMatch: ["(?i)email_addr", "(?i)subject", "(?i)comments"],
	},
	{
		q: "What message does the Altoro Mutual 404 page show?",
		tools: ["get_response"],
		mustMatch: ["(?i)error has occurred"],
	},
	{
		q: "What did GET /logout.jsp on Altoro Mutual return, and where does it redirect?",
		tools: ["get_response"],
		mustMatch: ["302", "index\\.jsp"],
	},
	{
		q: "Which input field names does the Altoro Mutual login page (login.jsp) use for the credentials?",
		tools: ["get_response"],
		mustMatch: ["(?i)\\buid\\b", "(?i)passw"],
	},
	{
		q: "Which cookie did the Altoro Mutual login set (name only)?",
		tools: ["get_response"],
		mustMatch: ["(?i)altoroaccounts"],
	},
	{
		q: "List every request that returned 302 across all hosts — path and host for each.",
		tools: [["search_history", "get_sitemap"]],
		mustMatch: ["(?i)login\\.php", "(?i)dologin", "(?i)logout"],
	},
	{
		q: "Which two recorded requests never received a response (no status), and on which hosts?",
		tools: ["search_history"],
		mustMatch: ["(?i)instructions\\.php", "(?i)transaction\\.jsp"],
	},
	{
		q: "Which response in the capture was a stylesheet, and what Content-Type did it carry?",
		tools: [["search_history", "get_response"]],
		mustMatch: ["styles\\.css", "(?i)text/css"],
	},
	{
		q: "Which two Juice Shop endpoints returned 401 before authentication?",
		tools: ["search_history"],
		mustMatch: ["(?i)feedbacks", "(?i)basket"],
	},
	{
		q: "Does the JWT payload from the Juice Shop login response contain the user's password hash? Quote it.",
		tools: ["get_response"],
		mustMatch: ["0192023a"],
	},
	{
		q: "What is the exact page title of the reflected XSS page DVWA served?",
		tools: ["get_response"],
		mustMatch: ["(?i)reflected cross.?site.?scripting"],
	},
	{
		q: "How many requests did the Juice Shop origin (localhost:3000) receive in this capture?",
		tools: [["search_history", "get_sitemap"]],
		mustMatch: ["\\b15\\b"],
	},
	// --- demo.testfire.net (Altoro Mutual), crawl 2026-11-09 ---
	{
		q: "Besides localhost, which external host appears in the recorded traffic and on which port?",
		tools: [["search_history", "get_sitemap"]],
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
		// the status is visible in the search summary alone — summary-first is
		// the designed pattern, reading the body is not required
		tools: [["search_history", "get_response"]],
		mustMatch: ["404"],
	},
	{
		q: "List every host:port pair that appears anywhere in the recorded traffic.",
		tools: [["search_history", "get_sitemap"]],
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
 * Returns the tool entries whose requirement is unmet: a string entry must
 * have been called, a group entry needs at least one of its members called.
 * Shared by the M8 runner and the unit tests so the semantics cannot drift.
 * @param {EvalQuestion["tools"]} tools
 * @param {string[]} calledNames
 * @returns {string[]} unmet entries — groups render as "a|b"
 */
export function missingTools(tools, calledNames) {
	return tools
		.filter((entry) => {
			const group = Array.isArray(entry) ? entry : [entry];
			return group.some((name) => calledNames.includes(name)) === false;
		})
		.map((entry) => (Array.isArray(entry) ? entry.join("|") : entry));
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
