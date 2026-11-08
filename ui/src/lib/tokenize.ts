/**
 * Wire-message tokenizer for the Repeater code view.
 *
 * The panes show bytes that came from a target, so nothing here builds HTML:
 * every line is a list of typed tokens that the renderer turns into text
 * nodes. Tokenizing never changes the data — it only labels it.
 */

import { escapeControl } from "./text";

export type TokenKind =
	| "plain"
	| "name"
	| "sep"
	| "value"
	| "dim"
	| "status"
	| "warn"
	| "err"
	| "tag"
	| "attr"
	| "str"
	| "comment"
	| "lit"
	| "num";

export interface Token {
	text: string;
	kind: TokenKind;
}

export interface CodeLine {
	tokens: Token[];
	/** append a CRLF marker at the end of this line */
	crlf?: boolean;
}

interface ParsedMessage {
	head: string[];
	body: string[];
	hasSeparator: boolean;
}

function plain(text: string): Token {
	return { text, kind: "plain" };
}

/** Splits a raw message at the first blank line (the head/body framing). */
function parseMessage(text: string): ParsedMessage {
	const lines = text.split(/\r?\n/);
	const sep = lines.findIndex((l) => l.trim() === "");
	if (sep === -1) return { head: lines, body: [], hasSeparator: false };
	return {
		head: lines.slice(0, sep),
		body: lines.slice(sep + 1),
		hasSeparator: true,
	};
}

/** `GET /path HTTP/1.1` — method and path plain, version dim. */
function requestLineTokens(line: string): Token[] {
	const m = /^([A-Z]+) (\S+) (HTTP\/[\d.]+)\s*$/.exec(line);
	if (m === null) return [plain(line)];
	return [plain(`${m[1]} ${m[2]}`), { text: ` ${m[3]}`, kind: "dim" }];
}

/** `HTTP/1.1 200 OK` — version dim, code by range, reason plain. */
function statusLineTokens(line: string): Token[] {
	const m = /^(HTTP\/[\d.]+) (\d{3})(?: (.*))?\s*$/.exec(line);
	if (m === null) return [plain(line)];
	const code = Number(m[2]);
	const kind: TokenKind = code >= 500 ? "err" : code >= 400 ? "warn" : "status";
	const out: Token[] = [
		{ text: m[1], kind: "dim" },
		plain(" "),
		{ text: m[2], kind },
	];
	if (m[3] !== undefined) out.push(plain(` ${m[3]}`));
	return out;
}

/** `Name: value` — name blue, the `: ` separator dim, value plain. */
function headerTokens(line: string): Token[] {
	const m = /^([A-Za-z0-9!#$%&'*+.^_`|~-]+)(:)( ?)(.*)$/.exec(line);
	if (m === null) return [plain(line)];
	return [
		{ text: m[1], kind: "name" },
		{ text: m[2], kind: "sep" },
		{ text: m[3], kind: "sep" },
		{ text: m[4], kind: "value" },
	];
}

/** JSON: keys blue, strings green, literals amber, numbers accent. */
function jsonTokens(text: string): Token[] {
	const re =
		/("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
	const out: Token[] = [];
	let last = 0;
	let match = re.exec(text);
	while (match !== null) {
		if (match.index > last) out.push(plain(text.slice(last, match.index)));
		if (match[1] !== undefined) {
			if (match[2] !== undefined) {
				out.push({ text: match[1], kind: "name" });
				out.push({ text: match[2], kind: "sep" });
			} else {
				out.push({ text: match[1], kind: "str" });
			}
		} else if (match[3] !== undefined) {
			out.push({ text: match[3], kind: "lit" });
		} else if (match[4] !== undefined) {
			out.push({ text: match[4], kind: "num" });
		}
		last = match.index + match[0].length;
		match = re.exec(text);
	}
	out.push(plain(text.slice(last)));
	return out;
}

/** One tag: brackets and name blue, attribute names blue, values green. */
function tagTokens(text: string): Token[] {
	const m = /^(<\/?)([A-Za-z][\w:.-]*)([\s\S]*?)(\/?>)$/.exec(text);
	if (m === null) return [{ text, kind: "tag" }];
	const out: Token[] = [
		{ text: m[1], kind: "tag" },
		{ text: m[2], kind: "tag" },
	];
	const attrs = m[3] ?? "";
	const re = /([\w:.-]+)(\s*=\s*)?("[^"]*"|'[^']*'|[^\s>]+)?/g;
	let last = 0;
	let match = re.exec(attrs);
	while (match !== null) {
		if (match.index > last) {
			out.push({ text: attrs.slice(last, match.index), kind: "plain" });
		}
		out.push({ text: match[1], kind: "attr" });
		if (match[2] !== undefined) {
			out.push({ text: match[2], kind: "sep" });
			if (match[3] !== undefined) {
				out.push({ text: match[3], kind: "str" });
			}
		}
		last = match.index + match[0].length;
		match = re.exec(attrs);
	}
	if (last < attrs.length) {
		out.push({ text: attrs.slice(last), kind: "plain" });
	}
	out.push({ text: m[4], kind: "tag" });
	return out;
}

/** HTML/XML: tags blue, quoted attribute values green, comments dim. */
function htmlTokens(text: string): Token[] {
	const re =
		/<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<![A-Za-z][^>]*>|<\/?[A-Za-z][^>]*>|[^<]+/g;
	const out: Token[] = [];
	let last = 0;
	let match = re.exec(text);
	while (match !== null) {
		if (match.index > last) out.push(plain(text.slice(last, match.index)));
		const chunk = match[0];
		if (chunk.startsWith("<!--")) {
			out.push({ text: chunk, kind: "comment" });
		} else if (chunk.startsWith("<")) {
			out.push(...tagTokens(chunk));
		} else {
			out.push(plain(chunk));
		}
		last = match.index + chunk.length;
		match = re.exec(text);
	}
	out.push(plain(text.slice(last)));
	return out;
}

/** Form-urlencoded: keys blue, `=` and `&` dim, values green. */
function urlencodedTokens(text: string): Token[] {
	const re = /([^&=]+)(=)([^&]*)(&?)/g;
	const out: Token[] = [];
	let last = 0;
	let match = re.exec(text);
	while (match !== null) {
		if (match.index > last) out.push(plain(text.slice(last, match.index)));
		out.push({ text: match[1], kind: "name" });
		out.push({ text: match[2], kind: "sep" });
		if (match[3] !== "") out.push({ text: match[3], kind: "str" });
		if (match[4] !== "") out.push({ text: match[4], kind: "sep" });
		last = match.index + match[0].length;
		match = re.exec(text);
	}
	out.push(plain(text.slice(last)));
	return out;
}

function looksUrlencoded(text: string): boolean {
	if (!/[&=]/.test(text) || text.includes("<")) return false;
	return /^[^\s=&]+=[^&]*(?:&[^\s=&]+=[^&]*)*$/.test(
		text.replace(/\r?\n$/, ""),
	);
}

/** Cuts a token stream into lines (a token may carry the newlines). */
function splitTokenLines(tokens: Token[]): CodeLine[] {
	const lines: CodeLine[] = [];
	let current: Token[] = [];
	for (const token of tokens) {
		const parts = token.text.split("\n");
		for (let i = 0; i < parts.length; i++) {
			if (i > 0) {
				lines.push({ tokens: current });
				current = [];
			}
			if (parts[i] !== "") current.push({ text: parts[i], kind: token.kind });
		}
	}
	lines.push({ tokens: current });
	return lines;
}

/** The body: JSON, markup, form-urlencoded when they parse, plain otherwise. */
function bodyLines(text: string): CodeLine[] {
	if (text === "") return [];
	const trimmed = text.trim();
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		try {
			JSON.parse(trimmed);
			return splitTokenLines(jsonTokens(text));
		} catch {
			// not JSON after all — fall through
		}
	}
	if (trimmed.startsWith("<")) {
		return splitTokenLines(htmlTokens(text));
	}
	if (looksUrlencoded(trimmed)) {
		return splitTokenLines(urlencodedTokens(text));
	}
	return splitTokenLines([plain(text)]);
}

/** The request pane: start line, headers, separator, body. */
export function requestLines(text: string): CodeLine[] {
	const { head, body, hasSeparator } = parseMessage(text);
	const out: CodeLine[] = head.map((line, i) => ({
		tokens: i === 0 ? requestLineTokens(line) : headerTokens(line),
	}));
	if (hasSeparator) out.push({ tokens: [] });
	out.push(...bodyLines(body.join("\n")));
	return out;
}

/**
 * The response pane: status line, headers, separator, body. With `crlf` on,
 * every head line (and the blank separator) gets a CRLF marker so the wire
 * framing is visible; the body then shows its control bytes escaped.
 */
export function responseLines(
	text: string,
	opts: { crlf: boolean; decodedBody: string | null },
): CodeLine[] {
	const { head, body, hasSeparator } = parseMessage(text);
	const out: CodeLine[] = head.map((line, i) => ({
		tokens: i === 0 ? statusLineTokens(line) : headerTokens(line),
		crlf: opts.crlf,
	}));
	if (hasSeparator) out.push({ tokens: [], crlf: opts.crlf });
	const bodyText = opts.decodedBody ?? body.join("\n");
	if (bodyText === "") return out;
	if (opts.crlf) {
		out.push(...splitTokenLines([plain(escapeControl(bodyText))]));
	} else {
		out.push(...bodyLines(bodyText));
	}
	return out;
}
