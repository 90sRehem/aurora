import { approvalMigrations, createApprovalOwners } from "../entities/approval";
import {
	authorityMigrations,
	authoritySessionMigrations,
	createAuthority,
} from "../entities/authority";
import { createProjectRepository, projectMigrations } from "../entities/project";
import {
	findActiveTurn,
	findSessionById,
	findTurnById,
	sessionMigrations,
	sessionWorktreeMigrations,
} from "../entities/session";
import { themeOverrideMigrations } from "../entities/theme-override";
import {
	createConfigService,
	getConfigRoute,
	getThemeRoute,
	updateThemeRoute,
} from "../features/config";
import { createGrantAuthority, grantCreateRoute, grantRevokeRoute } from "../features/grant-authority";
import {
	approvalEventsRoute,
	createApprovalQueueService,
	listApprovalsRoute,
	resolveApprovalRoute,
} from "../features/approval-queue";
import { createDaemonEventsRoute } from "../features/daemon-events";
import {
	createWorkspaceFilesService,
	fileContentRoute,
	listFilesRoute,
	sessionRootRoute,
} from "../features/workspace-files";
import {
	abortSessionRoute,
	closeSessionRoute,
	createPiSessionService,
	createSessionRoute,
	forkSessionRoute,
	listSessionsRoute,
	recoverApprovalsBeforeBind,
	recoverHandoffsBeforeBind,
	recoverSessionsBeforeBind,
	sendMessageRoute,
	handoffSessionRoute,
	runYourselfRoute,
	runYourselfResultRoute,
	listModelsRoute,
	sessionEventsRoute,
	updateSessionRoute,
	diffSessionRoute,
	worktreeDiscardRoute,
	worktreeReleaseRoute,
	type PiSessionService,
} from "../features/pi-session";
import {
	createRegisterProject,
	listProjectsRoute,
	registerProjectRoute,
} from "../features/register-project";
import {
	createPiAuthFileStore,
	createPiDurableExecutor,
	type AuroraToolRuntime,
	type ProviderExecutor,
	type ProviderRegistration,
} from "../shared/provider-executor";
import { initializeGitHardening } from "../shared/git";
import { createRedactor } from "../shared/redaction";
import { unitOfWork, type Migration, type Store } from "../shared/store";
import type { DaemonPrepareContext, DaemonPrepared } from "./daemon-lifecycle";

export function composedMigrations(): readonly Migration[] {
	return [
		...projectMigrations,
		...authorityMigrations,
		...themeOverrideMigrations,
		...sessionMigrations,
		...authoritySessionMigrations,
		...approvalMigrations,
		...sessionWorktreeMigrations,
	];
}

export function composedRecoveryHooks(): readonly ((store: Store) => void)[] {
	return [
		(store) => {
			const authority = createAuthority({ store });
			authority.recoverReserved();
			recoverSessionsBeforeBind(store, authority);
			recoverHandoffsBeforeBind(store, authority);
			recoverApprovalsBeforeBind(store, authority);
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
		initializeGitHardening({ env: process.env, profileDir: context.paths.profileDir });
		const redactor = createRedactor([context.token, ...environmentSecrets(process.env)]);
		const logger = (line: string): void => {
			context.logger(redactor.redact(line));
		};
		const authStore = createPiAuthFileStore({
			path: context.paths.piAuthPath,
			redactor,
		});
		authStore.preload();
		let sessionServiceRef: PiSessionService | null = null;
		let executorRef: ProviderExecutor | null = null;
		const toolRuntime: AuroraToolRuntime = {
			async gate(request) {
				if (sessionServiceRef === null) {
					return { kind: "block", reason: "executor_unavailable" };
				}
				return sessionServiceRef.toolGate(request);
			},
			async execute(request) {
				if (sessionServiceRef === null) {
					return { output: "executor_unavailable", isError: true };
				}
				return sessionServiceRef.toolExecute(request);
			},
		};
		const executor =
			composeOptions.executor ??
			createPiDurableExecutor({
				profileDir: context.profileDir,
				redactor,
				credentials: authStore,
				registerProviders: composeOptions.registerProviders,
				toolRuntime: () => toolRuntime,
				reconcileBeforeProviders: async () => {
					if (sessionServiceRef !== null && executorRef !== null) {
						await sessionServiceRef.reconcileRecovering(executorRef);
					}
				},
				now: context.now,
				logger,
			});
		executorRef = executor;
		const effectEligibility = {
			isEligible(query: {
				readonly sessionId: string | null;
				readonly turnId: string | null;
				readonly generation: string | null;
			}) {
				if (
					query.sessionId === null ||
					query.turnId === null ||
					query.generation === null
				) {
					return false;
				}
				if (query.generation !== executor.generation()) {
					return false;
				}
				const sessionId = query.sessionId;
				const turnId = query.turnId;
				return unitOfWork(context.store, (tx) => {
					const session = findSessionById(tx, sessionId);
					if (session === null || session.status !== "open") {
						return false;
					}
					const active = findActiveTurn(tx, sessionId);
					if (active === null || active.id !== turnId || active.status !== "running") {
						return false;
					}
					if (session.handoffTurnId === turnId) {
						return false;
					}
					const turn = findTurnById(tx, turnId);
					return turn !== null && turn.status === "running";
				});
			},
			ineligibilityReason(query: {
				readonly sessionId: string | null;
				readonly turnId: string | null;
				readonly generation: string | null;
			}) {
				if (query.sessionId === null || query.turnId === null) return null;
				const sessionId = query.sessionId;
				const turnId = query.turnId;
				return unitOfWork(context.store, (tx) => {
					const session = findSessionById(tx, sessionId);
					return session !== null && session.handoffTurnId === turnId
						? "handoff_tools_disabled"
						: null;
				});
			},
		};
		const authority = createAuthority({
			store: context.store,
			now: context.now,
			logger,
			effectEligibility,
			isSessionOpen: (tx, sessionId) => {
				const session = findSessionById(tx, sessionId);
				return session !== null && session.status === "open";
			},
			isStopping: () => !context.admission.isOpen(),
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
		const shutdownController = new AbortController();
		const piSessionService = createPiSessionService({
			store: context.store,
			authority,
			projectRepository,
			executor,
			redaction: redactor,
			shutdownSignal: shutdownController.signal,
			profileDir: context.paths.profileDir,
			isStopping: () => !context.admission.isOpen(),
			getWorktreeSettings: () => configService.getWorktreeSettings(),
			now: context.now,
			logger,
		});
		sessionServiceRef = piSessionService;
		const approvalOwners = createApprovalOwners();
		approvalOwners.register("session", {
			async deliver(approval, decision) {
				return sessionServiceRef === null
					? "failed"
					: sessionServiceRef.deliverApproval(approval, decision);
			},
			onDeliveryFailed(approval, outerTx) {
				sessionServiceRef?.markApprovalDeliveryFailed(approval, outerTx);
			},
		});
		const approvalQueueService = createApprovalQueueService({
			store: context.store,
			authority,
			owners: approvalOwners,
			redaction: redactor,
			hub: piSessionService.hub,
			effectEligibility,
			onApprovalChanged(sourceType, sourceId) {
				if (sourceType === "session") {
					piSessionService.notifySessionChanged(sourceId);
				}
			},
			now: context.now,
			logger,
		});
		let lastPublishedConfigRevision = 0;
		const filesService = createWorkspaceFilesService({
			store: context.store,
			redactor,
			paths: context.paths,
			getProjectsRoot: () => configService.getProjectsRoot(),
			probeLease: (session) => piSessionService.probeSessionLease(session),
			onWorktreeLost: (sessionId) => piSessionService.markSessionWorktreeLost(sessionId),
			logger,
		});
		const unsubscribeConfig = configService.onSnapshot((snapshot) => {
			if (snapshot.revision <= lastPublishedConfigRevision) {
				return;
			}
			lastPublishedConfigRevision = snapshot.revision;
			piSessionService.hub.publish("daemon", { event: "config", data: snapshot });
		});
		const unsubscribeSession = piSessionService.onSessionChanged((session) => {
			piSessionService.hub.publish("daemon", { event: "session", data: session });
		});
		context.admission.registerProbe("activeSessions", () => piSessionService.countActiveSessions());
		context.admission.registerProbe(
			"pendingApprovals",
			() => approvalQueueService.countPending(),
			{ blocksStop: false },
		);
		configService.loadInitial();
		configService.startWatching();
		context.registerShutdownHook(() => {
			unsubscribeConfig();
			unsubscribeSession();
			configService.stop();
			piSessionService.fence();
			piSessionService.closeStreams();
			shutdownController.abort();
		});
		context.registerShutdownHook(async (deadlineMs) => {
			await approvalQueueService.close(deadlineMs);
		});
		context.registerShutdownHook(async (deadlineMs) => {
			shutdownController.abort();
			await piSessionService.terminateShells(deadlineMs);
			await piSessionService.closeExecutor(Math.max(1, deadlineMs - Date.now()));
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
				abortSessionRoute(piSessionService),
				closeSessionRoute(piSessionService),
				handoffSessionRoute(piSessionService),
				runYourselfRoute(piSessionService),
				runYourselfResultRoute(piSessionService),
				listModelsRoute(piSessionService),
				forkSessionRoute(piSessionService),
				worktreeReleaseRoute(piSessionService),
				worktreeDiscardRoute(piSessionService),
				diffSessionRoute(piSessionService),
				listApprovalsRoute(approvalQueueService),
				resolveApprovalRoute(approvalQueueService),
				approvalEventsRoute(approvalQueueService),
				sendMessageRoute(piSessionService),
				sessionEventsRoute(piSessionService),
				createDaemonEventsRoute({
					hub: piSessionService.hub,
					redactor,
					getConfig: () => configService.getConfig(),
					getSessionsSnapshot: () => piSessionService.listSnapshotSessions(),
					countPendingApprovals: () => approvalQueueService.countPending(),
				}),
				listFilesRoute(filesService),
				fileContentRoute(filesService),
				sessionRootRoute(filesService),
			],
			redaction: {
				redactText: (text) => redactor.redact(text),
				redactValue: (value) => redactor.redactValue(value),
			},
			onListening: () => {
				void piSessionService
					.recoverWorktrees()
					.then(() => piSessionService.reconcileWorktrees())
					.catch((error: unknown) => {
						logger(
							`worktree_reconcile_failed: ${error instanceof Error ? error.message : String(error)}`,
						);
					});
				void executor.ready(shutdownController.signal).catch((error: unknown) => {
					const code =
						typeof error === "object" && error !== null && "code" in error
							? String((error as { code?: unknown }).code)
							: "";
					if (code === "executor_unavailable") {
						piSessionService.handleExecutorUnavailable();
					}
					logger(
						`executor_ready_failed: ${error instanceof Error ? error.message : String(error)}`,
					);
				});
			},
			onShutdownFence: () => {
				piSessionService.fence();
				piSessionService.closeStreams();
			},
		};
	};
}

export const composedPrepare = createComposedPrepare();
