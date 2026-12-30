import { layerOf, sliceOf, type SourceFile } from "./source-tree";

export type TableReferenceKind = "declare" | "write" | "read";

export type TableReference = {
	readonly file: string;
	readonly layer: string;
	readonly slice: string;
	readonly table: string | null;
	readonly identifier: string | null;
	readonly kind: TableReferenceKind;
	readonly offset: number;
};

type Literal = { readonly text: string; readonly start: number };

function extractLiterals(text: string): readonly Literal[] {
	const literals: Literal[] = [];
	let index = 0;
	let quote: string | null = null;
	let start = 0;
	let current = "";
	while (index < text.length) {
		const character = text[index] ?? "";
		const next = text[index + 1] ?? "";
		if (quote === null) {
			if (character === "/" && next === "/") {
				const end = text.indexOf("\n", index);
				index = end === -1 ? text.length : end + 1;
				continue;
			}
			if (character === "/" && next === "*") {
				const end = text.indexOf("*/", index + 2);
				index = end === -1 ? text.length : end + 2;
				continue;
			}
			if (character === "'" || character === '"' || character === "`") {
				quote = character;
				start = index;
				current = "";
			}
			index += 1;
			continue;
		}
		if (character === "\\") {
			current += next;
			index += 2;
			continue;
		}
		if (character === quote) {
			literals.push({ text: current, start });
			quote = null;
			index += 1;
			continue;
		}
		current += character;
		index += 1;
	}
	return literals;
}

const SQL_DECLARE_PATTERNS = [/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?['"]?([a-z0-9_]+)/gi];
const SQL_WRITE_PATTERNS = [
	/\bINSERT\s+(?:OR\s+[A-Za-z]+\s+)?INTO\s+['"]?([a-z0-9_]+)/gi,
	/\bUPDATE\s+['"]?([a-z0-9_]+)['"]?\s+SET\b/gi,
	/\bDELETE\s+FROM\s+['"]?([a-z0-9_]+)/gi,
	/\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?['"]?([a-z0-9_]+)/gi,
	/\bALTER\s+TABLE\s+['"]?([a-z0-9_]+)/gi,
];
const SQL_READ_PATTERNS = [
	/\bSELECT\b[\s\S]*?\bFROM\s+['"]?([a-z][a-z0-9_]*)/gi,
	/\bJOIN\s+['"]?([a-z][a-z0-9_]*)/gi,
];

const TABLE_DECLARATION =
	/(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*sqliteTable\(\s*['"]([a-z0-9_]+)['"]/g;
const TABLE_ALIAS = /(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)\s*[;\n]/g;

const DRIZZLE_WRITE = /\.\s*(insert|update|delete)\s*\(\s*([A-Za-z_$][\w$]*)\s*\)/g;
const DRIZZLE_READ = /\.\s*from\s*\(\s*([A-Za-z_$][\w$]*)\s*\)/g;

function isInternalTable(table: string): boolean {
	return table.startsWith("sqlite_");
}

export function indexTableVariables(files: readonly SourceFile[]): ReadonlyMap<string, string> {
	const variables = new Map<string, string>();
	for (const file of files) {
		for (const match of file.text.matchAll(TABLE_DECLARATION)) {
			const identifier = match[1];
			const table = match[2];
			if (identifier !== undefined && table !== undefined) {
				variables.set(identifier, table);
			}
		}
	}
	for (let pass = 0; pass < 3; pass += 1) {
		for (const file of files) {
			for (const match of file.text.matchAll(TABLE_ALIAS)) {
				const alias = match[1];
				const original = match[2];
				if (alias !== undefined && original !== undefined) {
					const table = variables.get(original);
					if (table !== undefined) {
						variables.set(alias, table);
					}
				}
			}
		}
	}
	return variables;
}

export type FindTableReferencesOptions = {
	readonly exemptMigrationPaths?: ReadonlySet<string>;
};

export function findTableReferences(
	files: readonly SourceFile[],
	options: FindTableReferencesOptions = {},
): readonly TableReference[] {
	const variables = indexTableVariables(files);
	const references: TableReference[] = [];

	function add(
		file: SourceFile,
		kind: TableReferenceKind,
		table: string | null,
		identifier: string | null,
		offset: number,
	): void {
		if (table !== null && isInternalTable(table)) {
			return;
		}
		references.push({
			file: file.path,
			layer: layerOf(file.path),
			slice: sliceOf(file.path),
			table,
			identifier,
			kind,
			offset,
		});
	}

	for (const file of files) {
		if (options.exemptMigrationPaths?.has(file.path) === true) {
			continue;
		}
		for (const match of file.text.matchAll(TABLE_DECLARATION)) {
			const table = match[2];
			if (table !== undefined) {
				add(file, "declare", table, match[1] ?? null, match.index ?? 0);
			}
		}
		for (const literal of extractLiterals(file.text)) {
			for (const pattern of SQL_DECLARE_PATTERNS) {
				for (const match of literal.text.matchAll(pattern)) {
					const table = match[1];
					if (table !== undefined) {
						add(file, "declare", table.toLowerCase(), null, literal.start);
					}
				}
			}
			for (const pattern of SQL_WRITE_PATTERNS) {
				for (const match of literal.text.matchAll(pattern)) {
					const table = match[1];
					if (table !== undefined) {
						add(file, "write", table.toLowerCase(), null, literal.start);
					}
				}
			}
			for (const pattern of SQL_READ_PATTERNS) {
				for (const match of literal.text.matchAll(pattern)) {
					const table = match[1];
					if (table !== undefined) {
						add(file, "read", table.toLowerCase(), null, literal.start);
					}
				}
			}
		}
		for (const match of file.text.matchAll(DRIZZLE_WRITE)) {
			const identifier = match[2];
			if (identifier === undefined) {
				continue;
			}
			const table = variables.get(identifier);
			if (table !== undefined) {
				add(file, "write", table, identifier, match.index ?? 0);
			}
		}
		for (const match of file.text.matchAll(DRIZZLE_READ)) {
			const identifier = match[1];
			if (identifier === undefined) {
				continue;
			}
			const table = variables.get(identifier);
			if (table !== undefined) {
				add(file, "read", table, identifier, match.index ?? 0);
			}
		}
	}

	return references;
}
