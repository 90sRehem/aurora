import type { Migration } from "../../shared/store";

export const projectMigrations: readonly Migration[] = [
	{
		version: 1,
		name: "project",
		statements: [
			`CREATE TABLE project (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL UNIQUE,
				root_path TEXT NOT NULL UNIQUE,
				root_identity TEXT NOT NULL,
				default_branch TEXT NOT NULL DEFAULT 'main',
				approval_policy TEXT NOT NULL CHECK (approval_policy IN ('ask','auto_workspace')),
				status TEXT NOT NULL CHECK (status IN ('active','paused','archived')) DEFAULT 'active',
				created_at TEXT NOT NULL
			);`,
		],
	},
];
