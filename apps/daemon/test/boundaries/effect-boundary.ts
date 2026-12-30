import type { FactClaimLike } from "./fact-ownership";
import { findTableReferences } from "./table-references";
import {
	layerOf,
	readImportSpecifiers,
	sliceOf,
	stripCommentsAndStrings,
	type SourceFile,
} from "./source-tree";

export type EffectBoundaryRule =
	| "raw-db-import"
	| "raw-handle-access"
	| "dynamic-sql"
	| "missing-effect-context"
	| "raw-mutator"
	| "effect-context-mint"
	| "permit-mint";

export type EffectBoundaryViolation = {
	readonly file: string;
	readonly rule: EffectBoundaryRule;
	readonly detail: string;
};

export type EffectBoundaryInput = {
	readonly files: readonly SourceFile[];
	readonly claims: readonly FactClaimLike[];
	readonly adapterPaths: readonly string[];
	readonly infraPaths: readonly string[];
};

function pathMatches(entry: string, file: string): boolean {
	return file === entry || file.startsWith(`${entry}/`) || file === `${entry}.ts`;
}

function anyPathMatches(entries: readonly string[], file: string): boolean {
	return entries.some((entry) => pathMatches(entry, file));
}

function isAllowedRawMutator(file: string, input: EffectBoundaryInput): boolean {
	return anyPathMatches(input.adapterPaths, file) || anyPathMatches(input.infraPaths, file);
}

function isAllowedRawHandle(file: string, input: EffectBoundaryInput): boolean {
	if (layerOf(file) === "app") {
		return true;
	}
	if (anyPathMatches(["shared/store"], file)) {
		return true;
	}
	return input.claims.some((claim) => claim.writerPaths.some((entry) => pathMatches(entry, file)));
}

const FS_MUTATORS: readonly string[] = [
	"writeFileSync",
	"writeFile",
	"appendFileSync",
	"appendFile",
	"mkdirSync",
	"mkdir",
	"renameSync",
	"rename",
	"unlinkSync",
	"unlink",
	"rmSync",
	"rm",
	"copyFileSync",
	"copyFile",
	"chmodSync",
	"chmod",
	"symlinkSync",
	"symlink",
	"createWriteStream",
	"openSync",
	"open",
	"truncateSync",
	"truncate",
	"fsyncSync",
];

type FunctionSpan = {
	readonly start: number;
	readonly end: number;
	readonly params: string;
};

function findMatching(text: string, start: number, open: string, close: string): number {
	let depth = 0;
	for (let index = start; index < text.length; index += 1) {
		const character = text[index] ?? "";
		if (character === open) {
			depth += 1;
		} else if (character === close) {
			depth -= 1;
			if (depth === 0) {
				return index;
			}
		}
	}
	return -1;
}

function findFunctionSpans(text: string): readonly FunctionSpan[] {
	const masked = stripCommentsAndStrings(text);
	const spans: FunctionSpan[] = [];
	const pattern = /\bfunction\s+[A-Za-z_$][\w$]*\s*\(/g;
	for (const match of masked.matchAll(pattern)) {
		const keywordStart = match.index;
		if (keywordStart === undefined) {
			continue;
		}
		const openParen = masked.indexOf("(", keywordStart);
		if (openParen === -1) {
			continue;
		}
		const closeParen = findMatching(masked, openParen, "(", ")");
		if (closeParen === -1) {
			continue;
		}
		const openBrace = masked.indexOf("{", closeParen + 1);
		if (openBrace === -1) {
			continue;
		}
		const closeBrace = findMatching(masked, openBrace, "{", "}");
		if (closeBrace === -1) {
			continue;
		}
		spans.push({
			start: keywordStart,
			end: closeBrace,
			params: text.slice(openParen + 1, closeParen),
		});
	}
	return spans;
}

function enclosingFunction(
	spans: readonly FunctionSpan[],
	offset: number,
): FunctionSpan | null {
	let best: FunctionSpan | null = null;
	for (const span of spans) {
		if (offset >= span.start && offset <= span.end) {
			if (best === null || span.end - span.start < best.end - best.start) {
				best = span;
			}
		}
	}
	return best;
}

function firstArgument(text: string, openParen: number): { literal: boolean } {
	let cursor = openParen + 1;
	while (cursor < text.length && /\s/.test(text[cursor] ?? "")) {
		cursor += 1;
	}
	const first = text[cursor];
	if (first === undefined || first === ")") {
		return { literal: true };
	}
	if (first === "'" || first === '"') {
		let index = cursor + 1;
		while (index < text.length) {
			const character = text[index];
			if (character === "\\") {
				index += 2;
				continue;
			}
			if (character === first) {
				return { literal: true };
			}
			index += 1;
		}
		return { literal: false };
	}
	if (first === "`") {
		let index = cursor + 1;
		while (index < text.length) {
			const character = text[index];
			if (character === "\\") {
				index += 2;
				continue;
			}
			if (character === "`") {
				return { literal: true };
			}
			if (character === "$" && text[index + 1] === "{") {
				return { literal: false };
			}
			index += 1;
		}
		return { literal: false };
	}
	return { literal: false };
}

function dynamicSqlViolations(
	file: SourceFile,
	input: EffectBoundaryInput,
): readonly EffectBoundaryViolation[] {
	if (anyPathMatches(["shared/store"], file.path)) {
		return [];
	}
	const masked = stripCommentsAndStrings(file.text);
	const violations: EffectBoundaryViolation[] = [];
	const patterns: readonly RegExp[] = [
		/\.\s*(?:exec|query|prepare|run)\s*\(/g,
		/\bsql\.raw\s*\(/g,
	];
	for (const pattern of patterns) {
		for (const match of masked.matchAll(pattern)) {
			const start = match.index ?? 0;
			const openParen = file.text.indexOf("(", start);
			if (openParen === -1) {
				continue;
			}
			if (!firstArgument(file.text, openParen).literal) {
				violations.push({
					file: file.path,
					rule: "dynamic-sql",
					detail: `"${file.path}" passes non-literal SQL to ${match[0].trim()}; only shared/store may build SQL dynamically.`,
				});
			}
		}
	}
	void input;
	return violations;
}

export function checkEffectBoundary(
	input: EffectBoundaryInput,
): readonly EffectBoundaryViolation[] {
	const violations: EffectBoundaryViolation[] = [];
	for (const file of input.files) {
		for (const specifier of readImportSpecifiers(file.text)) {
			if (
				(specifier === "bun:sqlite" || specifier.startsWith("drizzle-orm/bun-sqlite")) &&
				!anyPathMatches(["shared/store"], file.path)
			) {
				violations.push({
					file: file.path,
					rule: "raw-db-import",
					detail: `"${file.path}" imports "${specifier}"; only shared/store may open SQLite.`,
				});
			}
		}

		if (!isAllowedRawHandle(file.path, input)) {
			for (const match of file.text.matchAll(/\.\s*sqlite\b/g)) {
				violations.push({
					file: file.path,
					rule: "raw-handle-access",
					detail: `"${file.path}" reaches the raw SQLite handle at offset ${match.index ?? 0}; use TxScope or a writer path.`,
				});
			}
		}

		violations.push(...dynamicSqlViolations(file, input));

		const mintCalls = /(?<!function\s)\b(createEffectContext|createEffectPermit)\s*\(/g;
		const casts = /\bas\s+(?:unknown\s+as\s+)?(EffectContext|EffectPermit)\b/g;
		const isAuthority = sliceOf(file.path) === "entities/authority";
		if (!isAuthority) {
			for (const match of file.text.matchAll(mintCalls)) {
				const name = match[1] ?? "";
				violations.push({
					file: file.path,
					rule: name === "createEffectPermit" ? "permit-mint" : "effect-context-mint",
					detail: `"${file.path}" mints ${name === "createEffectPermit" ? "an EffectPermit" : "an EffectContext"} outside entities/authority.`,
				});
			}
			for (const match of file.text.matchAll(casts)) {
				const name = match[1] ?? "";
				violations.push({
					file: file.path,
					rule: name === "EffectPermit" ? "permit-mint" : "effect-context-mint",
					detail: `"${file.path}" forges an ${name} assertion outside entities/authority.`,
				});
			}
		}

		if (!isAllowedRawMutator(file.path, input)) {
			for (const specifier of readImportSpecifiers(file.text)) {
				if (specifier === "node:child_process" || specifier === "child_process") {
					violations.push({
						file: file.path,
						rule: "raw-mutator",
						detail: `"${file.path}" imports "${specifier}" outside adapterPaths and infraPaths.`,
					});
				}
			}
			for (const name of FS_MUTATORS) {
				const pattern = new RegExp(`\\b${name}\\s*\\(`);
				if (pattern.test(file.text)) {
					violations.push({
						file: file.path,
						rule: "raw-mutator",
						detail: `"${file.path}" calls raw mutator ${name} outside adapterPaths and infraPaths.`,
					});
				}
			}
			if (/\bBun\.write\s*\(/.test(file.text)) {
				violations.push({
					file: file.path,
					rule: "raw-mutator",
					detail: `"${file.path}" calls Bun.write outside adapterPaths and infraPaths.`,
				});
			}
			if (/(?<![.\w$])fetch\s*\(/.test(file.text)) {
				violations.push({
					file: file.path,
					rule: "raw-mutator",
					detail: `"${file.path}" calls fetch outside adapterPaths and infraPaths.`,
				});
			}
		}
	}

	const references = findTableReferences(input.files);
	const functionCache = new Map<string, readonly FunctionSpan[]>();
	const textCache = new Map(input.files.map((file) => [file.path, file.text]));
	for (const reference of references) {
		if (reference.kind !== "write" || reference.table === null) {
			continue;
		}
		const text = textCache.get(reference.file) ?? "";
		let spans = functionCache.get(reference.file);
		if (spans === undefined) {
			spans = findFunctionSpans(text);
			functionCache.set(reference.file, spans);
		}
		const span = enclosingFunction(spans, reference.offset);
		if (span === null || !span.params.includes("EffectContext")) {
			violations.push({
				file: reference.file,
				rule: "missing-effect-context",
				detail: `"${reference.file}" writes "${reference.table}" in a function without an EffectContext parameter.`,
			});
		}
	}

	return violations;
}
