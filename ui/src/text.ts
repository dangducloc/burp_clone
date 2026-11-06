/**
 * Shared text helpers for the UI viewers.
 */

/** Decodes a base64 latin1 payload (the engine's byte-exact wire format). */
export function b64ToText(b64: string): string {
	try {
		return decodeURIComponent(escape(atob(b64)));
	} catch {
		return atob(b64);
	}
}

/** Pretty-prints JSON bodies; passes anything else through untouched. */
export function pretty(text: string): string {
	try {
		return JSON.stringify(JSON.parse(text), null, 2);
	} catch {
		return text;
	}
}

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
		return `${text.replace(/\r?\n$/, "").replace(/\r?\n/g, "\r\n")}\r\n\r\n`;
	}
	const headEnd = (m.index ?? 0) + m[0].length;
	return text.slice(0, headEnd).replace(/\r?\n/g, "\r\n") + text.slice(headEnd);
}

/**
 * Rewrites the Content-Length header to match the actual body byte count
 * (Repeater "update Content-Length": pasting or editing a body silently
 * invalidates the recorded header and the server then truncates it). The
 * header is replaced in place, or inserted after the start line when the
 * message has none. A message without a blank line is left untouched.
 * @param {string} text - raw request text (head + optional body)
 * @returns {string}
 */
export function updateContentLength(text: string): string {
	const idx = text.indexOf("\r\n\r\n");
	if (idx === -1) return text;
	const head = text.slice(0, idx);
	const body = text.slice(idx + 4);
	// the engine's btoa path is latin1 — one string unit is one wire byte
	const len = body.length;
	const re = /^content-length:[^\r\n]*$/im;
	if (re.test(head)) {
		return `${head.replace(re, `Content-Length: ${len}`)}\r\n\r\n${body}`;
	}
	const lines = head.split("\r\n");
	lines.splice(1, 0, `Content-Length: ${len}`);
	return `${lines.join("\r\n")}\r\n\r\n${body}`;
}

/**
 * Pretty-formats the body of a wire message in place: JSON is re-serialized
 * with 2-space indent, XML/HTML gets one tag per line. The head is left
 * byte-identical (editors re-frame Content-Length on send). Returns null
 * when the body is neither JSON nor XML — the caller keeps the original.
 * @param {string} text - raw message text (head + optional body)
 * @returns {string | null}
 */
export function prettyBody(text: string): string | null {
	// the editor textarea strips \r (HTML spec), so accept LF-only framing too
	const m = /\r?\n\r?\n/.exec(text);
	if (m === null) return null;
	const head = text.slice(0, m.index + m[0].length);
	const body = text.slice(m.index + m[0].length);
	const trimmed = body.trim();
	if (trimmed === "") return null;
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		try {
			return `${head}${JSON.stringify(JSON.parse(trimmed), null, 2)}`;
		} catch {
			// not JSON after all — try XML
		}
	}
	if (trimmed.startsWith("<")) {
		// indent between tags; text content inside elements is preserved
		const indented = trimmed
			.replace(/>\s*</g, "><")
			.replace(/></g, ">\n<")
			.split("\n")
			.reduce<{ lines: string[]; depth: number }>(
				(acc, line) => {
					const close = /^<\//.test(line);
					const depth = Math.max(0, acc.depth - (close ? 1 : 0));
					acc.lines.push(`${"  ".repeat(depth)}${line}`);
					acc.depth +=
						/^<[^!?/][^>]*[^/]>$/.test(line) && !/^<(?:\?|!)/.test(line)
							? 1
							: 0;
					return acc;
				},
				{ lines: [], depth: 0 },
			);
		return `${head}${indented.lines.join("\n")}`;
	}
	return null;
}
