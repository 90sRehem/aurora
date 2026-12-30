export const REDACTION_MARKER = "[redacted:aurora]";

export type RedactionStreamResult = {
	readonly text: string;
	readonly heldBack: number;
};

export type RedactionSplitResult = {
	readonly head: string;
	readonly tail: string;
};

export type Redactor = {
	addSecret(value: string): void;
	redact(text: string): string;
	redactValue(value: unknown): unknown;
	redactStream(cumulativeRaw: string): RedactionStreamResult;
	redactSplit(headRaw: string, tailRaw: string): RedactionSplitResult;
};

type PatternRule = {
	readonly marker: string;
	readonly bodyPattern: RegExp;
	readonly maxBody?: number;
	readonly minBody?: number;
};

const TOKEN_PATTERN_RULES: readonly PatternRule[] = [
	{ marker: "sk-", bodyPattern: /^[A-Za-z0-9_-]*$/, minBody: 20 },
	{ marker: "ghp_", bodyPattern: /^[A-Za-z0-9]*$/, minBody: 36, maxBody: 36 },
	{ marker: "github_pat_", bodyPattern: /^[A-Za-z0-9_]*$/, minBody: 22 },
	{ marker: "xoxa-", bodyPattern: /^[A-Za-z0-9-]*$/, minBody: 10 },
	{ marker: "xoxb-", bodyPattern: /^[A-Za-z0-9-]*$/, minBody: 10 },
	{ marker: "xoxp-", bodyPattern: /^[A-Za-z0-9-]*$/, minBody: 10 },
	{ marker: "AKIA", bodyPattern: /^[0-9A-Z]*$/, minBody: 16, maxBody: 16 },
];

const PEM_HEADER = "-----BEGIN ";
const PEM_TAIL_PATTERN = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;

function isWordCharacter(character: string): boolean {
	return /[A-Za-z0-9_]/.test(character);
}

function boundaryBefore(raw: string, index: number): boolean {
	if (index === 0) {
		return true;
	}
	return !isWordCharacter(raw[index - 1] ?? "");
}

function potentialTokenSuffix(raw: string, index: number): boolean {
	const suffix = raw.slice(index);
	if (suffix.startsWith(PEM_HEADER) || PEM_HEADER.startsWith(suffix)) {
		return !PEM_TAIL_PATTERN.test(suffix);
	}
	for (const rule of TOKEN_PATTERN_RULES) {
		if (rule.marker.startsWith(suffix) && suffix.length < rule.marker.length) {
			return true;
		}
		if (!suffix.startsWith(rule.marker)) {
			continue;
		}
		const body = suffix.slice(rule.marker.length);
		if (!rule.bodyPattern.test(body)) {
			return false;
		}
		if (rule.maxBody !== undefined && body.length > rule.maxBody) {
			return false;
		}
		return true;
	}
	return false;
}

export function createRedactor(initialSecrets: readonly string[] = []): Redactor {
	const secrets = new Set<string>();
	for (const secret of initialSecrets) {
		if (secret.length > 0) {
			secrets.add(secret);
		}
	}

	function sortedSecrets(): readonly string[] {
		return [...secrets].toSorted((left, right) => right.length - left.length);
	}

	function redact(text: string): string {
		let output = text;
		for (const secret of sortedSecrets()) {
			if (output.includes(secret)) {
				output = output.split(secret).join(REDACTION_MARKER);
			}
		}
		output = output.replace(
			/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
			REDACTION_MARKER,
		);
		output = output.replace(/\bsk-[A-Za-z0-9_-]{20,}/g, REDACTION_MARKER);
		output = output.replace(/\bghp_[A-Za-z0-9]{36}\b/g, REDACTION_MARKER);
		output = output.replace(/\bgithub_pat_[A-Za-z0-9_]{22,}/g, REDACTION_MARKER);
		output = output.replace(/\bxox[abp]-[A-Za-z0-9-]{10,}/g, REDACTION_MARKER);
		output = output.replace(/\bAKIA[0-9A-Z]{16}\b/g, REDACTION_MARKER);
		output = output.replace(
			/\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+)(?::([^/\s@]+))?@/gi,
			"$1***@",
		);
		output = output.replace(
			/\b((?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)["']?\s*[:=]\s*)(["']?)([^"'\s,;}\]]+)(\2)/gi,
			(_match, prefix: string, quote: string, _value: string, closing: string) =>
				`${prefix}${quote}***${closing}`,
		);
		return output;
	}

	function longestSecretLength(): number {
		let longest = 0;
		for (const secret of secrets) {
			if (secret.length > longest) {
				longest = secret.length;
			}
		}
		return longest;
	}

	function computeHoldback(raw: string): number {
		const window = Math.min(Math.max(128, longestSecretLength()), raw.length);
		const start = raw.length - window;
		for (let index = start; index < raw.length; index += 1) {
			const suffix = raw.slice(index);
			for (const secret of secrets) {
				if (secret.length > suffix.length && secret.startsWith(suffix)) {
					return raw.length - index;
				}
			}
			if (!boundaryBefore(raw, index)) {
				continue;
			}
			if (potentialTokenSuffix(raw, index)) {
				return raw.length - index;
			}
		}
		return 0;
	}

	function redactStream(cumulativeRaw: string): RedactionStreamResult {
		const heldBack = computeHoldback(cumulativeRaw);
		const safeRaw = heldBack === 0 ? cumulativeRaw : cumulativeRaw.slice(0, cumulativeRaw.length - heldBack);
		return { text: redact(safeRaw), heldBack };
	}

	function redactValue(value: unknown): unknown {
		if (typeof value === "string") {
			return redact(value);
		}
		if (Array.isArray(value)) {
			return value.map((item) => redactValue(item));
		}
		if (value !== null && typeof value === "object") {
			const output: Record<string, unknown> = {};
			for (const [key, entry] of Object.entries(value)) {
				output[redact(key)] = redactValue(entry);
			}
			return output;
		}
		return value;
	}

	function redactSplit(headRaw: string, tailRaw: string): RedactionSplitResult {
		let head = headRaw;
		let tail = tailRaw;
		let cutPem = false;
		const pemStarts = [...head.matchAll(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g)];
		const lastStart = pemStarts[pemStarts.length - 1];
		if (lastStart !== undefined && lastStart.index !== undefined) {
			const fromStart = head.slice(lastStart.index);
			if (!PEM_TAIL_PATTERN.test(fromStart)) {
				head = head.slice(0, lastStart.index);
				cutPem = true;
			}
		}
		if (cutPem) {
			const endMatch = tail.match(/-----END [A-Z0-9 ]*PRIVATE KEY-----/);
			if (endMatch !== null && endMatch.index !== undefined) {
				tail = tail.slice(endMatch.index + endMatch[0].length);
			} else {
				const blank = tail.search(/\n\s*\n/);
				tail = blank === -1 ? "" : tail.slice(blank);
			}
		}
		const orphanEnd = tail.match(/-----END [A-Z0-9 ]*PRIVATE KEY-----/);
		if (orphanEnd !== null && orphanEnd.index !== undefined) {
			const begin = tail.indexOf(PEM_HEADER);
			if (begin === -1 || begin > orphanEnd.index) {
				tail = tail.slice(orphanEnd.index + orphanEnd[0].length);
			}
		}
		const sorted = sortedSecrets();
		for (let pass = 0; pass < 2; pass += 1) {
			let changed = false;
			for (const secret of sorted) {
				const maxHead = Math.min(secret.length - 1, head.length);
				for (let length = maxHead; length > 0; length -= 1) {
					if (secret.startsWith(head.slice(head.length - length))) {
						head = head.slice(0, head.length - length);
						changed = true;
						break;
					}
				}
				const maxTail = Math.min(secret.length - 1, tail.length);
				for (let length = maxTail; length > 0; length -= 1) {
					if (secret.endsWith(tail.slice(0, length))) {
						tail = tail.slice(length);
						changed = true;
						break;
					}
				}
			}
			if (!changed) {
				break;
			}
		}
		head = redact(head);
		tail = redact(tail);
		// Trim the fragments next to the cut back to a delimiter so an open-ended token
		// (sk-..., github_pat_..., xox..., or a PEM body) cannot leak in part.
		head = head.replace(/[A-Za-z0-9_+/=-]+$/, "");
		tail = tail.replace(/^[A-Za-z0-9_+/=-]+/, "");
		return { head, tail };
	}

	return {
		addSecret(value: string) {
			if (value.length > 0) {
				secrets.add(value);
			}
		},
		redact,
		redactValue,
		redactStream,
		redactSplit,
	};
}

export function redactFields(
	redactor: Redactor,
	values: readonly string[],
): readonly string[] {
	return values.map((value) => redactor.redact(value));
}
