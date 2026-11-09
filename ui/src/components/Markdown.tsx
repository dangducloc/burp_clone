import DOMPurify from "dompurify";
import { marked } from "marked";
import { useEffect, useRef } from "react";

// GitHub-flavored markdown; single newlines stay soft (model prose reads
// better that way than hard-wrapped paragraphs).
marked.setOptions({ gfm: true });

/**
 * Model output is untrusted: marked parses, DOMPurify strips every
 * non-textual vector (scripts, event handlers, javascript: URLs), and all
 * remaining links are forced to open in a new tab without opener access.
 * The component never renders raw model HTML.
 */
let hookInstalled = false;
function installLinkHook() {
	if (hookInstalled) return;
	hookInstalled = true;
	DOMPurify.addHook("afterSanitizeAttributes", (node) => {
		if (node.tagName === "A") {
			node.setAttribute("target", "_blank");
			node.setAttribute("rel", "noopener noreferrer");
		}
	});
}

/** Static, repo-owned copy icon injected into decorated code blocks. */
const COPY_SVG =
	'<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 5.5h7v7h-7zM3.5 10.5v-7h7"/></svg>';

export function Markdown({ text }: { text: string }) {
	const ref = useRef<HTMLDivElement>(null);
	const html = DOMPurify.sanitize(marked.parse(text, { async: false }));
	installLinkHook();

	// Decorate fenced code blocks with a hover Copy button. React owns the
	// innerHTML; this runs after every content change and only appends our
	// own static elements. It must re-run exactly when the html changes —
	// that is the decoration trigger, hence the html dep below.
	// biome-ignore lint/correctness/useExhaustiveDependencies: the html dep IS the trigger
	useEffect(() => {
		const root = ref.current;
		if (root === null) return;
		for (const pre of root.querySelectorAll("pre")) {
			if (pre.querySelector(".chat-code-copy") !== null) continue;
			const btn = document.createElement("button");
			btn.type = "button";
			btn.className = "icon-btn chat-code-copy";
			btn.setAttribute("aria-label", "Copy code");
			btn.title = "Copy code";
			btn.innerHTML = COPY_SVG;
			btn.addEventListener("click", () => {
				const code = pre.querySelector("code")?.textContent ?? "";
				void navigator.clipboard
					.writeText(code)
					.then(() => {
						btn.title = "Copied";
						setTimeout(() => {
							btn.title = "Copy code";
						}, 1200);
					})
					.catch(() => {
						btn.title = "Copy failed";
					});
			});
			pre.appendChild(btn);
		}
	}, [html]);

	return (
		<div
			ref={ref}
			className="chat-md"
			// biome-ignore lint/security/noDangerouslySetInnerHtml: model output, marked-parsed + DOMPurify-sanitized
			dangerouslySetInnerHTML={{ __html: html }}
		/>
	);
}
