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
import { createRefusingExecutor } from "../shared/provider-executor";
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

export function composedPrepare(context: DaemonPrepareContext): DaemonPrepared {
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
	const piSessionService = createPiSessionService({
		store: context.store,
		authority,
		projectRepository,
		executor: createRefusingExecutor(),
		redaction: redactor,
		now: context.now,
		logger,
	});
	context.admission.registerProbe("activeSessions", () => piSessionService.countActiveSessions());
	configService.loadInitial();
	configService.startWatching();
	context.registerShutdownHook(() => {
		configService.stop();
	});
	context.registerShutdownHook(async () => {
		await piSessionService.closeExecutor(1000);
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
	};
}
