import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const themeOverride = sqliteTable("theme_override", {
	id: integer("id").primaryKey(),
	theme: text("theme").notNull(),
	backgroundMode: text("background_mode").notNull(),
	baseTheme: text("base_theme"),
	baseBackground: text("base_background"),
	updatedAt: text("updated_at").notNull(),
});

export type ThemeOverrideRow = typeof themeOverride.$inferSelect;
