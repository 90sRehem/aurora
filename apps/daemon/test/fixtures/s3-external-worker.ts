import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAuthority } from "../../src/entities/authority";
import { openStore } from "../../src/shared/store";
import { composedMigrations } from "../../src/app/compose";

const profileDir = process.argv[2];
const projectId = process.argv[3];
const mode = process.argv[4];
const markerPath = process.argv[5];
const externalPath = process.argv[6];
if (
	profileDir === undefined ||
	projectId === undefined ||
	mode === undefined ||
	markerPath === undefined ||
	externalPath === undefined
) {
	throw new Error("missing worker arguments");
}

const store = openStore(join(profileDir, "aurora.sqlite"), composedMigrations().length);
const authority = createAuthority({ store });
setInterval(() => {}, 1000);

await authority.runExternal(
	"repo.write",
	{
		origin: "session",
		projectId,
		sessionId: "ses_1",
		target: "file.txt",
		path: "file.txt",
	},
	async () => {
		if (mode === "after-external") {
			appendFileSync(externalPath, "committed\n", "utf8");
		}
		writeFileSync(markerPath, "entered", "utf8");
		await new Promise(() => {});
		return "never";
	},
);
