import type { ReactNode } from "react";
import { escapeControl } from "../lib/text";

/**
 * Syntax highlighting for wire messages (HTTP heads + JSON bodies).
 *
 * Everything the pane shows comes from the target, so the highlighter never
 * builds HTML — it produces React nodes (the CSP on this app is strict, and
 * a crafted header value must never become markup).
 *
 * Colors reuse the design tokens and keep the status vocabulary the rest of
 * the UI already uses: methods purple, header names blue, 2xx green, 3xx
 * blue, 4xx amber, 5xx red. Large messages stay plain — highlighting is a
 * reading aid, not a reason to tokenize megabytes.
 */

/** Bodies above this render unhighlighted. */
const MAX_HIGHLIGHT = 256 * 1024;

function statusColor(status: string): string {
	const n = Number(status);
	if (Number.isFinite(n) && n > 0) {
		if (n < 300) return "var(--ok)";
		if (n < 400) return "var(--info)";
		if (n < 500) return "var(--warn)";
		return "var(--err)";
	}
	return "var(--fg)";
}

/**
 * Splits a raw message into head and body at the first blank line.
 * @param {string} text
 * @returns {{ head: string, body: string | null }}
 */
export function splitMessage(text: string): {
	head: string;
	body: string | null;
} {
	const m = /\r?\n\r?\n/.exec(text);
	if (m === null) return { head: text, body: null };
	return {
		head: text.slice(0, m.index + m[0].length),
		body: text.slice(m.index + m[0].length),
	};
}

/** The request/status line: method purple, status in its semantic color. */
function startLine(line: string): ReactNode {
	const req = /^([A-Z]+) (\S+) (HTTP\/[\d.]+)\s*$/.exec(line);
	if (req !== null) {
		return (
			<>
				<span style={{ color: "var(--method)" }}>{req[1]}</span> {req[2]}{" "}
				<span style={{ color: "var(--fg-dim)" }}>{req[3]}</span>
				{"\n"}
			</>
		);
	}
	const res = /^(HTTP\/[\d.]+) (\d{3})(?: (.*))?\s*$/.exec(line);
	if (res !== null) {
		return (
			<>
				<span style={{ color: "var(--fg-dim)" }}>{res[1]}</span>{" "}
				<span style={{ color: statusColor(res[2] ?? "") }}>{res[2]}</span>
				{res[3] ? (
					<span style={{ color: "var(--fg-dim)" }}>{` ${res[3]}`}</span>
				) : null}
				{"\n"}
			</>
		);
	}
	return <>{`${line}\n`}</>;
}

/** One `Name: value` header line. */
function headerLine(line: string): ReactNode {
	const m = /^([A-Za-z0-9-]+):(.*)$/.exec(line);
	if (m === null) return <>{`${line}\n`}</>;
	return (
		<>
			<span style={{ color: "var(--info)" }}>{m[1]}</span>
			<span style={{ color: "var(--fg-dim)" }}>:</span>
			{m[2]}
			{"\n"}
		</>
	);
}

/** JSON body: keys blue, strings green, numbers amber, literals warn. */
function jsonBody(text: string): ReactNode {
	const re =
		/("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
	/** @type {ReactNode[]} */
	const out = [];
	let last = 0;
	let match = re.exec(text);
	let key = 0;
	while (match !== null) {
		if (match.index > last) out.push(text.slice(last, match.index));
		if (match[1] !== undefined) {
			if (match[2] !== undefined) {
				// a key: "name" followed by a colon
				out.push(
					<span key={key++} style={{ color: "var(--info)" }}>
						{match[1]}
					</span>,
				);
				out.push(
					<span key={key++} style={{ color: "var(--fg-dim)" }}>
						{match[2]}
					</span>,
				);
			} else {
				out.push(
					<span key={key++} style={{ color: "var(--ok)" }}>
						{match[1]}
					</span>,
				);
			}
		} else if (match[3] !== undefined) {
			out.push(
				<span key={key++} style={{ color: "var(--warn)" }}>
					{match[3]}
				</span>,
			);
		} else if (match[4] !== undefined) {
			out.push(
				<span key={key++} style={{ color: "var(--accent)" }}>
					{match[4]}
				</span>,
			);
		}
		last = match.index + match[0].length;
		match = re.exec(text);
	}
	out.push(text.slice(last));
	return <>{out}</>;
}

/** XML/HTML-ish body: tags blue, quoted attribute values green. */
function markupBody(text: string): ReactNode {
	const re =
		/(<\/?)([A-Za-z][\w:.-]*)((?:\s+[\w:.-]+(?:="[^"]*"|='[^']*'|=[^\s>]*)?)*)\s*(\/?>)/g;
	/** @type {ReactNode[]} */
	const out = [];
	let last = 0;
	let match = re.exec(text);
	let key = 0;
	while (match !== null) {
		if (match.index > last) out.push(text.slice(last, match.index));
		out.push(
			<span key={key++} style={{ color: "var(--fg-dim)" }}>
				{match[1]}
			</span>,
		);
		out.push(
			<span key={key++} style={{ color: "var(--info)" }}>
				{match[2]}
			</span>,
		);
		out.push(markupAttrs(match[3] ?? "", () => key++));
		out.push(
			<span key={key++} style={{ color: "var(--fg-dim)" }}>
				{match[4]}
			</span>,
		);
		last = match.index + match[0].length;
		match = re.exec(text);
	}
	out.push(text.slice(last));
	return <>{out}</>;
}

/** Attribute runs inside a tag: names blue, `="value"` green. */
function markupAttrs(text: string, nextKey: () => number): ReactNode {
	if (text === "") return null;
	const re = /([\w:.-]+)(="[^"]*"|='[^']*'|=[^\s>]*)?/g;
	/** @type {ReactNode[]} */
	const out = [];
	let last = 0;
	let match = re.exec(text);
	while (match !== null) {
		if (match.index > last) out.push(text.slice(last, match.index));
		out.push(
			<span key={nextKey()} style={{ color: "var(--info)" }}>
				{match[1]}
			</span>,
		);
		if (match[2] !== undefined) {
			out.push(
				<span key={nextKey()} style={{ color: "var(--ok)" }}>
					{match[2]}
				</span>,
			);
		}
		last = match.index + match[0].length;
		match = re.exec(text);
	}
	out.push(text.slice(last));
	return <>{out}</>;
}

/** Form-urlencoded body: keys blue, values green, `=`/`&` dim. */
function urlencodedBody(text: string): ReactNode {
	const re = /([^&=]+)(=)([^&]*)(&?)/g;
	/** @type {ReactNode[]} */
	const out = [];
	let last = 0;
	let match = re.exec(text);
	let key = 0;
	while (match !== null) {
		if (match.index > last) out.push(text.slice(last, match.index));
		out.push(
			<span key={key++} style={{ color: "var(--info)" }}>
				{match[1]}
			</span>,
		);
		out.push(
			<span key={key++} style={{ color: "var(--fg-dim)" }}>
				{match[2]}
			</span>,
		);
		if (match[3] !== "") {
			out.push(
				<span key={key++} style={{ color: "var(--ok)" }}>
					{match[3]}
				</span>,
			);
		}
		if (match[4] !== "") {
			out.push(
				<span key={key++} style={{ color: "var(--fg-dim)" }}>
					{match[4]}
				</span>,
			);
		}
		last = match.index + match[0].length;
		match = re.exec(text);
	}
	out.push(text.slice(last));
	return <>{out}</>;
}

/** Looks like form-urlencoded: bare key=value pairs joined by &. */
function looksUrlencoded(text: string): boolean {
	if (!/[&=]/.test(text) || text.includes("<")) return false;
	return /^[^\s=&]+=[^&]*(&[^\s=&]+=[^&]*)*$/.test(text.replace(/\r?\n$/, ""));
}

/** The body: JSON, markup, form-urlencoded when they parse, plain otherwise. */
function BodyView({ body }: { body: string }) {
	const trimmed = body.trim();
	if (
		trimmed.length > 0 &&
		trimmed.length <= MAX_HIGHLIGHT &&
		(trimmed.startsWith("{") || trimmed.startsWith("["))
	) {
		try {
			JSON.parse(trimmed);
			return <>{jsonBody(body)}</>;
		} catch {
			// not JSON after all — fall through to the next format
		}
	}
	if (
		trimmed.length > 0 &&
		trimmed.length <= MAX_HIGHLIGHT &&
		(trimmed.startsWith("<") || trimmed.startsWith("</"))
	) {
		return <>{markupBody(body)}</>;
	}
	if (
		trimmed.length > 0 &&
		trimmed.length <= MAX_HIGHLIGHT &&
		looksUrlencoded(trimmed)
	) {
		return <>{urlencodedBody(body)}</>;
	}
	return <>{body}</>;
}

/**
 * Renders a wire message with HTTP + JSON highlighting.
 * @param {object} props
 * @param {string} props.head - the head bytes (through the blank line)
 * @param {string | null} props.body - the decoded body, null = none
 * @param {boolean} [props.showEsc] - raw control-character view wins when on
 * @returns {ReactNode}
 */
export function HttpView({
	head,
	body,
	showEsc = false,
}: {
	head: string;
	body: string | null;
	showEsc?: boolean;
}) {
	if (showEsc || head.length > MAX_HIGHLIGHT) {
		return <>{escapeControl(`${head}${body ?? ""}`)}</>;
	}
	const lines = head.split("\n");
	/** @type {ReactNode[]} */
	const out = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]?.replace(/\r$/, "") ?? "";
		if (i === 0) out.push(<span key={`s${i}`}>{startLine(line)}</span>);
		else if (line !== "" || i < lines.length - 1)
			out.push(<span key={`h${i}`}>{headerLine(line)}</span>);
	}
	return (
		<>
			{out}
			{body !== null && <BodyView body={body} />}
		</>
	);
}
