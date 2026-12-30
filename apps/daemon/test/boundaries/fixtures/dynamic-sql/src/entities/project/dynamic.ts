export function runDynamic(
	db: { prepare(sql: string): unknown },
	queryText: string,
): unknown {
	return db.prepare(queryText);
}
