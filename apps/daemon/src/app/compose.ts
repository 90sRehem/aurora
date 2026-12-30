import { authorityMigrations, createAuthority } from "../entities/authority";
import { createProjectRepository, projectMigrations } from "../entities/project";
import { sessionMigrations } from "../entities/session";
import {
	createPiSessionService,
	createSessionRoute,
	listSessionsRoute,
	sendMessageRoute,
	sessionEventsRoute,
	updateSessionRoute,
} from "../features/pi-session";
import { createRedactor } from "../shared/redaction";
import {
	createPiAuthFileStore,
	createPiDurableExecutor,
	type ProviderExecutor,
	type ProviderRegistration,
} from "../shared/provider-executor";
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
	return [
		...projectMigrations,
		...authorityMigrations,
		...themeOverrideMigrations,
		...sessionMigrations,
	];
}

export function composedRecoveryHooks(): readonly ((store: Store) => void)[] {
	return [
		(store) => {
			const authority = createAuthority({ store });
			authority.recoverReserved();
		},
	];
}

function environmentSecrets(env: Record<string, string | undefined>): readonly string[] {
	const secrets: string[] = [];
	for (const [name, value] of Object.entries(env)) {
		if (
			value !== undefined &&
			value.length >= 8 &&
			/(?:^|_)(?:API_KEY|TOKEN|KEY)$/.test(name)
		) {
			secrets.push(value);
		}
	}
	return secrets;
}

export type ComposeOptions = {
	readonly registerProviders?: ProviderRegistration;
	readonly executor?: ProviderExecutor;
};

export function createComposedPrepare(
	composeOptions: ComposeOptions = {},
): (context: DaemonPrepareContext) => DaemonPrepared {
	return function composedPrepare(context: DaemonPrepareContext): DaemonPrepared {
		const redactor = createRedactor([context.token, ...environmentSecrets(process.env)]);
		const logger = (line: string): void => {
			context.logger(redactor.redact(line));
		};
		const authority = createAuthority({
			store: context.store,
			now: context.now,
			logger,
		});
		const projectRepository = createProjectRepository();
		const projectService = createRegisterProject({
			store: context.store,
			authority,
			now: context.now,
			logger,
		});
		const grantService = createGrantAuthority({
			store: context.store,
			projectRepository,
			authority,
			now: context.now,
			logger,
		});
		const configService = createConfigService({
			paths: context.paths,
			now: context.now,
			store: context.store,
			authority,
			logger,
		});
		const authStore = createPiAuthFileStore({
			path: context.paths.piAuthPath,
			redactor,
		});
		authStore.preload();
		const executor =
			composeOptions.executor ??
			createPiDurableExecutor({
				profileDir: context.profileDir,
				redactor,
				credentials: authStore,
				registerProviders: composeOptions.registerProviders,
				now: context.now,
				logger,
			});
		const piSessionService = createPiSessionService({
			store: context.store,
			authority,
			projectRepository,
			executor,
			redaction: redactor,
			now: context.now,
			logger,
		});
		context.admission.registerProbe("activeSessions", () => piSessionService.countActiveSessions());
		configService.loadInitial();
		configService.startWatching();
		const readyController = new AbortController();
		context.registerShutdownHook(() => {
			configService.stop();
		});
		context.registerShutdownHook(async (deadlineMs) => {
			readyController.abort();
			await piSessionService.closeExecutor(Math.max(1, deadlineMs));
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
				listSessionsRoute(piSessionService),
				createSessionRoute(piSessionService),
				updateSessionRoute(piSessionService),
				sendMessageRoute(piSessionService),
				sessionEventsRoute(piSessionService),
			],
			redaction: {
				redactText: (text) => redactor.redact(text),
				redactValue: (value) => redactor.redactValue(value),
			},
			onListening: () => {
				void executor.ready(readyController.signal).catch((error: unknown) => {
					logger(
						`executor_ready_failed: ${error instanceof Error ? error.message : String(error)}`,
					);
				});
			},
		};
	};
}

export const composedPrepare = createComposedPrepare();
