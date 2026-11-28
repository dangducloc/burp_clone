import DOMPurify from "dompurify";
import { marked } from "marked";
import { useEffect, useRef } from "react";

// The Chat panel was removed with the assistant (ADR-23), but this renderer
// stays: it is the proof for the M11 gate-C property that model output can
// never fetch anything (docs/demos/m11-write-verify.mjs part C renders a
// poison payload through this exact component and checks that the beacon
// server receives nothing). Do not delete it without that demo.

// GitHub-flavored markdown; single newlines stay soft (model prose reads
// better that way than hard-wrapped paragraphs).
marked.setOptions({ gfm: true });

/**
 * Model output is untrusted: marked parses, DOMPurify strips every
 * non-textual vector (scripts, event handlers, javascript: URLs), and the
 * exfiltration channels are closed outright (M11, Gate C): remote images
 * (an <img> fetches its src the moment it renders — a beacon by
 * construction), svg/math (an <image> fetches too), and link targets
 * (an <a href> can carry stolen data in its URL; the visible text stays,
 * the clickable target goes). The component never renders raw model HTML.
 */
let hookInstalled = false;
/** Elements that fetch, embed, or invite interaction — model output never
 * needs them, and each is an exfiltration or clickjacking channel. */
const NO_EMBED_TAGS = new Set([
	"img",
	"picture",
	"source",
	"svg",
	"math",
	"video",
	"audio",
	"track",
	"iframe",
	"frame",
	"frameset",
	"object",
	"embed",
	"portal",
	"canvas",
	"form",
	"input",
	"button",
	"select",
	"textarea",
	"option",
	"datalist",
]);

function installSanitizerHooks() {
	if (hookInstalled) return;
	hookInstalled = true;
	// images and embeddable fetch primitives: gone, alt text included —
	// the exported markdown keeps the original source for the record
	DOMPurify.addHook("uponSanitizeElement", (node, data) => {
		// DOMPurify types the hook node as a plain Node; removal is an
		// Element operation
		if (NO_EMBED_TAGS.has(data.tagName)) (node as Element).remove();
	});
	DOMPurify.addHook("afterSanitizeAttributes", (node) => {
		if (node.tagName === "A") {
			// text stays, target goes — no click-through to model-authored URLs
			node.removeAttribute("href");
			node.removeAttribute("target");
			node.removeAttribute("rel");
			node.setAttribute("title", "links from model output are not clickable");
		}
	});
}

/** Static, repo-owned copy icon injected into decorated code blocks. */
const COPY_SVG =
	'<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 5.5h7v7h-7zM3.5 10.5v-7h7"/></svg>';

export function Markdown({ text }: { text: string }) {
	const ref = useRef<HTMLDivElement>(null);
	const html = DOMPurify.sanitize(marked.parse(text, { async: false }));
	installSanitizerHooks();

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
