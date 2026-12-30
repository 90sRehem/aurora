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
	| "permit-mint"
	| "dependency-fence";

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
	return file === entry || file === `${entry}.ts`;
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
	if (anyPathMatches(["shared/store/index.ts"], file)) {
		return true;
	}
	return input.claims.some((claim) => claim.writerPaths.some((entry) => pathMatches(entry, file)));
}

function containsFetchCall(masked: string): boolean {
	const pattern = /(?:\bglobalThis\s*\.\s*fetch|\bBun\s*\.\s*fetch|(?<![.\w$])fetch)\s*\(/g;
	for (const match of masked.matchAll(pattern)) {
		const start = match.index ?? 0;
		const paren = masked.indexOf("(", start);
		if (paren === -1) {
			return true;
		}
		const prefixed =
			/\bglobalThis\s*\.\s*fetch\s*$/.test(masked.slice(Math.max(0, start), paren)) ||
			/\bBun\s*\.\s*fetch\s*$/.test(masked.slice(Math.max(0, start), paren));
		if (prefixed) {
			return true;
		}
		const close = findMatching(masked, paren, "(", ")");
		if (close === -1) {
			return true;
		}
		let next = close + 1;
		while (next < masked.length && /\s/.test(masked[next] ?? "")) {
			next += 1;
		}
		const nextChar = masked[next] ?? "";
		// `fetch(...) {` or `fetch(...): Type {` is a method/function definition, not a call.
		if (nextChar === "{" || nextChar === ":") {
			continue;
		}
		return true;
	}
	return false;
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
	"truncateSync",
	"truncate",
	"writeSync",
	"ftruncateSync",
	"cpSync",
	"rmdirSync",
	"linkSync",
];

const FS_MODULES: ReadonlySet<string> = new Set([
	"node:fs",
	"fs",
	"node:fs/promises",
	"fs/promises",
]);

const UNCONDITIONAL_MUTATOR_MODULES: ReadonlySet<string> = new Set([
	"node:child_process",
	"child_process",
	"node:http",
	"http",
	"node:https",
	"https",
	"node:net",
	"net",
	"node:worker_threads",
	"worker_threads",
]);

const FS_ALLOWED_IMPORT_BINDINGS: ReadonlySet<string> = new Set([
	"readFileSync",
	"statSync",
	"lstatSync",
	"realpathSync",
	"existsSync",
	"readdirSync",
	"readSync",
	"closeSync",
	"fstatSync",
	"watch",
	"constants",
	"openSync",
	"open",
]);

const EARE_IMPORT_ALLOWLIST: ReadonlySet<string> = new Set([
	"shared/provider-executor/pi-durable/driver.ts",
	"shared/provider-executor/pi-durable/tools.ts",
	"shared/provider-executor/credentials/pi-auth-file.ts",
]);

const EARE_FORBIDDEN_SUBPATHS: readonly string[] = [
	"@earendil-works/pi-durable/tools",
	"@earendil-works/pi-durable/env/node",
	"@earendil-works/pi-durable/codemode",
];

const MINT_IMPORT_NAMES: ReadonlySet<string> = new Set([
	"createEffectContext",
	"createEffectPermit",
	"registerIssuedPermit",
]);

type ModuleImport = {
	readonly specifier: string;
	readonly names: readonly string[];
	readonly locals: readonly string[];
	readonly unsafe: boolean;
	readonly typeOnly: boolean;
	readonly valueFlags: readonly boolean[];
	readonly hasValue: boolean;
};

function parseImportClause(clause: string): {
	names: string[];
	locals: string[];
	valueFlags: boolean[];
	hasValue: boolean;
	unsafe: boolean;
} {
	const trimmed = clause.trim();
	const names: string[] = [];
	const locals: string[] = [];
	const valueFlags: boolean[] = [];
	let hasValue = false;
	let unsafe = false;
	if (trimmed === "") {
		return { names, locals, valueFlags, hasValue: false, unsafe: false };
	}
	if (trimmed === "*" || trimmed.startsWith("*")) {
		return { names, locals, valueFlags, hasValue: true, unsafe: true };
	}
	let rest = trimmed;
	if (!rest.startsWith("{")) {
		const braceIndex = rest.indexOf("{");
		const beforeBrace = braceIndex === -1 ? rest : rest.slice(0, braceIndex);
		const defaultPart = beforeBrace.replace(/,$/, "").trim();
		if (defaultPart !== "") {
			names.push("default");
			locals.push(defaultPart);
			valueFlags.push(true);
			hasValue = true;
			unsafe = true;
		}
		rest = braceIndex === -1 ? "" : rest.slice(braceIndex);
	}
	if (rest.startsWith("{")) {
		const close = rest.indexOf("}");
		const braces = close === -1 ? rest.slice(1) : rest.slice(1, close);
		for (const item of braces.split(",")) {
			let part = item.trim();
			if (part === "") {
				continue;
			}
			const inlineType = /^type\s+/.test(part);
			part = part.replace(/^type\s+/, "");
			const match = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(part);
			if (match === null) {
				unsafe = true;
				hasValue = true;
				continue;
			}
			const imported = match[1] ?? "";
			const local = match[2] ?? imported;
			names.push(imported);
			locals.push(local);
			valueFlags.push(!inlineType);
			if (!inlineType) {
				hasValue = true;
			}
		}
	}
	return { names, locals, valueFlags, hasValue, unsafe };
}

function readModuleImports(text: string): readonly ModuleImport[] {
	const imports: ModuleImport[] = [];
	const fromPattern = /\b(import|export)\s+(type\s+)?([^;]*?)\s+from\s*["']([^"']+)["']/g;
	for (const match of text.matchAll(fromPattern)) {
		const specifier = match[4] ?? "";
		if (specifier === "") {
			continue;
		}
		const typeOnly = (match[2] ?? "") !== "";
		const parsed = parseImportClause(match[3] ?? "");
		imports.push({
			specifier,
			names: parsed.names,
			locals: parsed.locals,
			unsafe: parsed.unsafe,
			typeOnly,
			valueFlags: parsed.valueFlags.map((flag) => !typeOnly && flag),
			hasValue: !typeOnly && parsed.hasValue,
		});
	}
	for (const match of text.matchAll(/\bimport\s*["']([^"']+)["']/g)) {
		imports.push({
			specifier: match[1] ?? "",
			names: [],
			locals: [],
			unsafe: true,
			typeOnly: false,
			valueFlags: [],
			hasValue: true,
		});
	}
	for (const match of text.matchAll(/\bimport\s*\(\s*["']([^"']+)["']/g)) {
		imports.push({
			specifier: match[1] ?? "",
			names: [],
			locals: [],
			unsafe: true,
			typeOnly: false,
			valueFlags: [],
			hasValue: true,
		});
	}
	for (const match of text.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g)) {
		imports.push({
			specifier: match[1] ?? "",
			names: [],
			locals: [],
			unsafe: true,
			typeOnly: false,
			valueFlags: [],
			hasValue: true,
		});
	}
	return imports;
}

function splitCallArguments(text: string, openParen: number): readonly string[] {
	const args: string[] = [];
	let depth = 0;
	let start = openParen + 1;
	let index = start;
	let quote: string | null = null;
	while (index < text.length) {
		const character = text[index] ?? "";
		if (quote !== null) {
			if (character === "\\") {
				index += 2;
				continue;
			}
			if (character === quote) {
				quote = null;
			}
			index += 1;
			continue;
		}
		if (character === '"' || character === "'" || character === "`") {
			quote = character;
			index += 1;
			continue;
		}
		if (character === "(" || character === "[" || character === "{") {
			depth += 1;
			index += 1;
			continue;
		}
		if (character === ")" || character === "]" || character === "}") {
			if (character === ")" && depth === 0) {
				args.push(text.slice(start, index).trim());
				return args;
			}
			depth -= 1;
			index += 1;
			continue;
		}
		if (character === "," && depth === 0) {
			args.push(text.slice(start, index).trim());
			start = index + 1;
			index += 1;
			continue;
		}
		index += 1;
	}
	return args;
}

const OPEN_FLAG_TOKEN = /^(?:[A-Za-z_$][\w$]*\.)*(?:O_RDONLY|O_NONBLOCK)$/;

function isReadOnlyOpenFlags(raw: string | undefined): boolean {
	if (raw === undefined) {
		return false;
	}
	let trimmed = raw.trim();
	while (trimmed.startsWith("(") && trimmed.endsWith(")")) {
		trimmed = trimmed.slice(1, -1).trim();
	}
	if (trimmed === '"r"' || trimmed === "'r'") {
		return true;
	}
	const parts = trimmed
		.split("|")
		.map((part) => part.trim())
		.filter((part) => part !== "");
	return parts.length > 0 && parts.every((part) => OPEN_FLAG_TOKEN.test(part));
}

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
	if (anyPathMatches(["shared/store/index.ts"], file.path)) {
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
	const declaredMigrationPaths = new Set<string>();
	for (const claim of input.claims) {
		for (const writerPath of claim.writerPaths) {
			if (writerPath.endsWith("/migrations.ts")) {
				declaredMigrationPaths.add(writerPath);
			}
		}
	}
	for (const file of input.files) {
		const moduleImports = readModuleImports(file.text);
		for (const entry of moduleImports) {
			if (
				(entry.specifier === "bun:sqlite" || entry.specifier.startsWith("drizzle-orm/bun-sqlite")) &&
				!anyPathMatches(["shared/store/index.ts"], file.path) &&
				entry.hasValue
			) {
				violations.push({
					file: file.path,
					rule: "raw-db-import",
					detail: `"${file.path}" imports "${entry.specifier}"; only shared/store may open SQLite.`,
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

		for (const specifier of readImportSpecifiers(file.text)) {
			if (EARE_FORBIDDEN_SUBPATHS.some((forbidden) => specifier === forbidden || specifier.startsWith(`${forbidden}/`))) {
				violations.push({
					file: file.path,
					rule: "dependency-fence",
					detail: `"${file.path}" imports forbidden module "${specifier}".`,
				});
				continue;
			}
			if (specifier.startsWith("@earendil-works/") && !EARE_IMPORT_ALLOWLIST.has(file.path)) {
				violations.push({
					file: file.path,
					rule: "dependency-fence",
					detail: `"${file.path}" imports "${specifier}" outside the named adapter files.`,
				});
			}
		}

		const masked = stripCommentsAndStrings(file.text);
		const mintCalls = /(?<!function\s)\b(createEffectContext|createEffectPermit)\s*\(/g;
		const casts = /\bas\s+(?:unknown\s+as\s+)?(EffectContext|EffectPermit)\b/g;
		const isAuthority = sliceOf(file.path) === "entities/authority";
		if (!isAuthority) {
			for (const entry of moduleImports) {
				for (let index = 0; index < entry.names.length; index += 1) {
					const name = entry.names[index] ?? "";
					if (entry.typeOnly || entry.valueFlags[index] === false) {
						continue;
					}
					if (!MINT_IMPORT_NAMES.has(name)) {
						continue;
					}
					const isPermit = name !== "createEffectContext";
					violations.push({
						file: file.path,
						rule: isPermit ? "permit-mint" : "effect-context-mint",
						detail: `"${file.path}" imports ${name} outside entities/authority.`,
					});
				}
			}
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
			const openLocals: Array<{ local: string; imported: string }> = [];
			for (const entry of moduleImports) {
				if (entry.typeOnly || !entry.hasValue) {
					continue;
				}
				if (entry.specifier === "bun") {
					violations.push({
						file: file.path,
						rule: "raw-mutator",
						detail: `"${file.path}" value-imports from "bun" outside adapterPaths and infraPaths.`,
					});
					continue;
				}
				if (UNCONDITIONAL_MUTATOR_MODULES.has(entry.specifier)) {
					violations.push({
						file: file.path,
						rule: "raw-mutator",
						detail: `"${file.path}" imports "${entry.specifier}" outside adapterPaths and infraPaths.`,
					});
					continue;
				}
				if (!FS_MODULES.has(entry.specifier)) {
					continue;
				}
				let bad = entry.unsafe;
				if (!entry.unsafe) {
					for (let index = 0; index < entry.names.length; index += 1) {
						if (entry.valueFlags[index] === false) {
							continue;
						}
						const name = entry.names[index] ?? "";
						if (!FS_ALLOWED_IMPORT_BINDINGS.has(name)) {
							bad = true;
							continue;
						}
						if (name === "openSync" || name === "open") {
							openLocals.push({ local: entry.locals[index] ?? name, imported: name });
						}
					}
				}
				if (bad) {
					violations.push({
						file: file.path,
						rule: "raw-mutator",
						detail: `"${file.path}" imports "${entry.specifier}" outside adapterPaths and infraPaths with a non-read-only binding.`,
					});
				}
			}
			for (const name of FS_MUTATORS) {
				const pattern = new RegExp(`\\b${name}\\s*\\(`);
				if (pattern.test(masked)) {
					violations.push({
						file: file.path,
						rule: "raw-mutator",
						detail: `"${file.path}" calls raw mutator ${name} outside adapterPaths and infraPaths.`,
					});
				}
			}
			for (const openLocal of openLocals) {
				const escaped = openLocal.local.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
				const pattern = new RegExp(`(?<![.\\w$])${escaped}\\s*\\(`, "g");
				for (const match of file.text.matchAll(pattern)) {
					const start = match.index ?? 0;
					const openParen = file.text.indexOf("(", start);
					if (openParen === -1) {
						continue;
					}
					const args = splitCallArguments(file.text, openParen);
					if (isReadOnlyOpenFlags(args[1])) {
						continue;
					}
					violations.push({
						file: file.path,
						rule: "raw-mutator",
						detail: `"${file.path}" calls ${openLocal.imported} with non-read-only flags outside adapterPaths and infraPaths.`,
					});
				}
			}
			for (const match of masked.matchAll(/\bBun\b/g)) {
				const index = match.index ?? 0;
				if (/^Bun\s*\.\s*serve\b/.test(masked.slice(index))) {
					continue;
				}
				violations.push({
					file: file.path,
					rule: "raw-mutator",
					detail: `"${file.path}" references Bun outside adapterPaths and infraPaths.`,
				});
				break;
			}
			if (containsFetchCall(masked)) {
				violations.push({
					file: file.path,
					rule: "raw-mutator",
					detail: `"${file.path}" calls fetch outside adapterPaths and infraPaths.`,
				});
			}
		}
	}

	const references = findTableReferences(input.files, {
		exemptMigrationPaths: declaredMigrationPaths,
	});
	const functionCache = new Map<string, readonly FunctionSpan[]>();
	const textCache = new Map(input.files.map((file) => [file.path, file.text]));
	for (const reference of references) {
		if (reference.kind !== "write" || reference.table === null) {
			continue;
		}
		if (declaredMigrationPaths.has(reference.file)) {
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
