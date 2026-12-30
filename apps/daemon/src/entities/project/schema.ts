import { sqliteTable, text } from "drizzle-orm/sqlite-core";

export const project = sqliteTable("project", {
	id: text("id").primaryKey(),
	name: text("name").notNull().unique(),
	rootPath: text("root_path").notNull().unique(),
	rootIdentity: text("root_identity").notNull(),
	defaultBranch: text("default_branch").notNull().default("main"),
	approvalPolicy: text("approval_policy")
		.$type<"ask" | "auto_workspace">()
		.notNull()
		.default("ask"),
	status: text("status").$type<"active" | "paused" | "archived">().notNull().default("active"),
	createdAt: text("created_at").notNull(),
});

export type ProjectRow = typeof project.$inferSelect;
export type NewProjectRow = typeof project.$inferInsert;
