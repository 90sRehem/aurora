export const REDACTION_MARKER = "[redacted:aurora]";

export type RedactionStreamResult = {
	readonly text: string;
	readonly heldBack: number;
};

export type Redactor = {
	addSecret(value: string): void;
	redact(text: string): string;
	redactValue(value: unknown): unknown;
	redactStream(cumulativeRaw: string): RedactionStreamResult;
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
		return output;
	}

	function computeHoldback(raw: string): number {
		const window = Math.min(128, raw.length);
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
				output[key] = redactValue(entry);
			}
			return output;
		}
		return value;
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
	};
}

export function redactFields(
	redactor: Redactor,
	values: readonly string[],
): readonly string[] {
	return values.map((value) => redactor.redact(value));
}
