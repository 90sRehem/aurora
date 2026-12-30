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

function approvalKindLabel(approval: Approval): string {
	if (approval.kind === "factory_gate") return "gate";
	if (approval.kind === "merge_authorization") return "merge";
	const word = approval.title.trim().split(/\s+/)[0] ?? "tool";
	if (word === "bash") return "shell";
	if (word === "read" || word === "write" || word === "edit") return word;
	return "tool";
}

function approvalScopeLabel(approval: Approval): string {
	if (approval.kind === "factory_gate" || approval.kind === "merge_authorization") {
		return sanitizeDisplay(approval.title);
	}
	return approval.allowedScopes[0] ?? "once";
}

function approvalLocation(
	approval: Approval,
	projects: readonly Project[],
	sessions: readonly Session[],
): string {
	const session =
		approval.sourceType === "session"
			? (sessions.find((candidate) => candidate.id === approval.sourceId) ?? null)
			: null;
	const project =
		session !== null && session.projectId !== null
			? (projects.find((candidate) => candidate.id === session.projectId) ?? null)
			: (projects.find((candidate) => candidate.id === approval.sourceId) ?? null);
	const projectName = project === null ? "?" : sanitizeDisplay(project.name);
	const label =
		session === null
			? "main"
			: session.worktree === null
				? "main"
				: sanitizeDisplay(session.worktree.label);
	return `${projectName} / ${label}`;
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
				<scrollbox flexDirection="column" backgroundColor={bg} flexGrow={1}>
					{props.approvals.length === 0 ? (
						<text fg={palette.fg} bg={bg} wrapMode="word">
							{"✓ Nenhuma aprovação pendente."}
						</text>
					) : (
						props.approvals.map((approval) => {
							const focused = props.controller.state.focusedApprovalId === approval.id;
							const notice =
								props.controller.state.approvalNotice?.approvalId === approval.id
									? props.controller.state.approvalNotice.text
									: null;
							const note =
								props.controller.state.noteField?.approvalId === approval.id
									? props.controller.state.noteField
									: null;
							const keys = [
								"[a] Aprovar",
								"[d] Recusar",
								...(approval.allowedScopes.includes("session") ? ["[s] Sessão"] : []),
								"[r] Nota",
							].join("  ");
							const rootPrefix = approval.root.kind === "worktree" ? "wt" : "main";
							return (
								<box
									key={approval.id}
									flexDirection="column"
									border
									borderStyle="single"
									borderColor={focused ? palette.accent : palette.borderMuted}
									backgroundColor={bg}
									flexShrink={0}
								>
									<text fg={focused ? palette.accent : palette.fg} bg={bg} wrapMode="word">
										{`${approvalKindLabel(approval)} · ${approvalScopeLabel(approval)} (${approvalLocation(approval, props.projects, props.sessions)})`}
									</text>
									<text fg={palette.fg} bg={bg} wrapMode="word">
										{sanitizeDisplay(approval.preview === "" ? approval.prompt : approval.preview)}
									</text>
									<text fg={palette.fgMuted} bg={bg} wrapMode="none" truncate>
										{`em: ${rootPrefix} ${sanitizeDisplay(approval.root.path)}`}
									</text>
									<text fg={palette.fgMuted} bg={bg} wrapMode="word">
										{keys}
									</text>
									{notice !== null ? (
										<text fg={palette.warning} bg={bg} wrapMode="word">
											{sanitizeDisplay(notice)}
										</text>
									) : null}
									{note !== null ? (
										<box flexDirection="column" backgroundColor={bg}>
											<text fg={palette.accent} bg={bg} wrapMode="word">
												{`Nota: ${sanitizeDisplay(note.text)}`}
											</text>
											<text fg={palette.fgDim} bg={bg} wrapMode="none" truncate>
												{"[enter] enviar · [esc] cancelar"}
											</text>
											{note.error !== null ? (
												<text fg={palette.error} bg={bg} wrapMode="word">
													{sanitizeDisplay(note.error)}
												</text>
											) : null}
										</box>
									) : null}
								</box>
							);
						})
					)}
				</scrollbox>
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
