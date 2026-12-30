export type FactClaim = {
	readonly id: string;
	readonly ownerSlice: string;
	readonly tables: readonly string[];
	readonly writerPaths: readonly string[];
};

export const factClaims: readonly FactClaim[] = [
	{
		id: "project",
		ownerSlice: "entities/project",
		tables: ["project"],
		writerPaths: [
			"entities/project/migrations.ts",
			"entities/project/repository.ts",
		],
	},
	{
		id: "authority-grant",
		ownerSlice: "entities/authority",
		tables: ["auth_grant", "grant_request"],
		writerPaths: [
			"entities/authority/migrations.ts",
			"entities/authority/grants.ts",
		],
	},
	{
		id: "authority-audit",
		ownerSlice: "entities/authority",
		tables: ["effect_audit"],
		writerPaths: [
			"entities/authority/migrations.ts",
			"entities/authority/audit.ts",
		],
	},
	{
		id: "theme-override",
		ownerSlice: "entities/theme-override",
		tables: ["theme_override"],
		writerPaths: [
			"entities/theme-override/migrations.ts",
			"entities/theme-override/repository.ts",
		],
	},
];

export const adapterPaths: readonly string[] = ["shared/adapters"];

export const infraPaths: readonly string[] = [
	"shared/store",
	"app/discovery",
	"app/daemon-lifecycle",
	"app/cli",
	"shared/git",
];
