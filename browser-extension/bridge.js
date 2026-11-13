// The ISOLATED bridge: takes sink reports from the page world and hands them
// to the service worker.
//
// The page cannot call chrome.* APIs, and this script cannot see the page's
// JavaScript objects — `postMessage` is the only channel between them, which is
// why the MAIN-world hook posts and this listens. Nothing here reads the page:
// it forwards what the hook already chose to report.

// a marker support (and a test) can read from the page. `documentElement` may
// not exist yet at document_start, so it is re-set once the DOM is there.
const mark = () => {
	try {
		document.documentElement.setAttribute("data-bc-bridge", "1");
	} catch {
		// about:blank and friends
	}
};
mark();
document.addEventListener("DOMContentLoaded", mark);

window.addEventListener("message", (event) => {
	// only our own shape. `event.source` is deliberately not compared to
	// `window`: the source of a MAIN-world message is not the ISOLATED world's
	// window object, and a page may post the same shape anyway — the engine
	// stores what it is told and the UI shows it for what it is.
	const data = event.data;
	if (data === null || typeof data !== "object") return;
	if (data.__burpclone_sink__ !== true) return;
	try {
		chrome.runtime.sendMessage({ type: "sink", event: data });
	} catch {
		// the worker is asleep or the extension was reloaded: drop this one
	}
});
