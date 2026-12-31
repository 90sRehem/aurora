import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineSignal, defineExtension, defineTool, GenerationTask, hook, ToolTask } from "@earendil-works/pi-durable";
import type {
	Extension,
	HookApi,
	RunEnd,
	RunEndApi,
	ToolDiagnostic,
	ToolExecutionResult,
	ToolHookCall,
	ToolRegistration,
} from "@earendil-works/pi-durable";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import type { Redactor } from "../../redaction";
import type { AuroraToolRuntime } from "../index";

export const AuroraApprovalDecision = defineSignal({
	name: "aurora.approval.decision",
	version: 1,
	schema: obj({ allow: bool(), note: opt(str()) }),
});

export type AuroraApprovalDecisionValue = {
	readonly allow: boolean;
	readonly note?: string;
};

export type AuroraBeforeToolResult =
	| {
			readonly sleep: { readonly signals: readonly ReturnType<typeof AuroraApprovalDecision.key>[] };
	  }
	| { readonly block: string }
	| { readonly arguments: Record<string, JsonValue> }
	| undefined;

export type AuroraToolHooks = {
	readonly beforeTool?: (
		call: ToolHookCall,
		api: HookApi,
		context: Context,
	) => Promise<AuroraBeforeToolResult | undefined> | AuroraBeforeToolResult | undefined;
};

export type AuroraExtensionOptions = {
	readonly redactor: Redactor;
	readonly tools?: readonly ToolRegistration[];
	readonly toolRuntime?: AuroraToolRuntime | null;
	readonly toolHooks?: AuroraToolHooks;
	readonly onRunEnd?: (
		conversationId: number,
		end: RunEnd,
		api: RunEndApi,
		context: Context,
	) => void | Promise<void>;
};

const TOOL_OUTPUT_LIMITS = { maxBytes: 262144, maxLines: 1000000, retain: "head" as const };

function asArguments(record: Record<string, unknown>): Record<string, unknown> {
	return { ...record };
}

export function createAuroraTools(runtime: AuroraToolRuntime): readonly ToolRegistration[] {
	const readTool = defineTool({
		name: "read",
		description: "Read a file from the project workspace.",
		parameters: obj({ path: str() }),
		outputLimits: TOOL_OUTPUT_LIMITS,
		execute: async (args, api, context) => {
			const approvalId = await api.memo<string>("aurora.approval", context);
			const expectedRevision = await api.memo<string>("aurora.expectedRevision", context);
			const result = await runtime.execute({
				conversationRef: String(api.conversationId),
				callId: api.callId,
				taskRef: String(api.taskId),
				toolName: "read",
				arguments: { path: args.path },
				...(approvalId === undefined ? {} : { approvalId }),
				...(expectedRevision === undefined ? {} : { expectedRevision }),
			});
			return {
				output: [{ type: "text", text: result.output }],
				isError: result.isError === true,
			};
		},
	});
	const writeTool = defineTool({
		name: "write",
		description: "Write a file in the project workspace.",
		parameters: obj({ path: str(), content: str() }),
		outputLimits: TOOL_OUTPUT_LIMITS,
		execute: async (args, api, context) => {
			const approvalId = await api.memo<string>("aurora.approval", context);
			const expectedRevision = await api.memo<string>("aurora.expectedRevision", context);
			const result = await runtime.execute({
				conversationRef: String(api.conversationId),
				callId: api.callId,
				taskRef: String(api.taskId),
				toolName: "write",
				arguments: { path: args.path, content: args.content },
				...(approvalId === undefined ? {} : { approvalId }),
				...(expectedRevision === undefined ? {} : { expectedRevision }),
			});
			return {
				output: [{ type: "text", text: result.output }],
				isError: result.isError === true,
			};
		},
	});
	const editTool = defineTool({
		name: "edit",
		description: "Edit a file in the project workspace.",
		parameters: obj({ path: str(), oldText: str(), newText: str() }),
		outputLimits: TOOL_OUTPUT_LIMITS,
		execute: async (args, api, context) => {
			const approvalId = await api.memo<string>("aurora.approval", context);
			const expectedRevision = await api.memo<string>("aurora.expectedRevision", context);
			const result = await runtime.execute({
				conversationRef: String(api.conversationId),
				callId: api.callId,
				taskRef: String(api.taskId),
				toolName: "edit",
				arguments: { path: args.path, oldText: args.oldText, newText: args.newText },
				...(approvalId === undefined ? {} : { approvalId }),
				...(expectedRevision === undefined ? {} : { expectedRevision }),
			});
			return {
				output: [{ type: "text", text: result.output }],
				isError: result.isError === true,
			};
		},
	});
	const bashTool = defineTool({
		name: "bash",
		description: "Run a shell command in the project workspace.",
		parameters: obj({ command: str() }),
		outputLimits: TOOL_OUTPUT_LIMITS,
		execute: async (args, api, context) => {
			const approvalId = await api.memo<string>("aurora.approval", context);
			const expectedRevision = await api.memo<string>("aurora.expectedRevision", context);
			const result = await runtime.execute({
				conversationRef: String(api.conversationId),
				callId: api.callId,
				taskRef: String(api.taskId),
				toolName: "bash",
				arguments: { command: args.command },
				...(approvalId === undefined ? {} : { approvalId }),
				...(expectedRevision === undefined ? {} : { expectedRevision }),
			});
			return {
				output: [{ type: "text", text: result.output }],
				isError: result.isError === true,
			};
		},
	});
	const suggestTool = defineTool({
		name: "suggest_command",
		description:
			"Suggest one single-line shell command for the owner to copy or run themselves. Never executes it.",
		parameters: obj({ command: str(), explanation: opt(str()) }),
		outputLimits: TOOL_OUTPUT_LIMITS,
		execute: async (args, api, _context) => {
			const result = await runtime.execute({
				conversationRef: String(api.conversationId),
				callId: api.callId,
				taskRef: String(api.taskId),
				toolName: "suggest_command",
				arguments: {
					command: args.command,
					...(args.explanation === undefined ? {} : { explanation: args.explanation }),
				},
			});
			return {
				output: [{ type: "text", text: result.output }],
				isError: result.isError === true,
			};
		},
	});
	return [readTool, writeTool, editTool, bashTool, suggestTool];
}

function redactContent(redactor: Redactor, output: readonly unknown[]): unknown[] {
	return output.map((block) => {
		if (
			block !== null &&
			typeof block === "object" &&
			(block as { type?: unknown }).type === "text" &&
			typeof (block as { text?: unknown }).text === "string"
		) {
			return { ...(block as Record<string, unknown>), text: redactor.redact((block as { text: string }).text) };
		}
		return block;
	});
}

function redactDiagnostic(redactor: Redactor, diagnostic: ToolDiagnostic): ToolDiagnostic {
	return {
		...diagnostic,
		message: redactor.redact(diagnostic.message),
	};
}

export function redactToolResult(
	redactor: Redactor,
	result: ToolExecutionResult,
): ToolExecutionResult {
	return {
		...result,
		...(Array.isArray(result.output)
			? { output: redactContent(redactor, result.output) as ToolExecutionResult["output"] }
			: {}),
		...(result.structuredOutput !== undefined
			? { structuredOutput: redactor.redactValue(result.structuredOutput) as JsonValue }
			: {}),
		...(result.details !== undefined
			? { details: redactor.redactValue(result.details) as JsonValue }
			: {}),
		...(result.diagnostics !== undefined
			? {
					diagnostics: result.diagnostics.map((diagnostic) =>
						redactDiagnostic(redactor, diagnostic),
					),
				}
			: {}),
	};
}

async function runtimeGate(
	runtime: AuroraToolRuntime | null | undefined,
	call: ToolHookCall,
	api: HookApi,
	context: Context,
): Promise<AuroraBeforeToolResult> {
	if (runtime === null || runtime === undefined) {
		return undefined;
	}
	const existing = await api.memo<string>("aurora.approval", context);
	if (existing !== undefined) {
		const state = await api.readSignal(AuroraApprovalDecision, existing, context);
		if (state !== undefined) {
			if (state.kind === "expired") {
				return { block: "Approval expired" };
			}
			if (state.value.allow) {
				return undefined;
			}
			return { block: state.value.note ?? "Denied by operator" };
		}
		const gate = await runtime.gate({
			conversationRef: String(api.conversationId),
			taskRef: String(api.taskId),
			callId: call.id,
			toolName: call.name,
			arguments: asArguments(call.arguments),
			existingApprovalId: existing,
		});
		if (gate.kind === "allow") {
			if (gate.expectedRevision !== undefined) {
				await api.memo("aurora.expectedRevision", gate.expectedRevision, context);
			}
			return undefined;
		}
		if (gate.kind === "block") {
			return { block: gate.reason };
		}
		return { sleep: { signals: [AuroraApprovalDecision.key(gate.approvalId)] } };
	}
	const gate = await runtime.gate({
		conversationRef: String(api.conversationId),
		taskRef: String(api.taskId),
		callId: call.id,
		toolName: call.name,
		arguments: asArguments(call.arguments),
	});
	if (gate.kind === "allow") {
		if (gate.expectedRevision !== undefined) {
			await api.memo("aurora.expectedRevision", gate.expectedRevision, context);
		}
		return undefined;
	}
	if (gate.kind === "block") {
		return { block: gate.reason };
	}
	const approvalId = await api.memo("aurora.approval", gate.approvalId, context);
	if (gate.expectedRevision !== undefined) {
		await api.memo("aurora.expectedRevision", gate.expectedRevision, context);
	}
	return { sleep: { signals: [AuroraApprovalDecision.key(approvalId)] } };
}

export function createAuroraExtension(options: AuroraExtensionOptions): Extension {
	const redactor = options.redactor;
	const runtime = options.toolRuntime ?? null;
	const tools = options.tools ?? (runtime === null ? [] : createAuroraTools(runtime));
	const hooks = [
		hook(GenerationTask, {
			onRunEnd(end, api, context) {
				return options.onRunEnd?.(api.conversationId, end, api, context);
			},
		}),
		hook(ToolTask, {
			beforeTool(call, api, context) {
				if (options.toolHooks?.beforeTool !== undefined) {
					return options.toolHooks.beforeTool(call, api, context);
				}
				return runtimeGate(runtime, call, api, context);
			},
			afterTool(call, result) {
				return redactToolResult(redactor, result);
			},
		}),
	];
	return defineExtension({
		name: "aurora",
		tools,
		hooks,
	});
}
