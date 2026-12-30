import type { AuroraClient } from "../shared";
import { useCockpit } from "../features/cockpit";
import { ShellFrame } from "../widgets";

export type TuiAppProps = {
	readonly client: AuroraClient;
	readonly initialCwd: string;
	readonly statePath: string | null;
	readonly onQuit: () => void;
	readonly onError?: (error: unknown) => void;
};

export function TuiApp(props: TuiAppProps) {
	const controller = useCockpit({
		client: props.client,
		initialCwd: props.initialCwd,
		statePath: props.statePath,
		onQuit: props.onQuit,
		...(props.onError === undefined ? {} : { onError: props.onError }),
	});
	return <ShellFrame controller={controller} />;
}
