import { Fragment } from "react";

/**
 * Sitemap result card: renders a grouped-by-host sitemap as native
 * <details> cards. The engine's get_sitemap tool returns rows grouped by
 * host, but the UI only ever sees the assistant's markdown answer — so
 * hosts are parsed back out of bold headings (`**host** (note)`) followed
 * by list items. Anything unparseable falls back to plain markdown
 * rendering (the caller checks for null).
 */

export interface SitemapRow {
	method: string;
	path: string;
	tag: string | null;
	warn: boolean;
}

export interface SitemapHostGroup {
	host: string;
	note: string;
	rows: SitemapRow[];
}

/** Hosts that get collapsed by default — noise (Google, CDNs, WAFs). */
const NOISY_HOST =
	/google|gstatic|googleapis|cdn|waf|awswaf|cloudfront|akamai|cloudflare|akamaiedge/i;

/** Tags that mark an interesting/suspicious finding (warn styling). */
const WARN_TAG =
	/traversal|probe|inject|xss|sqli|suspicious|attack|interesting/i;

/**
 * `**host** (note)` / `**host (note)**` — a hostname (or IPv4) in bold,
 * with an optional note inside or right after the bold span.
 */
const HOST_HEADING =
	/^\s*(?:[-*]|\d+[.)])?\s*\*\*`?((?:[a-z0-9_.-]+\.)+[a-z]{2,}|(?:\d{1,3}\.){3}\d{1,3})(?:\s*\(([^)]*)\))?`?\*\*\s*(.*)$/i;
/** `- GET /path — tag` / `1. \`POST /api/login\` (200)` list items. */
const ROW_ITEM =
	/^\s*(?:[-*]|\d+[.)])\s+`?([A-Za-z]{3,7})`?\s+`?([^\s`]+)`?\s*(.*)$/;

const METHODS = new Set([
	"GET",
	"POST",
	"PUT",
	"DELETE",
	"PATCH",
	"HEAD",
	"OPTIONS",
]);

/**
 * Parses the host list out of an assistant answer.
 * @returns null when the text does not contain a recognizable host list
 *   (fewer than 2 hosts), so the caller can fall back to markdown.
 */
export function parseSitemapFromMarkdown(
	text: string,
): { hosts: SitemapHostGroup[]; rest: string } | null {
	const lines = text.split("\n");
	const hosts: SitemapHostGroup[] = [];
	const consumed = new Set<number>();
	let current: SitemapHostGroup | null = null;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const heading = HOST_HEADING.exec(line);
		if (heading !== null) {
			// note lives inside the bold span ("**host (local)**") when given,
			// else right after it ("**host** (test bank app)")
			const inner = heading[2]?.trim() ?? "";
			const outer = cleanNote(heading[3] ?? "");
			current = {
				host: heading[1],
				note: inner !== "" ? inner : outer,
				rows: [],
			};
			hosts.push(current);
			consumed.add(i);
			continue;
		}
		if (current === null) continue;
		const row = ROW_ITEM.exec(line);
		if (row === null) continue;
		const method = row[1].toUpperCase();
		if (!METHODS.has(method)) continue;
		if (!row[2].startsWith("/")) continue;
		const tag = cleanNote(row[3]);
		current.rows.push({
			method,
			path: row[2],
			tag: tag === "" ? null : tag,
			warn: WARN_TAG.test(tag),
		});
		consumed.add(i);
	}

	const useful = hosts.filter((h) => h.rows.length > 0);
	if (useful.length < 2) return null;
	const rest = lines
		.filter((_, i) => !consumed.has(i))
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return { hosts: useful, rest };
}

/** Strips wrapper punctuation from a parenthesized/dashed note. */
function cleanNote(raw: string): string {
	return raw
		.replace(/^[\s(:—–-]+/, "")
		.replace(/[\s):—–-]+$/, "")
		.trim();
}

/**
 * The host cards. The first two non-noisy hosts start open; Google/CDN/WAF
 * hosts stay collapsed so the answer opens on the interesting traffic.
 */
export function SitemapCard({ hosts }: { hosts: SitemapHostGroup[] }) {
	let opened = 0;
	return (
		<div className="chat-sitemap">
			{hosts.map((h) => {
				const open = !NOISY_HOST.test(h.host) && opened++ < 2;
				return (
					<details key={h.host} className="chat-site-host" open={open}>
						<summary>
							<span className="chat-site-chev" aria-hidden="true">
								▸
							</span>
							<span className="chat-site-hostname">{h.host}</span>
							{h.note !== "" && (
								<span className="chat-site-note">{h.note}</span>
							)}
							<span className="rep-spacer" />
							<span className="chat-site-count">{h.rows.length}</span>
						</summary>
						<div className="chat-site-rows">
							{h.rows.map((r, i) => (
								// biome-ignore lint/suspicious/noArrayIndexKey: sitemap rows can legitimately repeat, rows never reorder
								<Fragment key={`${r.method}-${r.path}-${i}`}>
									<span
										className={`chat-site-method ${r.method.toLowerCase()}`}
									>
										{r.method}
									</span>
									<span className="chat-site-path">{r.path}</span>
									{r.tag !== null ? (
										<span
											className={
												r.warn ? "chat-site-tag is-warn" : "chat-site-tag"
											}
										>
											{r.tag}
										</span>
									) : (
										<span className="chat-site-tag" />
									)}
								</Fragment>
							))}
						</div>
					</details>
				);
			})}
		</div>
	);
}
