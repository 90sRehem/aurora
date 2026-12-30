import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createModels, type CredentialStore, type MutableModels } from "@earendil-works/pi-ai";
import { opencodeGoProvider } from "@earendil-works/pi-ai/providers/opencode-go";
import {
	ConversationBusy,
	ConversationIdle,
	createRegistry,
	Harness,
	type Conversation,
	type ConversationId,
	type ConversationView,
	type EntryId,
	type EntryRecord,
	type Report,
	type Submission,
	type TaskId,
} from "@earendil-works/pi-durable";
import type { ConversationWatch, Extension, ToolRegistration } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { sanitizeMessage } from "../../errors";
import { newInstanceId } from "../../ids";
import { prepareExecutorDirectory, restrictExecutorFileMode } from "../../executor-storage";
import type { Redactor } from "../../redaction";
import type {
	AuroraToolRuntime,
	ExecutorEntry,
	ExecutorEntryInput,
	ExecutorEntryPart,
	ModelInfo,
	OpenConversationInput,
	PreflightResult,
	ProviderExecutor,
	StartTurnInput,
	ToolGateDecision,
	ToolGateDelivery,
	ToolGateReference,
	TurnSink,
} from "../index";
import {
	AuroraApprovalDecision,
	createAuroraExtension,
	type AuroraToolHooks,
} from "./tools";

export type AuroraCredentialStore = CredentialStore & {
	expiryFlagged?(providerId: string): boolean;
	commandKeyProvider?(providerId: string): boolean;
	oauthExpiring?(providerId: string): boolean;
	clearExpiryFlag?(providerId: string): void;
	preloadSecrets?(): Promise<void>;
};

export type ProviderRegistration = (models: MutableModels) => void;

export type PiDurableExecutorOptions = {
	readonly profileDir: string;
	readonly redactor: Redactor;
	readonly credentials: AuroraCredentialStore;
	readonly logger?: (line: string) => void;
	readonly now?: () => Date;
	readonly instanceId?: string;
	readonly scrubBudgetMs?: number;
	readonly registerProviders?: ProviderRegistration;
	readonly tools?: readonly ToolRegistration[];
	readonly toolRuntime?: () => AuroraToolRuntime | null;
	readonly toolHooks?: AuroraToolHooks;
	readonly reconcileBeforeProviders?: () => Promise<void> | void;
};

type ActiveTurn = {
	readonly conversationId: number;
	readonly turnId: string;
	readonly execKey: string;
	readonly modelRef: string;
	readonly sink: TurnSink;
	lastSeenEntryId: number;
	lastFragmentText: string;
	watch: ConversationWatch | null;
	settled: boolean;
};

type WatchCall = {
	readonly kind: "value";
	readonly value: ConversationView;
} | {
	readonly kind: "failed";
	readonly error: unknown;
};

const DEFAULT_SCRUB_BUDGET_MS = 30000;
const PREVIEW_LIMIT = 4096;
const ARG_PREVIEW_LIMIT = 500;

function errorWithCode(code: string, message: string): Error & { code: string } {
	const error = new Error(message) as Error & { code: string };
	error.code = code;
	return error;
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function parseModelRef(modelRef: string): { provider: string; modelId: string } | null {
	const slash = modelRef.indexOf("/");
	if (slash <= 0 || slash === modelRef.length - 1) {
		return null;
	}
	return {
		provider: modelRef.slice(0, slash),
		modelId: modelRef.slice(slash + 1),
	};
}

function modelInfoOf(
	model: {
		readonly id: string;
		readonly name: string;
		readonly provider: string;
		readonly contextWindow: number;
		readonly reasoning?: boolean;
		readonly thinkingLevelMap?: Record<string, unknown>;
	},
	available: boolean,
): ModelInfo {
	const levels: ("low" | "medium" | "high")[] = [];
	for (const level of ["low", "medium", "high"] as const) {
		if (model.thinkingLevelMap === undefined || model.thinkingLevelMap[level] !== null) {
			levels.push(level);
		}
	}
	return {
		ref: `${model.provider}/${model.id}`,
		name: model.name,
		provider: model.provider,
		contextWindow: model.contextWindow,
		reasoning: model.reasoning === true,
		thinkingLevels: levels,
		available,
	};
}

function contentText(content: unknown): string {
	if (typeof content === "string") {
		return content;
	}
	if (!Array.isArray(content)) {
		return "";
	}
	const pieces: string[] = [];
	for (const block of content) {
		const record = asRecord(block);
		if (record !== null && record.type === "text" && typeof record.text === "string") {
			pieces.push(record.text);
		}
	}
	return pieces.join("");
}

function assistantText(message: Record<string, unknown>): string {
	return contentText(message.content);
}

function envAuthContext(): {
	env(name: string): Promise<string | undefined>;
	fileExists(path: string): Promise<boolean>;
} {
	return {
		env: async (name) => process.env[name],
		fileExists: async () => false,
	};
}

export function createPiDurableExecutor(options: PiDurableExecutorOptions): ProviderExecutor {
	const profileDir = options.profileDir;
	const redactor = options.redactor;
	const logger = options.logger ?? (() => {});
	const instanceId = options.instanceId ?? newInstanceId();
	const scrubBudgetMs = options.scrubBudgetMs ?? DEFAULT_SCRUB_BUDGET_MS;
	const context = BACKGROUND_CONTEXT;
	const models: MutableModels = createModels({ credentials: options.credentials });
	let extension: Extension | null = null;
	let harness: Harness | null = null;
	let status: "idle" | "starting" | "ready" | "unavailable" | "closed" = "idle";
	let readyPromise: Promise<void> | null = null;
	let readyError: Error | null = null;
	let generationCounter = 0;
	let currentGeneration = "";
	let shuttingDown = false;
	const activeTurns = new Map<number, ActiveTurn>();
	const activeByTurn = new Map<string, ActiveTurn>();

	function log(line: string): void {
		logger(sanitizeMessage(redactor.redact(line)));
	}

	function currentProviderRegistration(target: MutableModels): void {
		if (options.registerProviders !== undefined) {
			options.registerProviders(target);
			return;
		}
		target.setProvider(opencodeGoProvider());
	}

	function clearActiveTurnsForLoss(): void {
		for (const active of Array.from(activeTurns.values())) {
			if (!active.settled) {
				active.settled = true;
				try {
					active.sink.settled(active.turnId, { kind: "lost" });
				} catch (error) {
					log(`lost_settle_failed: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			if (active.watch !== null) {
				void active.watch.stop().catch(() => {});
				active.watch = null;
			}
			activeTurns.delete(active.conversationId);
			activeByTurn.delete(active.turnId);
		}
	}

	async function reopenAfterFailure(): Promise<void> {
		clearActiveTurnsForLoss();
		status = "starting";
		readyError = null;
		harness = null;
		try {
			readyPromise = openAndScrub();
			await readyPromise;
		} catch (error) {
			status = "unavailable";
			readyError =
				error instanceof Error && "code" in error && (error as { code?: unknown }).code === "executor_unavailable"
					? error
					: errorWithCode("executor_unavailable", "The executor could not start.");
			throw readyError;
		}
	}

	function handleReport(report: Report): void {
		if (report.kind === "storage_failed") {
			log("executor_session_failed");
			if (!shuttingDown) {
				readyPromise = null;
				void reopenAfterFailure().catch(() => {});
			}
			return;
		}
		if (report.kind === "host_error" || report.kind === "extension_error" || report.kind === "task_faulted") {
			const message = report.error instanceof Error ? report.error.message : String(report.error);
			log(`pi_report_${report.kind}: ${message}`);
		}
	}

	async function withBudget<T>(work: Promise<T>): Promise<T> {
		let timer: ReturnType<typeof setTimeout> | null = null;
		const timeout = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => {
				reject(errorWithCode("executor_unavailable", "The executor scrub exceeded its budget."));
			}, scrubBudgetMs);
		});
		try {
			return await Promise.race([work, timeout]);
		} finally {
			if (timer !== null) {
				clearTimeout(timer);
			}
		}
	}

	async function runScrub(guard: { cancelled: boolean }): Promise<void> {
		const { dbPath } = prepareExecutorDirectory(profileDir);
		models.clearProviders();
		await options.credentials.preloadSecrets?.();
		if (guard.cancelled || shuttingDown) {
			return;
		}
		const storage = await openNodeSqliteStorage(dbPath, { prefix: "pi_" });
		restrictExecutorFileMode(dbPath);
		const localExtension = createAuroraExtension({
			redactor,
			tools: options.tools,
			toolRuntime: options.toolRuntime?.() ?? null,
			toolHooks: options.toolHooks,
			onRunEnd: (conversationId, end, api, hookContext) =>
				handleRunEnd(conversationId, end, api, hookContext),
		});
		const localRegistry = createRegistry();
		localRegistry.install(localExtension);
		const opened = await Harness.open(
			storage,
			{
				models: () => models,
				registry: localRegistry,
				settings: {
					afterFailedRun: "withdraw",
					retry: { maxRetries: 0, baseDelayMs: 0, maxAgentDelayMs: 0 },
				},
				onReport: handleReport,
			},
			context,
		);
		if (guard.cancelled || shuttingDown) {
			await opened.close(context).catch(() => undefined);
			return;
		}
			const inspection = await opened.inspect(context);
			const conversationIds = new Set<number>();
			for (const task of inspection.tasks) {
				conversationIds.add(task.record.conversationId);
			}
			for (const submission of inspection.submissions) {
				conversationIds.add(submission.conversationId);
			}
			for (const conversationId of conversationIds) {
				const conversation = await opened.conversation(
					conversationId as ConversationId,
					context,
				);
				if (conversation !== undefined) {
					await conversation.abort(context);
				}
			}
			await opened.waitForIdle(context);
			const second = await opened.inspect(context);
			if (second.tasks.length > 0 || second.submissions.length > 0) {
				throw errorWithCode("executor_unavailable", "Prior executor work remained after the scrub.");
			}
			if (options.reconcileBeforeProviders !== undefined) {
				await options.reconcileBeforeProviders();
			}
			if (guard.cancelled || shuttingDown) {
				await opened.close(context).catch(() => undefined);
				return;
			}
			extension = localExtension;
			harness = opened;
			currentProviderRegistration(models);
			generationCounter += 1;
			currentGeneration = `${instanceId}:${generationCounter}`;
			status = "ready";
	}

	async function openAndScrub(): Promise<void> {
		const guard = { cancelled: false };
		try {
			await withBudget(runScrub(guard));
		} catch (error) {
			guard.cancelled = true;
			status = "unavailable";
			harness = null;
			if (error instanceof Error && "code" in error && (error as { code?: unknown }).code === "executor_unavailable") {
				throw error;
			}
			throw errorWithCode(
				"executor_unavailable",
				error instanceof Error ? error.message : "The executor could not start.",
			);
		}
	}

	function ensureReadyPromise(): Promise<void> {
		if (status === "ready" && readyPromise !== null) {
			return readyPromise;
		}
		if (status === "unavailable" && readyError !== null) {
			return Promise.reject(readyError);
		}
		if (readyPromise === null) {
			status = "starting";
			readyPromise = openAndScrub().catch((error: unknown) => {
				const failure =
					error instanceof Error && "code" in error && (error as { code?: unknown }).code === "executor_unavailable"
						? error
						: errorWithCode(
								"executor_unavailable",
								error instanceof Error ? error.message : "The executor could not start.",
							);
				readyError = failure;
				throw failure;
			});
		}
		return readyPromise;
	}


	async function preflight(
		modelRef: string,
		thinkingLevel: StartTurnInput["thinkingLevel"],
	): Promise<PreflightResult> {
		if (status !== "ready") {
			return { ok: false, code: "provider_not_configured", detail: "executor_unavailable" };
		}
		const parsed = parseModelRef(modelRef);
		if (parsed === null) {
			return { ok: false, code: "provider_not_configured", detail: "unknown_model" };
		}
		const model = models.getModel(parsed.provider, parsed.modelId);
		if (model === undefined) {
			return { ok: false, code: "provider_not_configured", detail: "unknown_model" };
		}
		const thinkingMap = (model as { thinkingLevelMap?: Record<string, unknown> }).thinkingLevelMap;
		if (thinkingMap !== undefined && thinkingMap[thinkingLevel] === null) {
			return { ok: false, code: "provider_not_configured", detail: "thinking_level_unsupported" };
		}
		let credential;
		try {
			credential = await options.credentials.read(parsed.provider);
		} catch {
			return { ok: false, code: "provider_not_configured", detail: "auth_unreadable" };
		}
		if (options.credentials.commandKeyProvider?.(parsed.provider) === true) {
			return { ok: false, code: "provider_not_configured", detail: "command_key_unsupported" };
		}
		if (credential !== undefined) {
			if (credential.type === "api_key") {
				if (typeof credential.key === "string" && credential.key.startsWith("!")) {
					return { ok: false, code: "provider_not_configured", detail: "command_key_unsupported" };
				}
				if (typeof credential.key === "string" && credential.key.length > 0) {
					options.credentials.clearExpiryFlag?.(parsed.provider);
					return { ok: true };
				}
			}
			if (credential.type === "oauth") {
				const expires = typeof credential.expires === "number" ? credential.expires : 0;
				const expiring =
					options.credentials.oauthExpiring?.(parsed.provider) === true ||
					(options.now ?? (() => new Date()))().getTime() + 5 * 60 * 1000 >= expires;
				if (expiring) {
					return { ok: false, code: "provider_auth_expired", detail: "oauth_expiring" };
				}
				options.credentials.clearExpiryFlag?.(parsed.provider);
				return { ok: true };
			}
		}
		const provider = models.getProvider(parsed.provider);
		if (provider?.auth.apiKey !== undefined) {
			try {
				const resolved = await provider.auth.apiKey.resolve({
					ctx: envAuthContext(),
					credential: undefined,
					signal: AbortSignal.timeout(1000),
				});
				if (resolved !== undefined) {
					options.credentials.clearExpiryFlag?.(parsed.provider);
					return { ok: true };
				}
			} catch {
				return { ok: false, code: "provider_not_configured", detail: "auth_unreadable" };
			}
		}
		return { ok: false, code: "provider_not_configured", detail: "no_credential" };
	}

	function mapPartsFromEntry(entry: EntryRecord): ExecutorEntryInput | null {
		const record = entry as unknown as Record<string, unknown>;
		const kind = typeof record.kind === "string" ? record.kind : "";
		const data = asRecord(record.data);
		const modelMessages = Array.isArray(record.model) ? record.model : [];
		const parts: ExecutorEntryPart[] = [];
		let execKey: string | undefined;
		let requestId: string | undefined;
		let turnId: string | undefined;
		if (kind === "aurora.user") {
			if (data !== null && typeof data.execKey === "string") {
				execKey = data.execKey;
			}
			if (data !== null && typeof data.requestId === "string") {
				requestId = data.requestId;
			}
			if (data !== null && typeof data.turnId === "string") {
				turnId = data.turnId;
			}
			const first = asRecord(modelMessages[0]);
			const text = first === null ? "" : contentText(first.content);
			parts.push({
				role: "user",
				kind: "message",
				payload: { text: redactor.redact(text) },
			});
		} else if (kind === "pi.assistant") {
			const message = asRecord(modelMessages[0]);
			if (message === null) {
				return null;
			}
			const stopReason = message.stopReason;
			if (stopReason === "aborted") {
				const text = redactor.redact(assistantText(message));
				parts.push({
					role: "assistant",
					kind: "interrupt",
					partial: true,
					payload: { text, partial: true },
				});
			} else if (stopReason !== "error") {
				const content = Array.isArray(message.content) ? message.content : [];
				for (const block of content) {
					const item = asRecord(block);
					if (item === null) {
						continue;
					}
					if (item.type === "text" && typeof item.text === "string") {
						parts.push({
							role: "assistant",
							kind: "message",
							payload: { text: redactor.redact(item.text) },
						});
					} else if (item.type === "toolCall") {
						const argsJson = JSON.stringify(item.arguments ?? {});
						const preview = redactor.redact(argsJson).slice(0, ARG_PREVIEW_LIMIT);
						parts.push({
							role: "assistant",
							kind: "tool_call",
							payload: {
								callId: typeof item.id === "string" ? item.id : "",
								tool: typeof item.name === "string" ? item.name : "",
								argsPreview: preview,
							},
						});
					}
				}
			}
		} else if (kind === "pi.tool-result") {
			const message = asRecord(modelMessages[0]);
			if (message === null) {
				return null;
			}
			const full = redactor.redact(contentText(message.content));
			const truncated = full.length > PREVIEW_LIMIT;
			parts.push({
				role: "tool",
				kind: "tool_result",
				payload: {
					callId: typeof message.toolCallId === "string" ? message.toolCallId : "",
					isError: message.isError === true,
					outputPreview: truncated ? full.slice(0, PREVIEW_LIMIT) : full,
					truncated,
				},
			});
		}
		if (parts.length === 0) {
			return null;
		}
		return {
			executorEntryId: String(entry.id),
			parts,
			...(execKey === undefined ? {} : { execKey }),
			...(requestId === undefined ? {} : { requestId }),
			...(turnId === undefined ? {} : { turnId }),
		};
	}

	function processEntry(active: ActiveTurn, entry: EntryRecord): void {
		const entryId = Number(entry.id);
		if (!Number.isFinite(entryId) || entryId <= active.lastSeenEntryId) {
			return;
		}
		active.lastSeenEntryId = entryId;
		const mapped = mapPartsFromEntry(entry);
		if (mapped === null) {
			return;
		}
		try {
			active.sink.entry(active.turnId, mapped);
		} catch (error) {
			log(`entry_projection_failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	function processView(active: ActiveTurn, view: ConversationView): void {
		for (const entry of view.entries) {
			processEntry(active, entry);
		}
		const live = asRecord(view.docs["pi.live"]);
		const generation = live === null ? null : asRecord(live.generation);
		const message = generation === null ? null : asRecord(generation.message);
		if (message !== null) {
			const text = assistantText(message);
			if (text !== active.lastFragmentText) {
				active.lastFragmentText = text;
				if (text.length > 0) {
					try {
						active.sink.fragment(active.turnId, text);
					} catch (error) {
						log(`fragment_projection_failed: ${error instanceof Error ? error.message : String(error)}`);
					}
				}
			}
		}
		const tools = live === null || !Array.isArray(live.tools) ? [] : live.tools;
		for (const rawSlot of tools) {
			const slot = asRecord(rawSlot);
			if (slot === null) {
				continue;
			}
			const statusValue = typeof slot.status === "string" ? slot.status : "";
			const callId = typeof slot.callId === "string" ? slot.callId : "";
			const name = typeof slot.name === "string" ? slot.name : "";
			if (callId === "" || name === "") {
				continue;
			}
			const mappedStatus =
				statusValue === "sleeping" || statusValue === "waiting"
					? "awaiting_approval"
					: statusValue === "running"
						? "running"
						: statusValue === "done"
							? slot.entry !== undefined
								? "completed"
								: "failed"
							: undefined;
			if (mappedStatus === undefined) {
				continue;
			}
			try {
				active.sink.tool(active.turnId, {
					callId,
					name,
					status: mappedStatus,
					gateRef: null,
				});
			} catch {
				// A tool status projection failure must not stop the run.
			}
		}
	}

	async function finalizeActive(
		active: ActiveTurn,
		settle:
			| { readonly kind: "confirmed"; readonly finalEntry?: ExecutorEntryInput; readonly usage?: unknown }
			| { readonly kind: "failed"; readonly code: "provider_failed" | "provider_auth_expired" }
			| { readonly kind: "aborted" }
			| { readonly kind: "lost" },
	): Promise<void> {
		if (active.settled) {
			return;
		}
		active.settled = true;
		if (active.watch !== null) {
			void active.watch.stop().catch(() => {});
			active.watch = null;
		}
		activeTurns.delete(active.conversationId);
		activeByTurn.delete(active.turnId);
		try {
			active.sink.settled(active.turnId, settle);
		} catch (error) {
			log(`settle_projection_failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async function handleRunEnd(
		conversationId: number,
		end: {
			readonly kind: "answered" | "unanswered";
			readonly taskId: TaskId;
			readonly reason?: string;
			readonly answer?: EntryId;
			readonly last?: EntryId;
		},
		api: {
			entry(id: EntryId, context: Context): Promise<EntryRecord | undefined>;
			entries(
				query: { readonly minEntryId?: EntryId; readonly maxEntryId?: EntryId; readonly order?: "ascending" | "descending" },
				limit: number,
				cursor: undefined,
				context: Context,
			): Promise<{ readonly items: readonly EntryRecord[] }>;
		},
		hookContext: Context,
	): Promise<void> {
		const active = activeTurns.get(conversationId);
		if (active === undefined) {
			log("untracked_run");
			try {
				const conversation = await harness?.conversation(
					conversationId as ConversationId,
					hookContext,
				);
				await conversation?.abort(hookContext);
			} catch {
				// The conversation may already be gone.
			}
			return;
		}
		try {
			if (end.last !== undefined) {
				const minEntryId =
					active.lastSeenEntryId > 0
						? ((active.lastSeenEntryId + 1) as EntryId)
						: undefined;
				let page = await api.entries(
					{
						...(minEntryId === undefined ? {} : { minEntryId }),
						maxEntryId: end.last,
						order: "ascending",
					},
					10000,
					undefined,
					hookContext,
				);
				for (const entry of page.items) {
					processEntry(active, entry);
				}
				while (page.items.length === 10000) {
					const lastItem = page.items[page.items.length - 1];
					if (lastItem === undefined) {
						break;
					}
					const nextMin = (Number(lastItem.id) + 1) as EntryId;
					const nextPage = await api.entries(
						{ minEntryId: nextMin, maxEntryId: end.last, order: "ascending" },
						10000,
						undefined,
						hookContext,
					);
					for (const entry of nextPage.items) {
						processEntry(active, entry);
					}
					if (nextPage.items.length === 0) {
						break;
					}
					page = nextPage;
				}
			}
			if (end.kind === "answered") {
				let finalEntry: ExecutorEntryInput | undefined;
				let usage: unknown = undefined;
				if (end.answer !== undefined) {
					const answerRecord = await api.entry(end.answer, hookContext);
					if (answerRecord !== undefined) {
						finalEntry = mapPartsFromEntry(answerRecord) ?? undefined;
						const message = asRecord(
							Array.isArray((answerRecord as unknown as Record<string, unknown>).model)
								? ((answerRecord as unknown as Record<string, unknown>).model as unknown[])[0]
								: undefined,
						);
						usage = message?.usage;
					}
				}
				await finalizeActive(active, {
					kind: "confirmed",
					finalEntry,
					usage,
				});
				return;
			}
			const reason = typeof end.reason === "string" ? end.reason : "model_error";
			if (reason === "aborted") {
				await finalizeActive(active, { kind: "aborted" });
				return;
			}
			const parsed = parseModelRef(active.modelRef);
			const expired =
				parsed !== null && options.credentials.expiryFlagged?.(parsed.provider) === true;
			if (expired && parsed !== null) {
				options.credentials.clearExpiryFlag?.(parsed.provider);
				await finalizeActive(active, { kind: "failed", code: "provider_auth_expired" });
				return;
			}
			await finalizeActive(active, { kind: "failed", code: "provider_failed" });
		} catch (error) {
			log(`run_end_failed: ${error instanceof Error ? error.message : String(error)}`);
			await finalizeActive(active, { kind: "failed", code: "provider_failed" });
		}
	}

	const executor: ProviderExecutor = {
		kind: "pi-durable",
		capabilities: { toolGate: true, steer: true, fork: true },
		generation() {
			return currentGeneration === "" ? `${instanceId}:0` : currentGeneration;
		},
		modelInfo(modelRef: string) {
			const parsed = parseModelRef(modelRef);
			if (parsed === null) return null;
			const model = models.getModel(parsed.provider, parsed.modelId);
			if (model === undefined) return null;
			return modelInfoOf(model, status === "ready");
		},
		listModels() {
			return models.getModels().map((model) => modelInfoOf(model, status === "ready"));
		},
		async ready(signal: AbortSignal): Promise<void> {
			if (shuttingDown) {
				throw errorWithCode("executor_unavailable", "The executor is closing.");
			}
			const promise = ensureReadyPromise();
			if (signal.aborted) {
				throw errorWithCode("fresh_start_aborted", "Waiting for the executor was cancelled.");
			}
			await new Promise<void>((resolve, reject) => {
				const onAbort = (): void => {
					reject(errorWithCode("fresh_start_aborted", "Waiting for the executor was cancelled."));
				};
				signal.addEventListener("abort", onAbort, { once: true });
				promise.then(
					() => {
						signal.removeEventListener("abort", onAbort);
						resolve();
						return undefined;
					},
					(error: unknown) => {
						signal.removeEventListener("abort", onAbort);
						reject(error instanceof Error ? error : new Error(String(error)));
						return undefined;
					},
				);
			});
		},
		preflight,
		async openConversation(input: OpenConversationInput): Promise<{ executorRef: string }> {
			if (harness === null || status !== "ready") {
				throw errorWithCode("executor_unavailable", "The executor is not ready.");
			}
			const parsed = parseModelRef(input.modelRef);
			if (parsed === null) {
				throw errorWithCode("invalid_request", "The model reference is malformed.");
			}
			const availableTools = extension?.tools ?? [];
			const selectedTools =
				input.tools.length === 0
					? []
					: input.tools
							.map((descriptor) =>
								availableTools.find((tool) => tool.name === descriptor.name),
							)
							.filter((tool): tool is ToolRegistration => tool !== undefined);
			const conversation = await harness.createConversation(
				{
					ownership: { kind: "ownerless" },
					agent: {
						model: { provider: parsed.provider, modelId: parsed.modelId },
						thinkingLevel: input.thinkingLevel,
						cwd: input.cwd,
						tools: selectedTools,
					},
				},
				context,
			);
			return { executorRef: String(conversation.id) };
		},
		async startTurn(input: StartTurnInput, sink: TurnSink): Promise<"accepted" | "idle"> {
			if (harness === null || status !== "ready") {
				throw errorWithCode("executor_unavailable", "The executor is not ready.");
			}
			const parsed = parseModelRef(input.modelRef);
			if (parsed === null) {
				throw errorWithCode("invalid_request", "The model reference is malformed.");
			}
			const conversationId = Number(input.executorRef) as ConversationId;
			const conversation: Conversation | undefined = await harness.conversation(
				conversationId,
				context,
			);
			if (conversation === undefined) {
				throw errorWithCode("conversation_missing", "The executor conversation was not found.");
			}
			if (input.mode === "steer") {
				const activeForSteer = activeTurns.get(Number(conversationId));
				if (activeForSteer === undefined || activeForSteer.turnId !== input.turnId) {
					return "idle";
				}
				const redactedSteer = redactor.redact(input.content);
				try {
					const submission = await conversation.submit(
						{
							type: "input",
							content: redactedSteer,
							requestId: input.execKey,
							entry: {
								kind: "aurora.user",
								data: {
									execKey: input.execKey,
									requestId: input.execKey,
									turnId: input.turnId,
								},
							},
							whenBusy: "steer",
							whenIdle: "reject",
						},
						context,
					);
					void submission
						.wait(context)
						.then((record) => {
							if (
								record.type === "input" &&
								record.status === "unanswered" &&
								record.entry === undefined &&
								(record.reason === "aborted" || record.reason === "run_failed")
							) {
								activeForSteer.sink.inputNotPlaced(input.execKey);
							}
							return undefined;
						})
						.catch(() => undefined);
					return "accepted";
				} catch (error) {
					if (error instanceof ConversationIdle) {
						return "idle";
					}
					throw error;
				}
			}
			await conversation.configure(
				{
					model: { provider: parsed.provider, modelId: parsed.modelId },
					thinkingLevel: input.thinkingLevel,
				},
				context,
			);
			const newestPage = await conversation.entries(
				{ order: "descending" },
				1,
				undefined,
				context,
			);
			const newestItem = newestPage.items[0];
			const active: ActiveTurn = {
				conversationId: Number(conversationId),
				turnId: input.turnId,
				execKey: input.execKey,
				modelRef: input.modelRef,
				sink,
				lastSeenEntryId: newestItem === undefined ? 0 : Number(newestItem.id),
				lastFragmentText: "",
				watch: null,
				settled: false,
			};
			const watch = await conversation.watch(context, { min: 1, max: 1000 });
			active.watch = watch;
			activeTurns.set(active.conversationId, active);
			activeByTurn.set(active.turnId, active);
			watch.start(async (call: WatchCall) => {
				if (call.kind !== "value") {
					return;
				}
				processView(active, call.value);
			});
			const entryData = {
				execKey: input.execKey,
				requestId: input.execKey,
				turnId: input.turnId,
			};
			const redactedContent = redactor.redact(input.content);
			let submission: Submission;
			try {
				submission = await conversation.submit(
					{
						type: "input",
						content: redactedContent,
						requestId: input.execKey,
						entry: { kind: "aurora.user", data: entryData },
					},
					context,
				);
			} catch (error) {
				if (error instanceof ConversationBusy) {
					await finalizeActive(active, { kind: "failed", code: "provider_failed" });
					throw error;
				}
				await finalizeActive(active, { kind: "failed", code: "provider_failed" });
				throw error;
			}
			void submission;
			return "accepted";
		},
		async abort(executorRef: string): Promise<void> {
			if (harness === null) {
				return;
			}
			const active = activeTurns.get(Number(executorRef));
			const inspection = await harness.inspect(context);
			const requestIds = new Map<number, string>();
			for (const submission of inspection.submissions) {
				if (
					submission.conversationId === Number(executorRef) &&
					submission.requestId !== undefined
				) {
					requestIds.set(submission.id, submission.requestId);
				}
			}
			const conversation = await harness.conversation(
				Number(executorRef) as ConversationId,
				context,
			);
			if (conversation !== undefined) {
				const result = await conversation.abort(context);
				for (const withdrawn of result.withdrawn) {
					const requestId = requestIds.get(withdrawn.id);
					if (requestId !== undefined) {
						active?.sink.inputNotPlaced(requestId);
					}
				}
			}
		},
		async resolveToolGate(
			gate: ToolGateReference,
			decision: ToolGateDecision,
		): Promise<ToolGateDelivery> {
			if (harness === null || gate.generation !== currentGeneration) {
				return "stale_generation";
			}
			const taskId = Number(gate.taskRef) as TaskId;
			const task = await harness.getTask(taskId, context);
			if (task === undefined) {
				return "not_found";
			}
			if (task.conversationId !== Number(gate.conversationRef)) {
				return "not_found";
			}
			const result = await harness.signal(
				taskId,
				AuroraApprovalDecision,
				gate.gateKey,
				decision.note === undefined ? { allow: decision.allow } : { allow: decision.allow, note: decision.note },
				context,
			);
			if (result === "invalid") {
				return "not_found";
			}
			return result;
		},
		async fork(input: {
			readonly executorRef: string;
			readonly atExecutorEntryRef: string;
		}): Promise<{ executorRef: string }> {
			if (harness === null) {
				throw errorWithCode("executor_unavailable", "The executor is not ready.");
			}
			const parent = await harness.conversation(
				Number(input.executorRef) as ConversationId,
				context,
			);
			if (parent === undefined) {
				throw errorWithCode("conversation_missing", "The parent conversation was not found.");
			}
			const entryId = Number(input.atExecutorEntryRef.split(":")[0] ?? "") as EntryId;
			if (!Number.isFinite(Number(entryId)) || Number(entryId) <= 0) {
				throw errorWithCode("invalid_request", "The fork entry reference is invalid.");
			}
			const forked = await parent.fork(entryId, { ownership: { kind: "ownerless" } }, context);
			return { executorRef: String(forked.id) };
		},
		async reconcile(executorRef: string, sinceExecutorRef: string | null): Promise<readonly ExecutorEntry[]> {
			if (harness === null) {
				return [];
			}
			const conversation = await harness.conversation(
				Number(executorRef) as ConversationId,
				context,
			);
			if (conversation === undefined) {
				throw errorWithCode("conversation_missing", "The executor conversation was not found.");
			}
			const sinceId =
				sinceExecutorRef === null ? 0 : Number(sinceExecutorRef.split(":")[0] ?? "0");
			const page = await conversation.entries({ order: "ascending" }, 10000, undefined, context);
			const entries: ExecutorEntry[] = [];
			for (const entry of page.items) {
				if (Number(entry.id) <= sinceId) {
					continue;
				}
				const mapped = mapPartsFromEntry(entry);
				if (mapped === null) {
					continue;
				}
				entries.push(mapped);
			}
			return entries;
		},
		async close(deadlineMs: number): Promise<void> {
			shuttingDown = true;
			status = "closed";
			clearActiveTurnsForLoss();
			const current = harness;
			harness = null;
			models.clearProviders();
			if (current !== null) {
				let timer: ReturnType<typeof setTimeout> | null = null;
				try {
					await Promise.race([
						current.close(context),
						new Promise<void>((resolve) => {
							timer = setTimeout(resolve, Math.max(1, deadlineMs));
						}),
					]);
				} finally {
					if (timer !== null) {
						clearTimeout(timer);
					}
				}
			}
		},
	};
	return executor;
}

