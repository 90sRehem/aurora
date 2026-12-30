import { Database } from "bun:sqlite";
import { openStore, runMigrations } from "../../src/shared/store";

const profileDir = process.argv[2];
if (profileDir === undefined) {
	throw new Error("missing profileDir argument");
}
const storePath = `${profileDir}/aurora.sqlite`;
const seed = new Database(storePath, { create: true });
seed.exec("CREATE TABLE blob_holder (id INTEGER PRIMARY KEY, body BLOB NOT NULL);");
const insert = seed.query("INSERT INTO blob_holder (id, body) VALUES (1, ?)");
insert.run(new Uint8Array(64 * 1024 * 1024));
seed.close();

const store = openStore(storePath, 1);
runMigrations({
	store,
	migrations: [{ version: 1, name: "one", statements: ["CREATE TABLE one (id TEXT PRIMARY KEY);"] }],
	profileDir,
	instanceId: "killed-worker",
});
store.sqlite.close();
