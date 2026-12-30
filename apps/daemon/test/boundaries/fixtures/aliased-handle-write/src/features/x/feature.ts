import { project } from "../../entities/project/schema";

export function bad(db: { insert(table: unknown): { values(v: unknown): { run(): void } } }): void {
	const t = db;
	t.insert(project).values({}).run();
}
