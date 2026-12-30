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
		id: "approval-request",
		ownerSlice: "entities/approval",
		tables: ["approval_request"],
		writerPaths: [
			"entities/approval/migrations.ts",
			"entities/approval/repository.ts",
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
		id: "session",
		ownerSlice: "entities/session",
		tables: ["session", "session_turn", "session_entry"],
		writerPaths: [
			"entities/session/migrations.ts",
			"entities/session/repository.ts",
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

export const adapterPaths: readonly string[] = [
	"shared/adapters/index.ts",
	"shared/adapters/shell-runner.ts",
	"shared/adapters/worktree-pool.ts",
];

export const infraPaths: readonly string[] = [
	"shared/store/index.ts",
	"app/discovery.ts",
	"app/daemon-lifecycle.ts",
	"app/cli.ts",
	"shared/git/index.ts",
	"shared/executor-storage.ts",
];
