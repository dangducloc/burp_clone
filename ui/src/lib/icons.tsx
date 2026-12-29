/**
 * Thin-stroke inline SVG icons (viewBox 0 0 16 16, round caps) — no emoji.
 * Size defaults to 15px in nav items and 13px inside buttons.
 */

const PATHS = {
	history: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM8 5v3.2l2 1.3",
	intercept:
		"M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM8 1v3M8 12v3M1 8h3M12 8h3",
	repeater:
		"M3 7V6a2 2 0 0 1 2-2h7M10 2l2 2-2 2M13 9v1a2 2 0 0 1-2 2H4M6 14l-2-2 2-2",
	wsrepeater: "M1.5 8h3M11.5 8h3M4.5 5h7v6h-7zM6.5 8h.01M9.5 8h.01",
	intruder: "M9 1.5L3.5 9H8l-1 5.5L12.5 7H8z",
	decoder: "M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5",
	replace: "M2 5h10M9.5 2.5L12 5 9.5 7.5M14 11H4M6.5 8.5L4 11l2.5 2.5",
	macros: "M4 3l8 5-8 5z",
	comparer: "M2.5 3h4.5v10H2.5zM9 3h4.5v10H9z",
	sitemap: "M6 2h4v3H6zM1.5 11h4v3h-4zM10.5 11h4v3h-4zM8 5v3M3.5 11V8h9v3",
	browser:
		"M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2zM2 8h12M8 2c2 2 2 10 0 12M8 2c-2 2-2 10 0 12",
	scope:
		"M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2zM8 5a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM8 7.4a.6.6 0 1 0 0 1.2.6.6 0 0 0 0-1.2z",
	save: "M8 2v7M5 6.5L8 9.5l3-3M2.5 11v1.5a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1V11",
	load: "M8 10V3M5 5.5L8 2.5l3 3M2.5 11v1.5a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1V11",
	sun: "M8 5.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6zM8 1.5v1.3M8 13.2v1.3M1.5 8h1.3M13.2 8h1.3M3.4 3.4l.9.9M11.7 11.7l.9.9M3.4 12.6l.9-.9M11.7 4.3l.9-.9",
	moon: "M13 9.3A5.5 5.5 0 1 1 6.7 3a4.3 4.3 0 0 0 6.3 6.3z",
	plus: "M8 3v10M3 8h10",
	minus: "M3 8h10",
	x: "M4 4l8 8M12 4l-8 8",
	play: "M4.5 3l8 5-8 5z",
	alert: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM8 5v3.5M8 10.8v.4",
	info: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM8 7.2v3.4M8 5v.3",
	chevronDown: "M4 6l4 4 4-4",
	chevronLeft: "M10 4L6 8l4 4",
	chevronRight: "M6 4l4 4-4 4",
	chevronsUpDown: "M5 6.2L8 3.2l3 3M5 9.8l3 3 3-3",
	file: "M4.5 1.5h4l3 3v10h-7zM8.5 1.5v3h3M6.5 8h3.5M6.5 10.5h3.5",
	sidebar: "M2.5 3h11v10h-11zM6 3v10",
	chat: "M2.5 3.5h11v7.5H7.5L4.5 14v-3h-2zM5 6.5h6M5 8.5h4",
	gauge: "M2.5 11A5.5 5.5 0 1 1 13.5 11M8 11l2.6-3.4",
	arrowUp: "M8 13V3.5M4.5 7L8 3.5 11.5 7",
	stop: "M5.5 5.5h5v5h-5z",
	copy: "M5.5 5.5h7v7h-7zM3.5 10.5v-7h7",
	lock: "M4 7.5h8V13H4zM5.5 7.5V5a2.5 2.5 0 0 1 5 0v2.5M8 9.5v1.5",
	unlock: "M4 7.5h8V13H4zM5.5 7.5V5a2.5 2.5 0 0 1 4.9-.8M8 9.5v1.5",
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({
	name,
	size = 15,
	className,
}: {
	name: IconName;
	size?: number;
	className?: string;
}) {
	return (
		<svg
			viewBox="0 0 16 16"
			width={size}
			height={size}
			fill="none"
			stroke="currentColor"
			strokeWidth={1.35}
			strokeLinecap="round"
			strokeLinejoin="round"
			className={className}
			aria-hidden="true"
			focusable="false"
			style={{ flex: "0 0 auto" }}
		>
			<path d={PATHS[name]} />
		</svg>
	);
}
