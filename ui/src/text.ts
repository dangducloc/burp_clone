/**
 * Shared text helpers for the UI viewers.
 */

/**
 * Renders control characters visibly, raw-wire style: CR and LF become
 * literal `\r` / `\n` markers, tab becomes `\t`, and the remaining C0
 * bytes plus DEL become `\xHH` escapes — so the exact framing of a
 * message is readable in the response panes. Display-only: the bytes
 * themselves are never modified.
 * @param {string} text
 * @returns {string}
 */
export function escapeControl(text: string): string {
	let out = "";
	for (const ch of text) {
		const code = ch.codePointAt(0) ?? 0;
		if (ch === "\r") out += "\\r";
		else if (ch === "\n") out += "\\n";
		else if (ch === "\t") out += "\\t";
		else if (code < 0x20 || code === 0x7f)
			out += `\\x${code.toString(16).padStart(2, "0")}`;
		else out += ch;
	}
	return out;
}

/**
 * The DOM textarea API strips \r (HTML spec), so anything typed or pasted
 * ends up LF-only — most servers reject that. Normalize the head back to
 * CRLF on send; the body is left untouched (binary-safe). Shared by the
 * Repeater, Intruder and Intercept editors.
 *
 * A head with no terminating blank line (how a request looks right after
 * being typed) gets one appended — the engine refuses unterminated heads
 * and Burp auto-frames too.
 * @param {string} text
 * @returns {string}
 */
export function crlfHead(text: string): string {
	const m = /\r?\n\r?\n/.exec(text);
	if (m === null) {
		// the whole text is head: trim a trailing newline, terminate properly
		return text.replace(/\r?\n$/, "").replace(/\r?\n/g, "\r\n") + "\r\n\r\n";
	}
	const headEnd = (m.index ?? 0) + m[0].length;
	return text.slice(0, headEnd).replace(/\r?\n/g, "\r\n") + text.slice(headEnd);
}
