import type { AuroraClient } from "../shared";
import {
	useCockpit,
	type CockpitSpawnedProcess,
	type ReconnectTarget,
	type TerminalChildProcess,
	type TerminalProcessGroup,
} from "../features/cockpit";
import { ShellFrame } from "../widgets";

export type TuiAppProps = {
	readonly client: AuroraClient;
	readonly initialCwd: string;
	readonly statePath: string | null;
	readonly onQuit: () => void;
	readonly onError?: (error: unknown) => void;
	readonly initialInstanceId?: string | null;
	readonly rediscover?: () => Promise<ReconnectTarget | null>;
	readonly createClient?: (target: ReconnectTarget) => AuroraClient;
	readonly spawnProcess?: (
		command: string,
		args: readonly string[],
		options: {
			readonly cwd: string;
			readonly env: Record<string, string | undefined>;
			readonly stdio: "inherit";
		},
	) => CockpitSpawnedProcess;
	readonly rendererControl?: {
		readonly suspend: () => Promise<void>;
		readonly resume: () => Promise<void>;
	};
	readonly processRef?: {
		readonly on: (event: string, listener: () => void) => unknown;
		readonly off: (event: string, listener: () => void) => unknown;
	};
	readonly sleep?: (ms: number) => Promise<void>;
	readonly env?: Record<string, string | undefined>;
	readonly stdin?: { readonly resume: () => void; readonly pause: () => void };
	readonly now?: () => number;
	readonly spawnTerminalProcess?: (
		command: string,
		args: readonly string[],
		options: {
			readonly cwd: string;
			readonly env: Record<string, string | undefined>;
			readonly stdio: readonly ["ignore", "pipe", "pipe"];
			readonly detached: true;
		},
	) => TerminalChildProcess;
	readonly terminalProcessGroup?: TerminalProcessGroup;
	readonly readProcStarttime?: (pid: number) => Promise<string | null> | string | null;
	readonly readGroupStarttime?: (pgid: number) => Promise<string | null> | string | null;
	readonly clipboard?: {
		readonly isOsc52Supported: () => boolean;
		readonly copyOsc52: (text: string) => boolean;
		readonly writeWlCopy: (text: string) => Promise<boolean>;
	};
	readonly stdout?: { write(text: string): unknown };
	readonly readLine?: (promptText: string) => Promise<string>;
};

export function TuiApp(props: TuiAppProps) {
	const controller = useCockpit({
		client: props.client,
		initialCwd: props.initialCwd,
		statePath: props.statePath,
		onQuit: props.onQuit,
		...(props.onError === undefined ? {} : { onError: props.onError }),
		...(props.initialInstanceId === undefined ? {} : { initialInstanceId: props.initialInstanceId }),
		...(props.rediscover === undefined ? {} : { rediscover: props.rediscover }),
		...(props.createClient === undefined ? {} : { createClient: props.createClient }),
		...(props.spawnProcess === undefined ? {} : { spawnProcess: props.spawnProcess }),
		...(props.rendererControl === undefined ? {} : { rendererControl: props.rendererControl }),
		...(props.processRef === undefined ? {} : { processRef: props.processRef }),
		...(props.sleep === undefined ? {} : { sleep: props.sleep }),
		...(props.env === undefined ? {} : { env: props.env }),
		...(props.stdin === undefined ? {} : { stdin: props.stdin }),
		...(props.now === undefined ? {} : { now: props.now }),
		...(props.spawnTerminalProcess === undefined
			? {}
			: { spawnTerminalProcess: props.spawnTerminalProcess }),
		...(props.terminalProcessGroup === undefined
			? {}
			: { terminalProcessGroup: props.terminalProcessGroup }),
		...(props.readProcStarttime === undefined
			? {}
			: { readProcStarttime: props.readProcStarttime }),
		...(props.readGroupStarttime === undefined
			? {}
			: { readGroupStarttime: props.readGroupStarttime }),
		...(props.clipboard === undefined ? {} : { clipboard: props.clipboard }),
		...(props.stdout === undefined ? {} : { stdout: props.stdout }),
		...(props.readLine === undefined ? {} : { readLine: props.readLine }),
	});
	return <ShellFrame controller={controller} />;
}
