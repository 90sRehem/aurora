import type { AuroraClient } from "../shared";
import { useCockpit, type ReconnectTarget } from "../features/cockpit";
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
	});
	return <ShellFrame controller={controller} />;
}
