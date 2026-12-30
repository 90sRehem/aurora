import { asc, eq } from "drizzle-orm";
import { assertEffectContextOpen, type EffectContext } from "../../shared/effect-context";
import type { TxScope } from "../../shared/store";
import { project, type ProjectRow } from "./schema";

export type Project = {
	readonly id: string;
	readonly name: string;
	readonly rootPath: string;
	readonly rootIdentity: string;
	readonly defaultBranch: string;
	readonly approvalPolicy: "ask" | "auto_workspace";
	readonly status: "active" | "paused" | "archived";
	readonly createdAt: string;
};

export type NewProject = Omit<Project, "status">;

export type ProjectRepository = {
	insert(ctx: EffectContext, tx: TxScope, row: NewProject): void;
	findByName(tx: TxScope, name: string): Project | null;
	findByRootPath(tx: TxScope, rootPath: string): Project | null;
	findById(tx: TxScope, id: string): Project | null;
	list(tx: TxScope): readonly Project[];
};

function toProject(row: ProjectRow): Project {
	return {
		id: row.id,
		name: row.name,
		rootPath: row.rootPath,
		rootIdentity: row.rootIdentity,
		defaultBranch: row.defaultBranch,
		approvalPolicy: row.approvalPolicy,
		status: row.status,
		createdAt: row.createdAt,
	};
}

export function insertProject(ctx: EffectContext, tx: TxScope, row: NewProject): void {
	assertEffectContextOpen(ctx);
	tx.db
		.insert(project)
		.values({
			id: row.id,
			name: row.name,
			rootPath: row.rootPath,
			rootIdentity: row.rootIdentity,
			defaultBranch: row.defaultBranch,
			approvalPolicy: row.approvalPolicy,
			status: "active",
			createdAt: row.createdAt,
		})
		.run();
}

export function findProjectByName(tx: TxScope, name: string): Project | null {
	const row = tx.db.select().from(project).where(eq(project.name, name)).get();
	return row === undefined ? null : toProject(row);
}

export function findProjectByRootPath(tx: TxScope, rootPath: string): Project | null {
	const row = tx.db.select().from(project).where(eq(project.rootPath, rootPath)).get();
	return row === undefined ? null : toProject(row);
}

export function findProjectById(tx: TxScope, id: string): Project | null {
	const row = tx.db.select().from(project).where(eq(project.id, id)).get();
	return row === undefined ? null : toProject(row);
}

export function listProjects(tx: TxScope): readonly Project[] {
	const rows = tx.db
		.select()
		.from(project)
		.orderBy(asc(project.createdAt), asc(project.id))
		.all();
	return rows.map(toProject);
}

export function createProjectRepository(): ProjectRepository {
	return {
		insert: insertProject,
		findByName: findProjectByName,
		findByRootPath: findProjectByRootPath,
		findById: findProjectById,
		list: listProjects,
	};
}
