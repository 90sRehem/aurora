const suspendedCounts = new WeakMap<object, number>();

export function suspendShellSignals(processRef: object): () => void {
	suspendedCounts.set(processRef, (suspendedCounts.get(processRef) ?? 0) + 1);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		const remaining = (suspendedCounts.get(processRef) ?? 1) - 1;
		if (remaining <= 0) {
			suspendedCounts.delete(processRef);
		} else {
			suspendedCounts.set(processRef, remaining);
		}
	};
}

export function shellSignalsSuspended(processRef: object): boolean {
	return (suspendedCounts.get(processRef) ?? 0) > 0;
}
