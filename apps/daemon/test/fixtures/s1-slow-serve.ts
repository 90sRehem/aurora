import { resolveAuroraPaths } from "@aurora/runner";
import { resolveDaemonPort, startDaemon } from "../../src/app/daemon-lifecycle";
import { jsonResponse } from "../../src/shared/http";

const slowStatement =
	"WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt WHERE x < 12000000) SELECT count(*) FROM cnt;";

try {
	const paths = resolveAuroraPaths(process.env);
	const port = resolveDaemonPort(process.env);
	const daemon = startDaemon({
		paths,
		port,
		migrations: [
			{
				version: 1,
				name: "fixture_slow",
				statements: [
					"CREATE TABLE fixture_schema (id TEXT PRIMARY KEY);",
					slowStatement,
				],
			},
		],
		prepare: (context) => {
			return {
				routes: [
					{
						method: "GET",
						path: "/api/fixture/schema",
						handler: () => {
							const rows = context.store.sqlite
								.query(
									"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name;",
								)
								.all() as Array<{ name: string }>;
							return jsonResponse(200, {
								tables: rows.map((row) => row.name),
							});
						},
					},
				],
			};
		},
	});
	await daemon.whenStopped;
	process.exit(0);
} catch (error) {
	const code =
		typeof error === "object" && error !== null && "code" in error
			? String((error as { code: unknown }).code)
			: "startup_failed";
	const exitCode =
		typeof error === "object" && error !== null && "exitCode" in error
			? Number((error as { exitCode: unknown }).exitCode)
			: 1;
	const message = error instanceof Error ? error.message : String(error);
	process.stderr.write(`error ${code}: ${message}\n`);
	process.exit(Number.isInteger(exitCode) ? exitCode : 1);
}
