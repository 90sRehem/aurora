import { layoutFor, sanitizeDisplay, type ComputedLayout } from "@aurora/domain";
import type { CockpitController } from "../features/cockpit";
import { focusedBorderColor, panelBackground, paletteOf } from "../shared";
import { CenterPane } from "./center-pane";
import { LeftSidebar } from "./left-sidebar";
import { RightPane } from "./right-pane";
import { StatusBar } from "./status-bar";
import { TopBar } from "./top-bar";

export type ShellFrameProps = {
	readonly controller: CockpitController;
};

export function projectLabelOf(controller: CockpitController): {
	projectLabel: string;
	sessionTitle: string;
	contextLabel: string;
	worktreeLabel: string | null;
} {
	const state = controller.state;
	const active = state.sessions.find((session) => session.id === state.activeSessionId) ?? null;
	const project =
		active?.projectId !== null && active?.projectId !== undefined
			? (state.projects.find((candidate) => candidate.id === active.projectId) ?? null)
			: null;
	const worktree = (active as (typeof active & { worktree?: { label: string } | null }) | null)?.worktree;
	const worktreeLabel = worktree !== null && worktree !== undefined ? worktree.label : null;
	const sessionTitle = active === null ? "Nova sessão" : active.title === "" ? "Nova sessão" : active.title;
	if (project !== null) {
		return {
			projectLabel: project.name,
			sessionTitle,
			contextLabel: `⎇ ${sanitizeDisplay(project.name)} · ${sanitizeDisplay(worktreeLabel ?? "main")}`,
			worktreeLabel,
		};
	}
	return {
		projectLabel: "⌂ ~/Projects",
		sessionTitle,
		contextLabel: "⌂ ~/Projects",
		worktreeLabel,
	};
}

export function ShellFrame(props: ShellFrameProps) {
	const controller = props.controller;
	const state = controller.state;
	const palette = paletteOf(state.config);
	if (state.config === null || palette === null) {
		return (
			<box width="100%" height="100%" flexDirection="column">
				<text>carregando…</text>
			</box>
		);
	}
	const config = state.config;
	const leftMode = state.stored.left.mode;
	const rightMode = state.stored.right.mode;
	const editorOpen = state.stored.center.editorPath !== null || state.centerTab === "editor";
	const layout: ComputedLayout = layoutFor(controller.width, {
		left: { mode: leftMode, width: state.stored.left.width },
		right: { mode: rightMode, width: state.stored.right.width },
		center: { tab: state.centerTab },
		editor: { open: editorOpen, splitOpen: editorOpen && state.centerTab === "editor" },
		editorSplitOpen: editorOpen && state.centerTab === "editor",
		smartZoneCollapsed: state.stored.smartZoneCollapsed,
	});
	const labels = projectLabelOf(controller);
	const activeSession = state.sessions.find((session) => session.id === state.activeSessionId) ?? null;
	const pendingFleet = state.sessions.filter(
		(session) =>
			!session.settled &&
			(session.agentState === "needs_input" || session.agentState === "errored"),
	).length;
	const leftFocused = state.focus === "sessions" || state.focus === "projects";
	const centerFocused =
		state.focus === "chat" || state.focus === "board" || state.focus === "editor";
	const rightFocused =
		state.focus === "needs" ||
		state.focus === "files" ||
		state.focus === "diff" ||
		state.focus === "limits";
	const leftBg = panelBackground(config, "left");
	const centerBg = panelBackground(config, "center");
	const rightBg = panelBackground(config, "right");
	const statusBg = panelBackground(config, "status_bar");
	const border = (focused: boolean): string =>
		focusedBorderColor(palette, focused, state.mode) ?? palette.borderMuted;
	const header = (focused: boolean): string =>
		focused ? (state.mode === "NORMAL" ? palette.accent : palette.info) : palette.borderMuted;
	const leftWidth = Math.max(0, layout.left.width);
	const rightWidth = layout.right.drawer ? 0 : layout.right.width;
	const showLeft = leftMode !== "hidden" && leftWidth > 0;
	const showRight = layout.right.mode !== "hidden" && rightWidth > 0;
	const topBackground =
		config.background.mode === "off" ? undefined : (config.background.resolved ?? undefined);
	return (
		<box width="100%" height="100%" flexDirection="column">
			<TopBar
				palette={palette}
				background={topBackground}
				projectLabel={labels.projectLabel}
				sessionTitle={labels.sessionTitle}
				pendingFleet={pendingFleet}
				pendingApprovals={state.approvals.length}
			/>
			{state.connectionBanner !== null ? (
				<box height={1} flexShrink={0} backgroundColor={palette.bg}>
					<text fg={palette.warning} bg={palette.bg} wrapMode="none" truncate>
						{sanitizeDisplay(state.connectionBanner)}
					</text>
				</box>
			) : null}
			{state.banner !== null ? (
				<box height={1} flexShrink={0} backgroundColor={palette.bg}>
					<text fg={palette.error} bg={palette.bg} wrapMode="none" truncate>
						{sanitizeDisplay(state.banner)}
					</text>
				</box>
			) : null}
			<box flexGrow={1} flexDirection="row" overflow="hidden">
				{showLeft ? (
					<LeftSidebar
						palette={palette}
						background={leftBg}
						mode={layout.left.mode === "drawer" ? "expanded" : layout.left.mode}
						width={leftWidth}
						borderColor={border(leftFocused)}
						headerColor={header(leftFocused)}
						sessions={state.sessions}
						projects={state.projects}
						approvals={state.approvals}
						activeSessionId={state.activeSessionId}
						activeProjectId={activeSession?.projectId ?? state.activeProjectId}
						focus={state.focus}
						sessionsOpen={state.stored.left.sessionsOpen}
						projectsOpen={state.stored.left.projectsOpen}
						showSettled={state.stored.left.showSettled}
					/>
				) : null}
				<CenterPane
					controller={controller}
					palette={palette}
					background={centerBg}
					layout={layout}
					borderColor={border(centerFocused)}
					headerColor={header(centerFocused)}
					projectLabel={labels.projectLabel}
					sessionTitle={labels.sessionTitle}
					focus={state.focus}
					mode={state.mode}
					centerTab={layout.center.tab}
					width={layout.center.width}
				/>
				{showRight ? (
					<RightPane
						controller={controller}
						palette={palette}
						background={rightBg}
						width={rightWidth}
						borderColor={border(rightFocused)}
						headerColor={header(rightFocused)}
						focus={state.focus}
						tab={state.rightTab}
						approvals={state.approvals}
						diffCount={0}
					/>
				) : null}
			</box>
			<StatusBar
				palette={palette}
				config={config}
				background={statusBg}
				mode={state.mode}
				contextLabel={labels.contextLabel}
				connected={state.connected}
				daemonVersion={state.daemonVersion}
				statusMessage={state.statusMessage}
				compact={layout.statusBar === "compact"}
				width={controller.width}
			/>
		</box>
	);
}
