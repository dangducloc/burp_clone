// The Repeater method-mutator menu helpers: the standard HTTP method set
// (the same 9-method matrix as the method-mutator extension) and the
// request rewrite that switches the method while keeping framing honest.

export const HTTP_METHODS = [
	"GET",
	"HEAD",
	"OPTIONS",
	"POST",
	"PUT",
	"PATCH",
	"DELETE",
	"TRACE",
	"CONNECT",
] as const;

/** Methods that carry a body by convention; anything else replays head-only. */
export const BODY_METHODS = new Set(["POST", "PUT", "PATCH"]);

const FRAMING_HEADERS = ["content-length", "transfer-encoding", "content-type"];

/** Rewrite only the method token on the request line (line 1). Anything
 * that does not start with a method token is returned unchanged. */
export function withRequestMethod(reqText: string, method: string): string {
	return reqText.replace(/^[A-Za-z]+(?=[ \t])/, method);
}

/** Header name in lower case, or null for a malformed / continuation line. */
function headerName(line: string): string | null {
	const i = line.indexOf(":");
	return i > 0 ? line.slice(0, i).trim().toLowerCase() : null;
}

/** Default Content-Type for a body-capable request with no header yet. */
function inferContentType(body: string): string {
	const t = body.trim();
	if (t.startsWith("{") || t.startsWith("[")) {
		try {
			JSON.parse(t);
			return "application/json";
		} catch {
			// not JSON after all - fall through to the form default
		}
	}
	if (t.startsWith("<")) return "application/xml";
	return "application/x-www-form-urlencoded";
}

/** Pull a non-empty query string off the request-line target. Returns the
 * line without the query plus the raw query, or null when there is none. */
function takeQuery(reqLine: string): { line: string; query: string } | null {
	const m = /^([A-Za-z]+)([ \t]+)(\S+)([\s\S]*)$/.exec(reqLine);
	if (m === null) return null;
	const target = m[3];
	const q = target.indexOf("?");
	if (q === -1) return null;
	const query = target.slice(q + 1);
	if (query === "") return null;
	return { line: `${m[1]}${m[2]}${target.slice(0, q)}${m[4]}`, query };
}

/**
 * Switch the request-line method and auto-adjust body framing headers so the
 * mutated request is still well-formed (the method-mutator convenience):
 *  - to POST/PUT/PATCH: keep the body; when the body is empty, move URL query
 *    params into a form-urlencoded body; recalculate/add Content-Length and
 *    add an inferred Content-Type for a non-empty body when missing (never
 *    duplicate an existing one);
 *  - to any other method: drop the body and its framing headers
 *    (Content-Length, Transfer-Encoding, Content-Type), the same head-only
 *    replay shape as the method-mutator extension.
 * Text without a head/body separator only gets the method token rewritten.
 */
export function switchRequestMethod(reqText: string, method: string): string {
	const sepMatch = /\r?\n\r?\n/.exec(reqText);
	if (sepMatch === null) return withRequestMethod(reqText, method);
	const headRaw = reqText.slice(0, sepMatch.index);
	const current = /^([A-Za-z]+)(?=[ \t])/.exec(headRaw)?.[1];
	if (current === undefined) return reqText;
	if (current === method) return reqText;
	const sep = sepMatch[0];
	const eol = headRaw.includes("\r\n") ? "\r\n" : "\n";
	const lines = headRaw.split(/\r?\n/);
	lines[0] = withRequestMethod(lines[0], method);
	let headers = lines.slice(1);
	let body = reqText.slice(sepMatch.index + sep.length);
	let movedQuery = false;

	if (!BODY_METHODS.has(method)) {
		headers = headers.filter((line) => {
			const name = headerName(line);
			return name === null || !FRAMING_HEADERS.includes(name);
		});
		return `${[lines[0], ...headers].join(eol)}${sep}`;
	}

	// GET /items?a=1 -> POST /items with body a=1 (bodyless requests only)
	if (body.length === 0) {
		const taken = takeQuery(lines[0]);
		if (taken !== null) {
			lines[0] = taken.line;
			body = taken.query;
			movedQuery = true;
		}
	}

	const hasTransferEncoding = headers.some(
		(line) => headerName(line) === "transfer-encoding",
	);
	if (!hasTransferEncoding) {
		const contentLength = `Content-Length: ${body.length}`;
		const clIndex = headers.findIndex(
			(line) => headerName(line) === "content-length",
		);
		if (clIndex >= 0) headers[clIndex] = contentLength;
		else headers = [contentLength, ...headers];
	}
	const ctIndex = headers.findIndex(
		(line) => headerName(line) === "content-type",
	);
	if (movedQuery) {
		const contentType = "Content-Type: application/x-www-form-urlencoded";
		if (ctIndex >= 0) headers[ctIndex] = contentType;
		else headers.push(contentType);
	} else if (ctIndex < 0 && body.length > 0) {
		headers.push(`Content-Type: ${inferContentType(body)}`);
	}
	return `${[lines[0], ...headers].join(eol)}${sep}${body}`;
}
