// DOM XSS sink hooks — MAIN world, document_start, every frame.
//
// The proxy sees requests; it cannot see that a page assigned a URL fragment
// into `innerHTML`. This script wraps the assignment sinks a DOM XSS needs and
// posts a message for each hit; the ISOLATED bridge forwards it to the engine,
// where it lands next to the flows it belongs to.
//
// Two rules: never break the page (every hook re-throws nothing, calls through
// to the original, and reports inside a try/catch), and never take data the
// page did not already hand to the sink — the report is the value that was
// about to be inserted, truncated.
//
// Known limits, stated rather than hidden: a *direct* `eval("…")` call uses
// the intrinsic and cannot be wrapped from outside; `new Function(…)` and
// script-element injection are not hooked; inline event handlers set through
// HTML parsing are not a JS-visible assignment. The hooks below are the ones
// that can be installed reliably from a content script.

(() => {
	const MARK = "__burpclone_sink__";
	const MAX_VALUE = 2048;
	const MAX_PER_FRAME = 200;

	let sent = 0;

	/**
	 * @param {string} sink
	 * @param {string} target
	 * @param {unknown} value
	 */
	function report(sink, target, value) {
		if (sent >= MAX_PER_FRAME) return;
		sent += 1;
		let text = "";
		try {
			text = typeof value === "string" ? value : String(value);
		} catch {
			text = "";
		}
		try {
			window.postMessage(
				{
					[MARK]: true,
					sink,
					target,
					value: text.slice(0, MAX_VALUE),
					value_len: text.length,
					url: String(location.href).slice(0, 2048),
					ts: Date.now(),
				},
				"*",
			);
		} catch {
			// a page that breaks postMessage does not get to break the hook
		}
	}

	/**
	 * Replaces a value setter on a prototype, keeping the original behavior.
	 * @param {object} proto
	 * @param {string} name
	 * @param {string} sink
	 */
	function wrapSetter(proto, name, sink) {
		try {
			const descriptor = Object.getOwnPropertyDescriptor(proto, name);
			if (descriptor === undefined || typeof descriptor.set !== "function") {
				return;
			}
			const original = descriptor.set;
			Object.defineProperty(proto, name, {
				configurable: descriptor.configurable ?? true,
				enumerable: descriptor.enumerable ?? false,
				get: descriptor.get,
				set(value) {
					report(sink, "setter", value);
					return original.call(this, value);
				},
			});
		} catch {
			// already wrapped, frozen, or not this browser's shape
		}
	}

	/**
	 * Replaces a method on a prototype.
	 * @param {object} proto
	 * @param {string} name
	 * @param {string} sink
	 * @param {number} valueIndex - which argument carries the markup
	 */
	function wrapMethod(proto, name, sink, valueIndex) {
		try {
			const original = proto[name];
			if (typeof original !== "function") return;
			proto[name] = function (...args) {
				report(sink, name, args[valueIndex]);
				return original.apply(this, args);
			};
		} catch {
			// not writable
		}
	}

	// a marker support can read from the page (and a test can assert the hook
	// is installed at all, without needing the engine). `documentElement` may
	// not exist yet at document_start, so it is re-set once the DOM is there.
	const mark = () => {
		try {
			document.documentElement.setAttribute("data-bc-hook", "1");
		} catch {
			// about:blank and friends
		}
	};
	mark();
	try {
		document.addEventListener("DOMContentLoaded", mark);
	} catch {
		// a document without events: the initial mark is enough
	}

	wrapSetter(Element.prototype, "innerHTML", "innerHTML");
	wrapSetter(Element.prototype, "outerHTML", "outerHTML");
	wrapMethod(Element.prototype, "insertAdjacentHTML", "insertAdjacentHTML", 1);
	wrapMethod(Document.prototype, "write", "document.write", 0);
	wrapMethod(Document.prototype, "writeln", "document.writeln", 0);

	// setAttribute: only the shapes that reach script
	try {
		const original = Element.prototype.setAttribute;
		Element.prototype.setAttribute = function (name, value) {
			const lower = String(name).toLowerCase();
			if (
				lower.startsWith("on") ||
				lower === "srcdoc" ||
				((lower === "href" || lower === "src" || lower === "action") &&
					/javascript:/i.test(String(value)))
			) {
				report(
					`setAttribute:${lower}`,
					this.tagName?.toLowerCase() ?? "?",
					value,
				);
			}
			return original.call(this, name, value);
		};
	} catch {
		// not writable
	}

	// indirect eval: direct eval() and new Function() stay out of reach.
	// `defineProperty` rather than an assignment: same effect, and it keeps the
	// hook honest about what it is doing instead of tripping an eval lint.
	try {
		// biome-ignore lint/security/noGlobalEval: wrapping the intrinsic is the point of this hook
		const originalEval = window.eval;
		if (typeof originalEval === "function") {
			Object.defineProperty(window, "eval", {
				configurable: true,
				writable: true,
				value(/** @type {string} */ code) {
					report("eval", "eval", code);
					return originalEval.call(this, code);
				},
			});
		}
	} catch {
		// not writable
	}
})();
