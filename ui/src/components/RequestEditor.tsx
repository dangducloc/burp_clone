import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { requestLines } from "../lib/tokenize";
import { CodeView } from "./CodeView";

/**
 * The editable request editor: a transparent textarea stacked over the code
 * view of the same text. Both layers share font, padding and wrapping so the
 * glyphs stay aligned; the textarea is the only layer with real scrollbars
 * and its scroll position is mirrored onto the render layer.
 */
export function RequestEditor({
	value,
	onChange,
}: {
	value: string;
	onChange: (v: string) => void;
}) {
	const taRef = useRef<HTMLTextAreaElement | null>(null);
	const renderRef = useRef<HTMLDivElement | null>(null);
	const [sbw, setSbw] = useState(0);

	// the textarea's scrollbar eats layout width — the render layer has to
	// give up the same space or the two layers wrap at different columns
	const measure = useCallback(() => {
		const ta = taRef.current;
		if (ta === null) return;
		const width = ta.offsetWidth - ta.clientWidth;
		setSbw((prev) => (prev === width ? prev : width));
	}, []);

	useLayoutEffect(() => {
		measure();
	});

	useEffect(() => {
		const ta = taRef.current;
		if (ta === null) return;
		const ro = new ResizeObserver(measure);
		ro.observe(ta);
		return () => {
			ro.disconnect();
		};
	}, [measure]);

	const sync = useCallback(() => {
		const ta = taRef.current;
		const render = renderRef.current;
		if (ta === null || render === null) return;
		render.scrollTop = ta.scrollTop;
		render.scrollLeft = ta.scrollLeft;
	}, []);

	const lines = useMemo(() => requestLines(value), [value]);

	return (
		<div className="rep-editor">
			<div
				className="rep-editor-render"
				ref={renderRef}
				aria-hidden="true"
				style={{ right: sbw }}
			>
				<CodeView lines={lines} />
			</div>
			<textarea
				ref={taRef}
				className="rep-editor-input"
				value={value}
				spellCheck={false}
				aria-label="raw request"
				onChange={(e) => onChange(e.target.value)}
				onScroll={sync}
			/>
		</div>
	);
}
