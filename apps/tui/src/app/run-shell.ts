import type { CliRenderer } from "@opentui/core";
import { createRoot, type Root } from "@opentui/react";
import { createElement } from "react";
import { TuiApp } from "./app";
import { shellSignalsSuspended, type AuroraClient } from "../shared";

export type RendererLike = Pick<CliRenderer, "destroy" | "closed" | "suspend" | "resume"> & {
	readonly width: number;
	readonly height: number;
};

export type ShellLifecycle = {
	readonly shutdown: (code: number, message?: string) => Promise<void>;
	readonly done: Promise<number>;
};

export type RunTuiSessionOptions = {
	readonly renderer: RendererLike;
	readonly client: AuroraClient;
	readonly initialCwd: string;
	readonly statePath: string | null;
	readonly initialInstanceId?: string | null;
	readonly rediscover?: () => Promise<{ readonly baseUrl: string; readonly token: string; readonly instanceId?: string | null } | null>;
	readonly createClient?: (target: { readonly baseUrl: string; readonly token: string; readonly instanceId?: string | null }) => AuroraClient;
	readonly stderr?: { write(text: string): unknown };
	readonly createRootImpl?: (renderer: RendererLike) => Root;
	readonly installSignals?: boolean;
	readonly cleanup?: () => void | Promise<void>;
	readonly processRef?: Pick<NodeJS.Process, "on" | "off">;
};

function errorCode(error: unknown): string {
	if (error !== null && typeof error === "object" && "code" in error) {
		const code = (error as { code?: unknown }).code;
		if (typeof code === "string") return code;
	}
	return "uncaught";
}

export function startShellLifecycle(options: RunTuiSessionOptions): ShellLifecycle {
	const processRef = options.processRef ?? process;
	let settled = false;
	let resolveDone: ((code: number) => void) | null = null;
	const done = new Promise<number>((resolve) => {
		resolveDone = resolve;
	});
	let root: Root | null = null;
	const onTerminate = (signal: NodeJS.Signals): void => {
		if ((signal === "SIGINT" || signal === "SIGQUIT") && shellSignalsSuspended(processRef)) {
			return;
		}
		void shutdown(1, `error signal: ${signal}`);
	};
	const onUncaught = (error: unknown): void => {
		void shutdown(
			1,
			`error ${errorCode(error)}: ${error instanceof Error ? error.message : String(error)}`,
		);
	};
	const onUnhandledRejection = (reason: unknown): void => {
		void shutdown(
			1,
			`error ${errorCode(reason)}: ${reason instanceof Error ? reason.message : String(reason)}`,
		);
	};
	const shutdown = async (code: number, message?: string): Promise<void> => {
		if (settled) {
			return;
		}
		settled = true;
		if (options.installSignals !== false) {
			processRef.off("SIGTERM", onTerminate);
			processRef.off("SIGHUP", onTerminate);
			processRef.off("SIGINT", onTerminate);
			processRef.off("SIGQUIT", onTerminate);
			processRef.off("uncaughtException", onUncaught);
			processRef.off("unhandledRejection", onUnhandledRejection);
		}
		if (message !== undefined) {
			options.stderr?.write(`${message}\n`);
		}
		try {
			await options.cleanup?.();
		} catch {
			// Cleanup failures must not keep the terminal raw.
		}
		try {
			root?.unmount();
		} catch {
			// The tree may already be unmounted by renderer.destroy.
		}
		try {
			options.renderer.destroy();
			await options.renderer.closed;
		} catch {
			// The renderer may already be closed.
		}
		resolveDone?.(code);
	};
	const quit = (): void => {
		void shutdown(0);
	};
	const renderer = options.renderer;
	root = options.createRootImpl !== undefined
		? options.createRootImpl(renderer)
		: createRoot(renderer as unknown as CliRenderer);
	root.render(
		createElement(TuiApp, {
			client: options.client,
			initialCwd: options.initialCwd,
			statePath: options.statePath,
			onQuit: quit,
		}),
	);
	if (options.installSignals !== false) {
		processRef.on("SIGTERM", onTerminate);
		processRef.on("SIGHUP", onTerminate);
		processRef.on("SIGINT", onTerminate);
		processRef.on("SIGQUIT", onTerminate);
		processRef.on("uncaughtException", onUncaught);
		processRef.on("unhandledRejection", onUnhandledRejection);
	}
	return { shutdown, done };
}
