import type { Migration } from "../shared/store";
import type { DaemonPrepareContext, DaemonPrepared } from "./daemon-lifecycle";

export function composedMigrations(): readonly Migration[] {
	return [];
}

export function composedRecoveryHooks(): readonly (() => void)[] {
	return [];
}

export function composedPrepare(_context: DaemonPrepareContext): DaemonPrepared {
	return {};
}
