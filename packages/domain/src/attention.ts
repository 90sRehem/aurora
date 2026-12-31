export type AttentionSession = {
	readonly id: string;
	readonly agentState: string;
	readonly lastActiveAt: string;
	readonly settled?: boolean;
};

function rankOf(state: string): number | null {
	if (state === "needs_input") return 0;
	if (state === "errored") return 1;
	return null;
}

export function nextAttention<T extends AttentionSession>(
	sessions: readonly T[],
	activeId: string | null,
): T | null {
	const candidates = sessions
		.filter((session) => session.settled !== true && rankOf(session.agentState) !== null)
		.toSorted((left, right) => {
			const rankDiff = (rankOf(left.agentState) ?? 2) - (rankOf(right.agentState) ?? 2);
			if (rankDiff !== 0) return rankDiff;
			if (left.lastActiveAt !== right.lastActiveAt) {
				return left.lastActiveAt < right.lastActiveAt ? -1 : 1;
			}
			return left.id.localeCompare(right.id);
		});
	if (candidates.length === 0) return null;
	if (activeId === null) return candidates[0] ?? null;
	const index = candidates.findIndex((session) => session.id === activeId);
	if (index === -1) return candidates[0] ?? null;
	return candidates[(index + 1) % candidates.length] ?? null;
}
