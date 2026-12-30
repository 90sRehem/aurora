import { afterEach, beforeEach } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { nearestExistingAncestor } from "@aurora/runner";

let root = "";
let recorded: string[] = [];

function auditPath(path: string): void {
	recorded.push(path);
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "aurora-test-"));
	recorded = [];
	process.env.HOME = join(root, "home");
	process.env.XDG_DATA_HOME = join(root, "xdg-data");
	process.env.AURORA_CONFIG_DIR = join(root, "config");
	process.env.AURORA_DATA_DIR = join(root, "data");
	process.env.AURORA_STATE_DIR = join(root, "state");
	process.env.AURORA_OMARCHY_STATE_DIR = join(root, "omarchy-state");
	process.env.AURORA_OMARCHY_CONFIG_DIR = join(root, "omarchy-config");
	process.env.AURORA_TEST_ROOT = root;
	(globalThis as { auroraPathAudit?: (path: string) => void }).auroraPathAudit = auditPath;
});

afterEach(() => {
	let failure: Error | null = null;
	try {
		const realRoot = realpathSync(root);
		for (const path of new Set(recorded)) {
			const ancestor = nearestExistingAncestor(path);
			const realAncestor = realpathSync(ancestor);
			const inside =
				realAncestor === realRoot || realAncestor.startsWith(`${realRoot}${sep}`);
			if (!inside) {
				failure = new Error(
					`path escape: ${resolve(path)} resolves to ${realAncestor}, outside ${realRoot}`,
				);
				break;
			}
		}
	} catch (error) {
		failure = error instanceof Error ? error : new Error(String(error));
	}
	delete (globalThis as { auroraPathAudit?: (path: string) => void }).auroraPathAudit;
	try {
		rmSync(root, { recursive: true, force: true });
	} catch {
		// Cleanup failure must not hide the assertion result.
	}
	if (failure !== null) {
		throw failure;
	}
});
