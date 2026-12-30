import type { ConfigView, ThemePalette } from "@aurora/contracts";
import { sanitizeDisplay } from "@aurora/domain";
import { themeNameOf } from "../shared";
import type { ShellMode } from "./widget-types";

export type StatusBarProps = {
	readonly palette: ThemePalette;
	readonly config: ConfigView;
	readonly background: string | undefined;
	readonly mode: ShellMode;
	readonly contextLabel: string;
	readonly connected: boolean;
	readonly daemonVersion: number;
	readonly statusMessage: string | null;
	readonly compact: boolean;
	readonly width: number;
};

export function StatusBar(props: StatusBarProps) {
	const palette = props.palette;
	const bg = props.background ?? palette.bg;
	const modeColor =
		props.mode === "INSERT" ? palette.info : props.mode === "TERM" ? palette.info : palette.accent;
	const theme = props.config.theme;
	const themeLabel = `◈ ${sanitizeDisplay(theme.activeTheme)}:${sanitizeDisplay(themeNameOf(theme))}`;
	if (props.compact) {
		return (
			<box height={1} flexShrink={0} flexDirection="row" backgroundColor={bg}>
				<text fg={modeColor} bg={bg}>{props.mode}</text>
				<text fg={palette.fg} bg={bg}>{` ${sanitizeDisplay(props.contextLabel)} `}</text>
				<text fg={props.connected ? palette.success : palette.warning} bg={bg}>
					{props.connected ? `● daemon v${props.daemonVersion}` : "◌ daemon"}
				</text>
			</box>
		);
	}
	const hints =
		props.mode === "INSERT"
			? "INSERT: digite · Esc NORMAL · Ctrl+M modelo · Ctrl+` term · ]a frota"
			: props.mode === "TERM"
				? "TERM: Enter executa · Esc NORMAL · Ctrl+C interrompe"
				: "NORMAL: i digitar · Ctrl+P paleta · Space leader · :q sai";
	return (
		<box height={1} flexShrink={0} flexDirection="row" backgroundColor={bg}>
			<text fg={modeColor} bg={bg} attributes={1}>
				{` ${props.mode} `}
			</text>
			<text fg={palette.fg} bg={bg} wrapMode="none" truncate>
				{` ${sanitizeDisplay(props.contextLabel)} `}
			</text>
			<text fg={props.connected ? palette.success : palette.warning} bg={bg}>
				{props.connected ? ` ● daemon v${props.daemonVersion} ` : " ◌ daemon "}
			</text>
			{props.statusMessage !== null ? (
				<text fg={palette.warning} bg={bg} wrapMode="none" truncate>
					{` ${sanitizeDisplay(props.statusMessage)} `}
				</text>
			) : (
				<text fg={palette.fgMuted} bg={bg} wrapMode="none" truncate>
					{` ${hints} `}
				</text>
			)}
			<box flexGrow={1} backgroundColor={bg} />
			<text fg={palette.fgMuted} bg={bg} wrapMode="none" truncate>
				{themeLabel}
			</text>
		</box>
	);
}
