import { eq } from "drizzle-orm";
import type { ThemeName } from "@aurora/contracts";
import { assertEffectContextOpen, type EffectContext } from "../../shared/effect-context";
import type { TxScope } from "../../shared/store";
import { themeOverride, type ThemeOverrideRow } from "./schema";

export type ThemeOverrideRecord = {
	readonly theme: ThemeName;
	readonly backgroundMode: string;
	readonly baseTheme: ThemeName | null;
	readonly baseBackground: string | null;
	readonly updatedAt: string;
};

function changesOf(result: unknown): number {
	if (typeof result === "object" && result !== null && "changes" in result) {
		const changes = (result as { changes?: unknown }).changes;
		return typeof changes === "number" ? changes : 0;
	}
	return 0;
}

function toRecord(row: ThemeOverrideRow): ThemeOverrideRecord {
	return {
		theme: row.theme as ThemeName,
		backgroundMode: row.backgroundMode,
		baseTheme: (row.baseTheme as ThemeName | null) ?? null,
		baseBackground: row.baseBackground,
		updatedAt: row.updatedAt,
	};
}

export function getThemeOverride(tx: TxScope): ThemeOverrideRecord | null {
	const row = tx.db.select().from(themeOverride).where(eq(themeOverride.id, 1)).get();
	return row === undefined ? null : toRecord(row);
}

export function upsertThemeOverride(
	ctx: EffectContext,
	tx: TxScope,
	record: ThemeOverrideRecord,
): void {
	assertEffectContextOpen(ctx);
	tx.db
		.insert(themeOverride)
		.values({
			id: 1,
			theme: record.theme,
			backgroundMode: record.backgroundMode,
			baseTheme: record.baseTheme,
			baseBackground: record.baseBackground,
			updatedAt: record.updatedAt,
		})
		.onConflictDoUpdate({
			target: themeOverride.id,
			set: {
				theme: record.theme,
				backgroundMode: record.backgroundMode,
				baseTheme: record.baseTheme,
				baseBackground: record.baseBackground,
				updatedAt: record.updatedAt,
			},
		})
		.run();
}

export function deleteThemeOverride(ctx: EffectContext, tx: TxScope): boolean {
	assertEffectContextOpen(ctx);
	const result = tx.db.delete(themeOverride).where(eq(themeOverride.id, 1)).run();
	return changesOf(result) === 1;
}

export type ThemeOverrideRepository = {
	get(tx: TxScope): ThemeOverrideRecord | null;
	upsert(ctx: EffectContext, tx: TxScope, record: ThemeOverrideRecord): void;
	delete(ctx: EffectContext, tx: TxScope): boolean;
};

export function createThemeOverrideRepository(): ThemeOverrideRepository {
	return {
		get: getThemeOverride,
		upsert: upsertThemeOverride,
		delete: deleteThemeOverride,
	};
}
