export type PaletteItemLike = {
	readonly label: string;
};

type MatchResult = {
	readonly wordStarts: number;
	readonly consecutive: number;
	readonly span: number;
	readonly matched: boolean;
};

type BestMatch = {
	readonly wordStarts: number;
	readonly consecutive: number;
	readonly gap: number;
} | null;

function isWordBoundary(text: string, index: number): boolean {
	if (index === 0) return true;
	const previous = text[index - 1] ?? "";
	return (
		previous === "/" ||
		previous === "_" ||
		previous === "." ||
		previous === "-" ||
		previous === "(" ||
		previous === "[" ||
		/\s/.test(previous)
	);
}

function normalize(text: string): string {
	return text.toLocaleLowerCase();
}

function betterBest(left: BestMatch, right: BestMatch): BestMatch {
	if (left === null) return right;
	if (right === null) return left;
	if (left.wordStarts !== right.wordStarts) {
		return left.wordStarts > right.wordStarts ? left : right;
	}
	if (left.consecutive !== right.consecutive) {
		return left.consecutive > right.consecutive ? left : right;
	}
	return left.gap <= right.gap ? left : right;
}

function scoreSubsequence(text: string, query: string): MatchResult {
	const haystack = normalize(text);
	const needle = normalize(query);
	const needleChars = Array.from(needle);
	if (needleChars.length === 0) {
		return { wordStarts: 0, consecutive: 0, span: 0, matched: true };
	}
	const positionsByChar = new Map<string, number[]>();
	for (const character of new Set(needleChars)) {
		const positions: number[] = [];
		for (let index = 0; index < haystack.length; index += 1) {
			if (haystack[index] === character) positions.push(index);
		}
		positionsByChar.set(character, positions);
	}
	const memo = new Map<string, BestMatch>();
	function best(queryIndex: number, previous: number): BestMatch {
		if (queryIndex >= needleChars.length) {
			return { wordStarts: 0, consecutive: 0, gap: 0 };
		}
		const key = `${queryIndex}:${previous}`;
		if (memo.has(key)) {
			return memo.get(key) ?? null;
		}
		const character = needleChars[queryIndex] ?? "";
		const positions = positionsByChar.get(character) ?? [];
		let result: BestMatch = null;
		for (const position of positions) {
			if (position <= previous) continue;
			const suffix = best(queryIndex + 1, position);
			if (suffix === null) continue;
			const wordStarts = suffix.wordStarts + (isWordBoundary(haystack, position) ? 1 : 0);
			const consecutive = suffix.consecutive + (position === previous + 1 ? 1 : 0);
			const gap = suffix.gap + (queryIndex === 0 ? 0 : Math.max(0, position - previous - 1));
			result = betterBest(result, { wordStarts, consecutive, gap });
			if (
				result !== null &&
				positions[positions.length - 1] !== undefined &&
				position === positions[positions.length - 1] &&
				result.consecutive === needleChars.length - 1
			) {
				break;
			}
		}
		memo.set(key, result);
		return result;
	}
	const chosen = best(0, -1);
	if (chosen === null) {
		return { wordStarts: 0, consecutive: 0, span: Number.MAX_SAFE_INTEGER, matched: false };
	}
	return {
		wordStarts: chosen.wordStarts,
		consecutive: chosen.consecutive,
		span: chosen.gap + needleChars.length - 1,
		matched: true,
	};
}

export function fuzzyScore(label: string, query: string): number | null {
	if (query === "") return 0;
	const result = scoreSubsequence(label, query);
	if (!result.matched) return null;
	return result.wordStarts * 1_000_000 + result.consecutive * 10_000 - result.span * 10;
}

export function rankPaletteItems<T extends PaletteItemLike>(
	items: readonly T[],
	query: string,
): readonly T[] {
	if (query === "") {
		return [...items];
	}
	const scored: Array<{ item: T; index: number; score: number; result: MatchResult }> = [];
	for (let index = 0; index < items.length; index += 1) {
		const item = items[index];
		if (item === undefined) continue;
		const result = scoreSubsequence(item.label, query);
		if (!result.matched) continue;
		scored.push({
			item,
			index,
			score: result.wordStarts * 1_000_000 + result.consecutive * 10_000 - result.span * 10,
			result,
		});
	}
	scored.sort((left, right) => {
		if (left.result.wordStarts !== right.result.wordStarts) {
			return right.result.wordStarts - left.result.wordStarts;
		}
		if (left.result.consecutive !== right.result.consecutive) {
			return right.result.consecutive - left.result.consecutive;
		}
		if (left.result.span !== right.result.span) {
			return left.result.span - right.result.span;
		}
		if (left.item.label.length !== right.item.label.length) {
			return left.item.label.length - right.item.label.length;
		}
		const labelOrder = left.item.label.localeCompare(right.item.label);
		if (labelOrder !== 0) return labelOrder;
		return left.index - right.index;
	});
	return scored.map((entry) => entry.item);
}
