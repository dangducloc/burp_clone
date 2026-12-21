import type { CaseBundle } from "../lib/types";

type MetaKey = "title" | "summary" | "remediation";

/**
 * Title + free-text metadata of one case (extracted from CasesTab in Stage 5
 * to keep the file under the 400-line rule). Local edit, commit on blur.
 */
export function CaseMetaFields({
	bundle,
	edit,
	patch,
}: {
	bundle: CaseBundle;
	edit: (key: MetaKey, v: string) => void;
	patch: (next: Partial<CaseBundle["investigation"]>) => void;
}) {
	return (
		<>
			<input
				value={bundle.investigation.title}
				onChange={(e) => edit("title", e.target.value)}
				onBlur={(e) => patch({ title: e.target.value })}
			/>
			<textarea
				rows={2}
				placeholder="summary"
				value={bundle.investigation.summary}
				onChange={(e) => edit("summary", e.target.value)}
				onBlur={() => patch({ summary: bundle.investigation.summary })}
			/>
			<textarea
				rows={2}
				placeholder="remediation"
				value={bundle.investigation.remediation}
				onChange={(e) => edit("remediation", e.target.value)}
				onBlur={() => patch({ remediation: bundle.investigation.remediation })}
			/>
		</>
	);
}
