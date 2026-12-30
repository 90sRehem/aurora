import { authorityMigrations, createAuthority } from "../entities/authority";
import { createProjectRepository, projectMigrations } from "../entities/project";
import { themeOverrideMigrations } from "../entities/theme-override";
import {
	createConfigService,
	getConfigRoute,
	getThemeRoute,
	updateThemeRoute,
} from "../features/config";
import { createGrantAuthority, grantCreateRoute, grantRevokeRoute } from "../features/grant-authority";
import {
	createRegisterProject,
	listProjectsRoute,
	registerProjectRoute,
} from "../features/register-project";
import type { Migration, Store } from "../shared/store";
import type { DaemonPrepareContext, DaemonPrepared } from "./daemon-lifecycle";

export function composedMigrations(): readonly Migration[] {
	return [...projectMigrations, ...authorityMigrations, ...themeOverrideMigrations];
}

export function composedRecoveryHooks(): readonly ((store: Store) => void)[] {
	return [
		(store) => {
			const authority = createAuthority({ store });
			authority.recoverReserved();
		},
	];
}

export function composedPrepare(context: DaemonPrepareContext): DaemonPrepared {
	const authority = createAuthority({
		store: context.store,
		now: context.now,
		logger: context.logger,
	});
	const projectRepository = createProjectRepository();
	const projectService = createRegisterProject({
		store: context.store,
		authority,
		now: context.now,
		logger: context.logger,
	});
	const grantService = createGrantAuthority({
		store: context.store,
		projectRepository,
		authority,
		now: context.now,
		logger: context.logger,
	});
	const configService = createConfigService({
		paths: context.paths,
		now: context.now,
		store: context.store,
		authority,
		logger: context.logger,
	});
	configService.loadInitial();
	configService.startWatching();
	context.registerShutdownHook(() => {
		configService.stop();
	});
	return {
		routes: [
			listProjectsRoute(projectService),
			registerProjectRoute(projectService),
			grantCreateRoute(grantService),
			grantRevokeRoute(grantService),
			getConfigRoute(configService),
			getThemeRoute(configService),
			updateThemeRoute(configService),
		],
	};
}
