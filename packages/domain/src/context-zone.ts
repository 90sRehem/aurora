export type ContextZone = "smart" | "warm" | "dumb";

export type ContextView = {
	readonly tokens: number;
	readonly window: number;
	readonly percent: number;
	readonly zone: ContextZone;
};

export function contextZone(percent: number): ContextZone {
	if (percent < 40) return "smart";
	if (percent <= 70) return "warm";
	return "dumb";
}

export type UsageLike = {
	readonly input?: unknown;
	readonly output?: unknown;
	readonly cacheRead?: unknown;
	readonly cacheWrite?: unknown;
};

function numberField(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function contextFromUsage(
	usage: UsageLike | null | undefined,
	contextWindow: number | null | undefined,
): ContextView | null {
	if (usage === null || usage === undefined) return null;
	if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) {
		return null;
	}
	const tokens =
		numberField(usage.input) +
		numberField(usage.cacheRead) +
		numberField(usage.cacheWrite) +
		numberField(usage.output);
	const percent = Math.floor((tokens * 100) / contextWindow);
	return { tokens, window: contextWindow, percent, zone: contextZone(percent) };
}
