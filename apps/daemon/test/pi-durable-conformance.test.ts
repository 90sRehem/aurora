import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { registerStorageConformance } from "@earendil-works/pi-durable/testing";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

registerStorageConformance(
	{ describe, expect, it: test },
	"openNodeSqliteStorage under Bun 1.5.0",
	async (use) => {
		const dir = await mkdtemp(join(tmpdir(), "aurora-conformance-"));
		const storage = await openNodeSqliteStorage(join(dir, "conformance.db"));
		try {
			await use(storage);
		} finally {
			await storage.close(BACKGROUND_CONTEXT);
			await rm(dir, { recursive: true, force: true });
		}
	},
);
