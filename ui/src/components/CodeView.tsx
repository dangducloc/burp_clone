import type { CodeLine } from "../lib/tokenize";

/**
 * The code view: one row per line, a fixed gutter with the line number and
 * the tokenized content. Every token becomes a text node — the body is
 * untrusted target data and must never reach innerHTML.
 */
export function CodeView({ lines }: { lines: CodeLine[] }) {
	let rowKey = 0;
	return (
		<div className="rep-code">
			{lines.map((line) => {
				rowKey += 1;
				let tokenKey = 0;
				return (
					<div className="rep-code-row" key={rowKey}>
						<span className="rep-code-num" aria-hidden="true">
							{rowKey}
						</span>
						<span className="rep-code-text">
							{line.tokens.map((token) => {
								tokenKey += 1;
								return (
									<span
										key={tokenKey}
										className={
											token.kind === "plain" ? undefined : `tk-${token.kind}`
										}
									>
										{token.text}
									</span>
								);
							})}
							{line.crlf === true && (
								<span className="tk-dim rep-code-crlf">{"\\r\\n"}</span>
							)}
						</span>
					</div>
				);
			})}
		</div>
	);
}
