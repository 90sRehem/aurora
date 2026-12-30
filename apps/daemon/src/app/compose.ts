import { authorityMigrations, createAuthority } from "../entities/authority";
import { projectMigrations } from "../entities/project";
import {
	createRegisterProject,
	listProjectsRoute,
	registerProjectRoute,
} from "../features/register-project";
import type { Migration } from "../shared/store";
import type { DaemonPrepareContext, DaemonPrepared } from "./daemon-lifecycle";

export function composedMigrations(): readonly Migration[] {
	return [...projectMigrations, ...authorityMigrations];
}

export function composedRecoveryHooks(): readonly (() => void)[] {
	return [];
}

export function composedPrepare(context: DaemonPrepareContext): DaemonPrepared {
	const authority = createAuthority({ store: context.store, now: context.now });
	const service = createRegisterProject({
		store: context.store,
		authority,
		now: context.now,
	});
	return {
		routes: [listProjectsRoute(service), registerProjectRoute(service)],
	};
}
