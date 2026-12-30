import type {
	EntryKind,
	EntryRole,
	MessageMode,
	ThinkingLevel,
	ToolStatus,
} from "@aurora/contracts";

export type ExecutorHistoryEntry = {
	readonly seq: number;
	readonly turnId: string | null;
	readonly role: EntryRole;
	readonly kind: EntryKind;
	readonly partial: boolean;
	readonly payload: unknown;
	readonly createdAt: string;
};

export type ExecutorEntryPart = {
	readonly role: EntryRole;
	readonly kind: EntryKind;
	readonly payload: unknown;
	readonly partial?: boolean;
};

export type ExecutorEntryInput = {
	readonly executorEntryId: string;
	readonly parts: readonly ExecutorEntryPart[];
	readonly execKey?: string;
	readonly requestId?: string;
	readonly turnId?: string;
};

export type ExecutorEntry = ExecutorEntryInput & {
	readonly createdAt?: string;
};

export type ExecutorSettle =
	| {
			readonly kind: "confirmed";
			readonly finalEntry?: ExecutorEntryInput;
			readonly usage?: unknown;
	  }
	| { readonly kind: "failed"; readonly code: "provider_failed" | "provider_auth_expired" }
	| { readonly kind: "aborted" }
	| { readonly kind: "lost" };

export type ExecutorToolStatusUpdate = {
	readonly callId: string;
	readonly name: string;
	readonly status: ToolStatus;
	readonly gateRef?: string | null;
};

export type TurnSink = {
	fragment(turnId: string, text: string): void;
	entry(turnId: string, entry: ExecutorEntryInput): void;
	tool(turnId: string, update: ExecutorToolStatusUpdate): void;
	settled(turnId: string, settle: ExecutorSettle): void;
	inputNotPlaced(execKey: string): void;
};

export type PreflightFailureDetail =
	| "no_credential"
	| "unknown_model"
	| "thinking_level_unsupported"
	| "command_key_unsupported"
	| "auth_unreadable"
	| "oauth_expiring"
	| "executor_unavailable";

export type PreflightResult =
	| { readonly ok: true }
	| {
			readonly ok: false;
			readonly code: "provider_not_configured" | "provider_auth_expired";
			readonly detail: PreflightFailureDetail;
	  };

export type ExecutorToolDescriptor = {
	readonly name: string;
	readonly description: string;
	readonly parameters: unknown;
	readonly capability: "read" | "edit" | "shell";
};

export type OpenConversationInput = {
	readonly sessionId: string;
	readonly cwd: string;
	readonly modelRef: string;
	readonly thinkingLevel: ThinkingLevel;
	readonly tools: readonly ExecutorToolDescriptor[];
};

export type StartTurnInput = {
	readonly executorRef: string;
	readonly turnId: string;
	readonly execKey: string;
	readonly history: readonly ExecutorHistoryEntry[];
	readonly content: string;
	readonly mode: MessageMode;
	readonly modelRef: string;
	readonly thinkingLevel: ThinkingLevel;
};

export type ToolGateReference = {
	readonly generation: string;
	readonly conversationRef: string;
	readonly taskRef: string;
	readonly gateKey: string;
};

export type ToolGateDecision = {
	readonly allow: boolean;
	readonly note?: string;
};

export type ToolGateDelivery =
	| "delivered"
	| "duplicate"
	| "closed"
	| "not_found"
	| "stale_generation";

export type AuroraToolGateRequest = {
	readonly conversationRef: string;
	readonly taskRef: string;
	readonly callId: string;
	readonly toolName: string;
	readonly arguments: Record<string, unknown>;
	readonly existingApprovalId?: string;
};

export type AuroraToolGateResult =
	| { readonly kind: "allow"; readonly expectedRevision?: string }
	| { readonly kind: "block"; readonly reason: string }
	| { readonly kind: "approval"; readonly approvalId: string; readonly expectedRevision?: string };

export type AuroraToolExecuteRequest = {
	readonly conversationRef: string;
	readonly callId: string;
	readonly taskRef: string;
	readonly toolName: string;
	readonly arguments: Record<string, unknown>;
	readonly approvalId?: string;
	readonly expectedRevision?: string;
};

export type AuroraToolExecuteResult = {
	readonly output: string;
	readonly isError?: boolean;
};

export type AuroraToolRuntime = {
	gate(request: AuroraToolGateRequest): Promise<AuroraToolGateResult>;
	execute(request: AuroraToolExecuteRequest): Promise<AuroraToolExecuteResult>;
};

export type ModelInfo = {
	readonly ref: string;
	readonly name: string;
	readonly provider: string;
	readonly contextWindow: number;
	readonly reasoning: boolean;
	readonly thinkingLevels: readonly ThinkingLevel[];
	readonly available: boolean;
};

export type ProviderExecutorCapabilities = {
	readonly toolGate: boolean;
	readonly steer: boolean;
	readonly fork: boolean;
};

export type ProviderExecutor = {
	readonly kind: "pi-durable" | "scripted";
	readonly capabilities: ProviderExecutorCapabilities;
	generation(): string;
	ready(signal: AbortSignal): Promise<void>;
	preflight(modelRef: string, thinkingLevel: ThinkingLevel): Promise<PreflightResult>;
	modelInfo(modelRef: string): ModelInfo | null;
	listModels(): readonly ModelInfo[];
	openConversation(input: OpenConversationInput): Promise<{ readonly executorRef: string }>;
	startTurn(input: StartTurnInput, sink: TurnSink): Promise<"accepted" | "idle">;
	abort(executorRef: string): Promise<void>;
	resolveToolGate(
		gate: ToolGateReference,
		decision: ToolGateDecision,
	): Promise<ToolGateDelivery>;
	fork(input: {
		readonly executorRef: string;
		readonly atExecutorEntryRef: string;
	}): Promise<{ readonly executorRef: string }>;
	reconcile(executorRef: string, sinceExecutorRef: string | null): Promise<readonly ExecutorEntry[]>;
	close(deadlineMs: number): Promise<void>;
};

export function createRefusingExecutor(): ProviderExecutor {
	let counter = 0;
	return {
		kind: "scripted",
		capabilities: { toolGate: false, steer: false, fork: false },
		generation() {
			return `refusing:${(counter += 1)}`;
		},
		async ready() {
			// The refusing executor is always ready and never runs work.
		},
		async preflight() {
			return {
				ok: false,
				code: "provider_not_configured",
				detail: "executor_unavailable",
			};
		},
		modelInfo() {
			return null;
		},
		listModels() {
			return [];
		},
		async openConversation() {
			throw new Error("executor_unavailable");
		},
		async startTurn() {
			throw new Error("executor_unavailable");
		},
		async abort() {},
		async resolveToolGate() {
			return "not_found";
		},
		async fork() {
			throw new Error("executor_unavailable");
		},
		async reconcile() {
			return [];
		},
		async close() {},
	};
}

export {
	createPiDurableExecutor,
	type AuroraCredentialStore,
	type PiDurableExecutorOptions,
	type ProviderRegistration,
} from "./pi-durable/driver";
export {
	AuthFileError,
	PiAuthFileReadOnlyStore,
	ProviderAuthExpiredError,
	createPiAuthFileStore,
	type PiAuthFileStoreOptions,
} from "./credentials/pi-auth-file";
export { AuroraApprovalDecision, createAuroraExtension, redactToolResult } from "./pi-durable/tools";
