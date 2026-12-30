import { findTableReferences, type TableReference } from "./table-references";
import type { SourceFile } from "./source-tree";

export type TableClaim = {
	readonly table: string;
	readonly ownerSlice: string;
	readonly ownerPath: string | null;
};

export type FactClaimLike = {
	readonly id: string;
	readonly ownerSlice: string;
	readonly tables: readonly string[];
	readonly writerPaths: readonly string[];
};

export type OwnershipRule =
	| "duplicate-claim"
	| "unclaimed-table"
	| "foreign-table-declare"
	| "foreign-table-write"
	| "foreign-table-read"
	| "pi-table";

export type OwnershipViolation = {
	readonly file: string;
	readonly table: string | null;
	readonly rule: OwnershipRule;
	readonly detail: string;
};

export type FactOwnershipInput = {
	readonly files: readonly SourceFile[];
	readonly claims: readonly FactClaimLike[];
	readonly storeTables?: readonly string[];
};

export function claimsToTableClaims(claims: readonly FactClaimLike[]): readonly TableClaim[] {
	const tables: TableClaim[] = [];
	for (const claim of claims) {
		for (const table of claim.tables) {
			tables.push({ table, ownerSlice: claim.ownerSlice, ownerPath: null });
		}
	}
	return tables;
}

export function findClaim(
	claims: readonly FactClaimLike[],
	table: string,
): FactClaimLike | null {
	for (const claim of claims) {
		if (claim.tables.includes(table)) {
			return claim;
		}
	}
	return null;
}

export function collectTableSlices(
	references: readonly TableReference[],
): ReadonlyMap<string, readonly string[]> {
	const slices = new Map<string, Set<string>>();
	for (const reference of references) {
		if (reference.table === null) {
			continue;
		}
		const existing = slices.get(reference.table) ?? new Set<string>();
		existing.add(reference.slice);
		slices.set(reference.table, existing);
	}
	const result = new Map<string, readonly string[]>();
	for (const [table, owners] of slices) {
		result.set(table, [...owners].toSorted());
	}
	return result;
}

function declaredMigrationPaths(claims: readonly FactClaimLike[]): ReadonlySet<string> {
	const paths = new Set<string>();
	for (const claim of claims) {
		for (const writerPath of claim.writerPaths) {
			if (writerPath.endsWith("/migrations.ts")) {
				paths.add(writerPath);
			}
		}
	}
	return paths;
}

export function checkFactOwnership(input: FactOwnershipInput): readonly OwnershipViolation[] {
	const violations: OwnershipViolation[] = [];
	const seen = new Map<string, string>();
	for (const claim of input.claims) {
		for (const table of claim.tables) {
			const existing = seen.get(table);
			if (existing !== undefined) {
				violations.push({
					file: "<claims>",
					table,
					rule: "duplicate-claim",
					detail: `"${table}" is claimed by both "${existing}" and "${claim.ownerSlice}".`,
				});
				continue;
			}
			seen.set(table, claim.ownerSlice);
		}
	}

	const references = findTableReferences(input.files, {
		exemptMigrationPaths: declaredMigrationPaths(input.claims),
	});
	for (const reference of references) {
		if (reference.table === null) {
			continue;
		}
		const claim = findClaim(input.claims, reference.table);
		if (claim === null) {
			violations.push({
				file: reference.file,
				table: reference.table,
				rule: "unclaimed-table",
				detail: `"${reference.file}" touches "${reference.table}", which no claim declares.`,
			});
			continue;
		}
		if (claim.ownerSlice !== reference.slice) {
			const rule: OwnershipRule =
				reference.kind === "declare"
					? "foreign-table-declare"
					: reference.kind === "write"
						? "foreign-table-write"
						: "foreign-table-read";
			violations.push({
				file: reference.file,
				table: reference.table,
				rule,
				detail: `"${reference.file}" ${reference.kind}s "${reference.table}" outside its owner slice "${claim.ownerSlice}"; go through ${claim.ownerSlice}/index.ts.`,
			});
		}
	}

	for (const table of input.storeTables ?? []) {
		if (table.startsWith("pi_")) {
			violations.push({
				file: "<store>",
				table,
				rule: "pi-table",
				detail: `The migrated store holds "${table}"; pi-durable tables belong in its own database.`,
			});
		}
		if (findClaim(input.claims, table) === null) {
			violations.push({
				file: "<store>",
				table,
				rule: "unclaimed-table",
				detail: `The migrated store holds "${table}", which no claim declares.`,
			});
		}
	}

	return violations;
}
