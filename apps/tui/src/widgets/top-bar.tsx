import type { ThemePalette } from "@aurora/contracts";
import { sanitizeDisplay } from "@aurora/domain";

export type TopBarProps = {
	readonly palette: ThemePalette;
	readonly background: string | undefined;
	readonly projectLabel: string;
	readonly sessionTitle: string;
	readonly pendingFleet: number;
	readonly pendingApprovals: number;
};

export function TopBar(props: TopBarProps) {
	const palette = props.palette;
	return (
		<box
			height={1}
			flexShrink={0}
			flexDirection="row"
			backgroundColor={props.background ?? palette.bg}
		>
			<text fg={palette.accent} bg={props.background ?? palette.bg}>
				{"◧ "}
			</text>
			<text fg={palette.accent} bg={props.background ?? palette.bg}>
				{"◆ aurora"}
			</text>
			<text fg={palette.fg} bg={props.background ?? palette.bg}>
				{`  ${sanitizeDisplay(props.projectLabel)} · ${sanitizeDisplay(props.sessionTitle)}`}
			</text>
			<text fg={palette.fgDim} bg={props.background ?? palette.bg}>
				{"  Ctrl+P · buscar…"}
			</text>
			<box flexGrow={1} backgroundColor={props.background ?? palette.bg} />
			{props.pendingFleet > 0 ? (
				<text fg={palette.warning} bg={props.background ?? palette.bg}>
					{`⚡ ${props.pendingFleet} pendentes  `}
				</text>
			) : null}
			<text fg={palette.accent} bg={props.background ?? palette.bg}>
				{props.pendingApprovals > 0 ? `◨ ${props.pendingApprovals}` : "◨"}
			</text>
			<text fg={palette.fg} bg={props.background ?? palette.bg}>
				{" "}
			</text>
		</box>
	);
}
