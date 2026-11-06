/**
 * Rendered preview for a stored response (Burp's "Render" view).
 *
 * The preview is prepared by the engine (`/v1/flows/:id/render`): it decodes
 * the body, injects a `<base>` so relative subresources resolve against the
 * target's origin, drops the document's own CSP meta and serves the result
 * with a CSP that keeps it inert — no scripts, opaque origin, no forms, no
 * top navigation.
 *
 * The frame adds its own sandbox attribute on top, so there are two
 * independent barriers between the target's markup and the UI. Everything a
 * response contains is attacker-controlled.
 */

/** The engine URL that serves the prepared preview of a flow side. */
export function renderUrl(id: number, side: "req" | "res"): string {
	return `/v1/flows/${id}/render?side=${side}`;
}

/**
 * The sandboxed preview frame.
 * @param {object} props
 * @param {string} props.src - the engine preview URL
 * @returns {ReactNode}
 */
export function HtmlFrame({ src }: { src: string }) {
	return (
		<iframe
			title="rendered response preview"
			src={src}
			sandbox=""
			referrerPolicy="no-referrer"
			style={{
				flex: 1,
				border: "none",
				background: "#ffffff",
				width: "100%",
				minHeight: 0,
			}}
		/>
	);
}
