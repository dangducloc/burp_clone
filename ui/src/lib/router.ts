/**
 * Path-based routing for the single-page UI: each tool gets a URL of its
 * own (/repeater, /intruder, …) so tabs are bookmarkable and the back
 * button works. Hand-rolled over the History API — no router dependency.
 */

export type TabName =
	| "history"
	| "scope"
	| "rules"
	| "intercept"
	| "repeater"
	| "intruder"
	| "scanner"
	| "decoder"
	| "browser"
	| "macros"
	| "sitemap"
	| "comparer"
	| "oast"
	| "chat"
	| "agent";

const TABS: readonly TabName[] = [
	"history",
	"scope",
	"rules",
	"intercept",
	"repeater",
	"intruder",
	"scanner",
	"decoder",
	"browser",
	"macros",
	"sitemap",
	"comparer",
	"oast",
	"chat",
	"agent",
];

/** The tab a pathname points at; unknown paths fall back to history. */
export function readTab(pathname: string): TabName {
	const name = pathname.replace(/^\/+|\/+$/g, "") || "history";
	return (TABS as readonly string[]).includes(name)
		? (name as TabName)
		: "history";
}

/** Updates the URL to the tab without reloading (History API). */
export function pushTab(tab: TabName): void {
	if (readTab(window.location.pathname) !== tab) {
		window.history.pushState({ tab }, "", `/${tab}`);
	}
}

/** Registers the back/forward handler; returns the cleanup function. */
export function onPop(cb: (tab: TabName) => void): () => void {
	const handler = () => cb(readTab(window.location.pathname));
	window.addEventListener("popstate", handler);
	return () => window.removeEventListener("popstate", handler);
}
