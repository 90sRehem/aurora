export type AgentState =
	| "working"
	| "silent"
	| "needs_input"
	| "done"
	| "idle"
	| "errored"
	| "limit_reached";

export type AgentTurnSnapshot = {
	readonly status: string;
	readonly lastActivityAt?: string | null;
	readonly errorReason?: string | null;
};

export type AgentStateInput = {
	readonly closed?: boolean;
	readonly status?: "open" | "closed";
	readonly pendingApprovals?: number;
	readonly activeTurn?: AgentTurnSnapshot | null;
	readonly settled?: boolean;
	readonly lastFinishedTurn?: AgentTurnSnapshot | null;
	readonly now?: string | number | Date;
	readonly silentAfterSeconds?: number;
};

const ERROR_REASONS: ReadonlySet<string> = new Set([
	"executor_lost",
	"provider_failed",
	"provider_not_configured",
	"provider_auth_expired",
	"daemon_restart",
	"approval_delivery_failed",
	"worktree_lost",
]);

function epochOf(value: string | number | Date | undefined): number {
	if (value instanceof Date) {
		return value.getTime();
	}
	if (typeof value === "number") {
		return value;
	}
	if (typeof value === "string") {
		const parsed = Date.parse(value);
		return Number.isFinite(parsed) ? parsed : Date.now();
	}
	return Date.now();
}

export function deriveAgentState(input: AgentStateInput): AgentState {
	const closed = input.closed === true || input.status === "closed";
	if (closed) {
		return "idle";
	}
	if ((input.pendingApprovals ?? 0) > 0) {
		return "needs_input";
	}
	const active = input.activeTurn ?? null;
	if (
		active !== null &&
		(active.status === "queued" ||
			active.status === "running" ||
			active.status === "recovering")
	) {
		const nowMs = epochOf(input.now);
		const lastMs =
			active.lastActivityAt === null || active.lastActivityAt === undefined
				? nowMs
				: epochOf(active.lastActivityAt);
		const thresholdMs = (input.silentAfterSeconds ?? 120) * 1000;
		return nowMs - lastMs < thresholdMs ? "working" : "silent";
	}
	if (input.settled === true) {
		return "idle";
	}
	const last = input.lastFinishedTurn ?? null;
	if (last !== null) {
		if (last.status === "confirmed") {
			return "done";
		}
		if (
			(last.status === "interrupted" || last.status === "refused") &&
			last.errorReason !== null &&
			last.errorReason !== undefined &&
			ERROR_REASONS.has(last.errorReason)
		) {
			return "errored";
		}
	}
	return "idle";
}

export function agentStateGlyph(state: AgentState): string {
	switch (state) {
		case "working":
			return "●";
		case "silent":
			return "◌";
		case "needs_input":
			return "✋";
		case "errored":
			return "✗";
		case "done":
			return "✓";
		default:
			return "○";
	}
}
