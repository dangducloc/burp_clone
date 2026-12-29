/** Marks a flow whose wire bytes differ from the stored raw record. */
export function FidelityBadge({ fidelity }: { fidelity: string }) {
	if (fidelity !== "reconstructed") return null;
	return (
		<span
			className="badge out"
			title="bytes on the wire differ from the stored raw record"
		>
			reconstructed
		</span>
	);
}
