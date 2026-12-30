import type { Approval, Project, Session, ThemePalette } from "@aurora/contracts";
import { sanitizeDisplay } from "@aurora/domain";
import type { FocusPane, SidebarMode } from "./widget-types";

export type LeftSidebarProps = {
	readonly palette: ThemePalette;
	readonly background: string | undefined;
	readonly mode: SidebarMode;
	readonly width: number;
	readonly borderColor: string;
	readonly headerColor: string;
	readonly sessions: readonly Session[];
	readonly projects: readonly Project[];
	readonly approvals: readonly Approval[];
	readonly activeSessionId: string | null;
	readonly activeProjectId: string | null;
	readonly focus: FocusPane;
	readonly sessionsOpen: boolean;
	readonly projectsOpen: boolean;
	readonly showSettled: boolean;
};

function fleetGlyph(state: string): string {
	switch (state) {
		case "working":
			return "●";
		case "silent":
			return "◌";
		case "needs_input":
			return "✋";
		case "errored":
			return "✗";
		case "done":
			return "✓";
		default:
			return "○";
	}
}

function preservedWorktreeOf(session: Session): { readonly reason: string; readonly path: string } | null {
	if (session.worktree === null || session.worktree.state !== "preserved") return null;
	return {
		reason: session.worktree.reason ?? "preserved",
		path: session.worktree.path,
	};
}

function preservedLines(session: Session): readonly string[] {
	const preserved = preservedWorktreeOf(session);
	if (preserved === null) return [];
	const keys =
		preserved.reason === "ignored_files"
			? ["[R] liberar  [D] descartar", "[I] liberar descartando ignorados"]
			: ["[R] liberar  [D] descartar"];
	return [
		`⚑ preservada (${preserved.reason})`,
		`  ${preserved.path}`,
		...keys.map((line) => `  ${line}`),
	];
}

function sessionWorktreeLabel(session: Session, approvals: readonly Approval[]): string {
	if (session.worktree !== null) {
		return sanitizeDisplay(session.worktree.label);
	}
	if (session.projectId === null) {
		return "avulsa";
	}
	const gate = approvals.some(
		(approval) =>
			approval.kind === "factory_gate" &&
			(approval.sourceId === session.id || approval.sourceId === session.projectId),
	);
	return gate ? "gate" : "";
}

function visibleSessions(
	sessions: readonly Session[],
	showSettled: boolean,
): readonly Session[] {
	return sessions.filter((session) => showSettled || !session.settled);
}

export function LeftSidebar(props: LeftSidebarProps) {
	const palette = props.palette;
	const bg = props.background;
	const sessions = visibleSessions(props.sessions, props.showSettled);
	const standalone = sessions
		.filter((session) => session.projectId === null)
		.toSorted((left, right) => (left.lastActiveAt < right.lastActiveAt ? 1 : -1));
	const projects = props.projects;
	const focused = props.focus === "sessions" || props.focus === "projects";
	if (props.mode === "hidden") {
		return <box width={0} />;
	}
	if (props.mode === "rail") {
		return (
			<box
				width={5}
				flexShrink={0}
				flexDirection="column"
				border
				borderStyle="single"
				borderColor={focused ? props.headerColor : palette.borderMuted}
				backgroundColor={bg}
				alignItems="center"
			>
				<text fg={focused ? props.headerColor : palette.fgMuted} bg={bg}>
					{"💬"}
				</text>
				<text fg={focused ? props.headerColor : palette.fgMuted} bg={bg}>
					{"📁"}
				</text>
				<text fg={focused ? props.headerColor : palette.fgMuted} bg={bg}>
					{"▤"}
				</text>
			</box>
		);
	}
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
			<box flexDirection="column" backgroundColor={bg}>
				<text fg={props.headerColor} bg={bg} wrapMode="none" truncate>
					{`${props.sessionsOpen ? "▾" : "▸"} 💬 Sessions ${props.sessions.length}`}
				</text>
				{props.sessionsOpen
					? standalone.map((session) => (
							<box key={session.id} flexDirection="column" backgroundColor={bg} flexShrink={0}>
								<text
									fg={session.id === props.activeSessionId ? palette.accent : palette.fg}
									bg={bg}
									wrapMode="none"
									truncate
								>
									{`${fleetGlyph(session.agentState)} ${sanitizeDisplay(session.title === "" ? "Nova sessão" : session.title)} ${sessionWorktreeLabel(session, props.approvals)}`}
								</text>
								{preservedLines(session).map((line, index) => (
									<text
										key={`${session.id}-preserved-${index}`}
										fg={palette.warning}
										bg={bg}
										wrapMode="word"
									>
										{sanitizeDisplay(line)}
									</text>
								))}
							</box>
						))
					: null}
				<text fg={props.headerColor} bg={bg} wrapMode="none" truncate>
					{`${props.projectsOpen ? "▾" : "▸"} 📁 Projects ${projects.length}`}
				</text>
				{props.projectsOpen
					? projects.flatMap((project) => {
							const projectSessions = sessions.filter(
								(session) => session.projectId === project.id,
							);
							const header = (
								<text
									key={`project-${project.id}`}
									fg={props.activeProjectId === project.id ? palette.accent : palette.fgMuted}
									bg={bg}
									wrapMode="none"
									truncate
								>
									{`▾ ${sanitizeDisplay(project.name)}`}
								</text>
							);
							const rows = projectSessions.map((session) => (
								<box key={session.id} flexDirection="column" backgroundColor={bg} flexShrink={0}>
									<text
										fg={session.id === props.activeSessionId ? palette.accent : palette.fg}
										bg={bg}
										wrapMode="none"
										truncate
									>
										{`  ${fleetGlyph(session.agentState)} ${sanitizeDisplay(session.title === "" ? "Nova sessão" : session.title)} ${sessionWorktreeLabel(session, props.approvals)}`}
									</text>
									{preservedLines(session).map((line, index) => (
										<text
											key={`${session.id}-preserved-${index}`}
											fg={palette.warning}
											bg={bg}
											wrapMode="word"
										>
											{sanitizeDisplay(line)}
										</text>
									))}
								</box>
							));
							const board = (
								<text
									key={`board-${project.id}`}
									fg={palette.fgMuted}
									bg={bg}
									wrapMode="none"
									truncate
								>
									{`  ▤ Board (${sanitizeDisplay(project.name)})`}
								</text>
							);
							return [header, ...rows, board];
						})
					: null}
				<text fg={palette.fgMuted} bg={bg} wrapMode="none" truncate>
					{"▤ Board (Todos)"}
				</text>
			</box>
		</box>
	);
}
