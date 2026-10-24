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
