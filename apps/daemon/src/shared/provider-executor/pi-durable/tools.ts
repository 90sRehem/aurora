import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineSignal, defineExtension, GenerationTask, hook, ToolTask } from "@earendil-works/pi-durable";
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
	readonly toolHooks?: AuroraToolHooks;
	readonly onRunEnd?: (
		conversationId: number,
		end: RunEnd,
		api: RunEndApi,
		context: Context,
	) => void | Promise<void>;
};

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

export function createAuroraExtension(options: AuroraExtensionOptions): Extension {
	const redactor = options.redactor;
	const hooks = [
		hook(GenerationTask, {
			onRunEnd(end, api, context) {
				return options.onRunEnd?.(api.conversationId, end, api, context);
			},
		}),
		hook(ToolTask, {
			beforeTool(call, api, context) {
				return options.toolHooks?.beforeTool?.(call, api, context);
			},
			afterTool(call, result) {
				return redactToolResult(redactor, result);
			},
		}),
	];
	return defineExtension({
		name: "aurora",
		tools: options.tools ?? [],
		hooks,
	});
}
