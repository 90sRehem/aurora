export function bad(exec: (sql: string) => void): void {
	exec("INSERT INTO project (id, name) VALUES ('p', 'n')");
}
