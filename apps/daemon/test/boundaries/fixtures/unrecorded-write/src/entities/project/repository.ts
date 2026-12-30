import { project } from "./schema";

export function unrecorded(tx: {
	db: { insert(table: unknown): { values(v: unknown): { run(): void } } };
}): void {
	tx.db.insert(project).values({}).run();
}
