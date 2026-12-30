export function bad(db: { readonly run: (sql: string) => unknown }): void {
	db.run("INSERT INTO auth_grant (id) VALUES ('x')");
}
