import type { Approval, Project, Session, ThemePalette } from "@aurora/contracts";
import { sanitizeDisplay } from "@aurora/domain";
import type { CockpitController } from "../features/cockpit";
import type { FocusPane, RightTab } from "./widget-types";

export type RightPaneProps = {
	readonly controller: CockpitController;
	readonly palette: ThemePalette;
	readonly background: string | undefined;
	readonly width: number;
	readonly borderColor: string;
	readonly headerColor: string;
	readonly focus: FocusPane;
	readonly tab: RightTab;
	readonly approvals: readonly Approval[];
	readonly diffCount: number;
	readonly projects: readonly Project[];
	readonly sessions: readonly Session[];
};

function approvalLine(approval: Approval): string {
	const title = sanitizeDisplay(approval.title);
	const kind = sanitizeDisplay(approval.kind);
	return `${kind} · ${title}`;
}

export function RightPane(props: RightPaneProps) {
	const palette = props.palette;
	const bg = props.background;
	const labelColor = (tab: RightTab): string =>
		props.tab === tab ? props.headerColor : palette.borderMuted;
	return (
		<box
			width={props.width}
			flexShrink={0}
			flexDirection="column"
			border
			borderStyle="single"
			borderColor={props.borderColor}
			backgroundColor={bg}
			overflow="hidden"
		>
			<box flexDirection="row" backgroundColor={bg} flexShrink={0}>
				<text fg={labelColor("needs")} bg={bg}>
					{`Needs You ${props.approvals.length}  `}
				</text>
				<text fg={labelColor("files")} bg={bg}>
					{"Files  "}
				</text>
				<text fg={labelColor("diff")} bg={bg}>
					{`Diff (${props.diffCount})  `}
				</text>
				<text fg={labelColor("limits")} bg={bg}>
					{"Limits"}
				</text>
			</box>
			{props.tab === "needs" ? (
				<box flexDirection="column" backgroundColor={bg} flexGrow={1}>
					{props.approvals.length === 0 ? (
						<text fg={palette.fg} bg={bg} wrapMode="word">
							{"✓ Nenhuma aprovação pendente."}
						</text>
					) : (
						props.approvals.map((approval) => (
							<text key={approval.id} fg={palette.fg} bg={bg} wrapMode="word">
								{approvalLine(approval)}
							</text>
						))
					)}
				</box>
			) : null}
			{props.tab === "files" ? (
				<box flexDirection="column" backgroundColor={bg} flexGrow={1}>
					<text fg={palette.fgDim} bg={bg}>
						{"Files"}
					</text>
				</box>
			) : null}
			{props.tab === "diff" ? (
				<box flexDirection="column" backgroundColor={bg} flexGrow={1}>
					<text fg={palette.fgDim} bg={bg}>
						{"Diff"}
					</text>
				</box>
			) : null}
			{props.tab === "limits" ? (
				<box flexDirection="column" backgroundColor={bg} flexGrow={1}>
					<text fg={palette.fg} bg={bg} wrapMode="none" truncate>
						{"Worktrees"}
					</text>
					{props.projects.map((project) => {
						const projectSessions = props.sessions.filter(
							(session) => session.projectId === project.id,
						);
						const active = projectSessions.filter(
							(session) => session.worktree !== null && session.worktree.state === "leased",
						).length;
						const preserved = projectSessions.filter(
							(session) => session.worktree !== null && session.worktree.state === "preserved",
						).length;
						return (
							<text key={project.id} fg={palette.fgMuted} bg={bg} wrapMode="none" truncate>
								{`${sanitizeDisplay(project.name)}: ${active} ativas · ${preserved} preservadas`}
							</text>
						);
					})}
					<text fg={palette.fgDim} bg={bg} wrapMode="none" truncate>
						{"Cotas de provedor - slice QuotaAndArtifacts"}
					</text>
				</box>
			) : null}
		</box>
	);
}
