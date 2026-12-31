import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export type AuroraPaths = {
	readonly configDir: string;
	readonly dataDir: string;
	readonly stateDir: string;
	readonly omarchyStateDir: string;
	readonly omarchyConfigDir: string;
	readonly profileDir: string;
	readonly piAuthPath: string;
};

export type PathAuditHook = (path: string) => void;

export function auditAuroraPath(path: string): void {
	const hook = (globalThis as { auroraPathAudit?: PathAuditHook }).auroraPathAudit;
	if (typeof hook === "function") {
		hook(path);
	}
}

function firstSet(...values: Array<string | undefined>): string | undefined {
	for (const value of values) {
		if (value !== undefined && value !== "") {
			return value;
		}
	}
	return undefined;
}

// Resolves every directory Aurora reads or writes from explicit env, then XDG, then the home
// default. The profile is the canonical realpath of dataDir, shared by the lock, discovery and store.
export function resolveAuroraPaths(
	env: Record<string, string | undefined> = process.env,
): AuroraPaths {
	const home = firstSet(env.HOME, homedir()) ?? homedir();
	const xdgConfigHome = firstSet(env.XDG_CONFIG_HOME) ?? join(home, ".config");
	const xdgDataHome = firstSet(env.XDG_DATA_HOME) ?? join(home, ".local", "share");
	const xdgStateHome = firstSet(env.XDG_STATE_HOME) ?? join(home, ".local", "state");

	const configDir = resolve(
		firstSet(env.AURORA_CONFIG_DIR) ?? join(xdgConfigHome, "aurora"),
	);
	const dataDir = resolve(firstSet(env.AURORA_DATA_DIR) ?? join(xdgDataHome, "aurora"));
	const stateDir = resolve(firstSet(env.AURORA_STATE_DIR) ?? join(xdgStateHome, "aurora"));
	const omarchyStateDir = resolve(
		firstSet(env.AURORA_OMARCHY_STATE_DIR) ?? join(xdgStateHome, "omarchy"),
	);
	const omarchyConfigDir = resolve(
		firstSet(env.AURORA_OMARCHY_CONFIG_DIR) ?? join(xdgConfigHome, "omarchy"),
	);
	const profileDir = existsSync(dataDir) ? realpathSync(dataDir) : dataDir;
	const piAuthPath = join(home, ".pi", "agent", "auth.json");

	const paths: AuroraPaths = {
		configDir,
		dataDir,
		stateDir,
		omarchyStateDir,
		omarchyConfigDir,
		profileDir,
		piAuthPath,
	};
	for (const path of [
		configDir,
		dataDir,
		stateDir,
		omarchyStateDir,
		omarchyConfigDir,
		profileDir,
		piAuthPath,
	]) {
		auditAuroraPath(path);
	}
	return paths;
}

export function nearestExistingAncestor(path: string): string {
	let current = resolve(path);
	while (!existsSync(current)) {
		const parent = resolve(current, "..");
		if (parent === current) {
			return current;
		}
		current = parent;
	}
	return current;
}
