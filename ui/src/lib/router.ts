/**
 * Path-based routing for the single-page UI: each tool gets a URL of its
 * own (/repeater, /intruder, …) so tabs are bookmarkable and the back
 * button works. Hand-rolled over the History API — no router dependency.
 *
 * The Repeater owns a sub-route: /repeater/<id> names the Repeater tab
 * being viewed, so a deep link opens that tab and Back walks the strip.
 */

export type TabName =
	| "cases"
	| "history"
	| "scope"
	| "rules"
	| "intercept"
	| "repeater"
	| "wsrepeater"
	| "intruder"
	| "decoder"
	| "browser"
	| "macros"
	| "sitemap"
	| "comparer"
	| "oast";

const TABS: readonly TabName[] = [
	"cases",
	"history",
	"scope",
	"rules",
	"intercept",
	"repeater",
	"wsrepeater",
	"intruder",
	"decoder",
	"browser",
	"macros",
	"sitemap",
	"comparer",
	"oast",
];

/** The toolbar title for each tool (the human voice of the tab name). */
export const TAB_TITLES: Record<TabName, string> = {
	cases: "Cases",
	history: "History",
	intercept: "Intercept",
	repeater: "Repeater",
	wsrepeater: "WS Repeater",
	intruder: "Intruder",
	decoder: "Decoder",
	rules: "Match & Replace",
	macros: "Macros",
	comparer: "Comparer",
	sitemap: "Sitemap",
	oast: "OAST",
	browser: "Browser",
	scope: "Scope",
};

export interface Route {
	tab: TabName;
	/** The Repeater tab id for /repeater/<id>; null on plain /repeater and
	 * on every other tool's path. */
	repeaterId: number | null;
}

/** Parses a pathname into a route. Unknown tools fall back to history; a
 * numeric second segment (negative for flow-less Repeater tabs) is only
 * meaningful for /repeater. */
export function readRoute(pathname: string): Route {
	const segments = pathname.replace(/^\/+|\/+$/g, "").split("/");
	const name = segments[0] ?? "";
	if (
		name === "repeater" &&
		segments[1] !== undefined &&
		/^-?\d+$/.test(segments[1])
	) {
		return { tab: "repeater", repeaterId: Number(segments[1]) };
	}
	const tab = (TABS as readonly string[]).includes(name)
		? (name as TabName)
		: "history";
	return { tab, repeaterId: null };
}

/** The URL a route renders at: /repeater/<id> or the bare tool path. */
export function routeUrl(route: Route): string {
	return route.tab === "repeater" && route.repeaterId !== null
		? `/repeater/${route.repeaterId}`
		: `/${route.tab}`;
}

/** Whether two routes describe the same URL (tools other than repeater
 * ignore the id field entirely). */
export function sameRoute(a: Route, b: Route): boolean {
	return (
		a.tab === b.tab && (a.tab !== "repeater" || a.repeaterId === b.repeaterId)
	);
}

/** Adds a history entry for the route unless the URL already shows it. */
export function pushRoute(route: Route): void {
	if (!sameRoute(readRoute(window.location.pathname), route)) {
		window.history.pushState({ tab: route.tab }, "", routeUrl(route));
	}
}

/** Rewrites the current entry instead of adding one — used to normalize a
 * bare /repeater (or a stale id) to the tab actually being viewed. */
export function replaceRoute(route: Route): void {
	if (!sameRoute(readRoute(window.location.pathname), route)) {
		window.history.replaceState({ tab: route.tab }, "", routeUrl(route));
	}
}

/** Registers the back/forward handler; returns the cleanup function. */
export function onPop(cb: (route: Route) => void): () => void {
	const handler = () => cb(readRoute(window.location.pathname));
	window.addEventListener("popstate", handler);
	return () => window.removeEventListener("popstate", handler);
}
