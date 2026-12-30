import type { Migration } from "../../shared/store";

export const themeOverrideMigrations: readonly Migration[] = [
	{
		version: 4,
		name: "theme_override",
		statements: [
			`CREATE TABLE theme_override (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				theme TEXT NOT NULL,
				background_mode TEXT NOT NULL,
				base_theme TEXT NULL,
				base_background TEXT NULL,
				updated_at TEXT NOT NULL
			);`,
		],
	},
];
