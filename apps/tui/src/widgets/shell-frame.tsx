import { layoutFor, sanitizeDisplay, type ComputedLayout } from "@aurora/domain";
import type { CockpitController } from "../features/cockpit";
import { focusedBorderColor, panelBackground, paletteOf } from "../shared";
import { CenterPane } from "./center-pane";
import { LeftSidebar } from "./left-sidebar";
import { ConfirmOverlay, FormOverlay, LeaderOverlay, ModelPickerOverlay, PaletteOverlay } from "./overlays";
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
	const projectsRoot = state.config?.workspace.projectsRoot ?? "~/Projects";
	const boardActive = state.centerTab === "board";
	const projectId = boardActive
		? state.stored.boardFilter
		: (active?.projectId ?? null);
	const project =
		projectId === null
			? null
			: (state.projects.find((candidate) => candidate.id === projectId) ?? null);
	const worktree = active?.worktree ?? null;
	const worktreeLabel = worktree === null ? null : worktree.label;
	const baseTitle = active === null ? "Nova sessão" : active.title === "" ? "Nova sessão" : active.title;
	const sessionTitle = boardActive
		? project === null
			? "Board (Todos)"
			: `Board (${project.name})`
		: baseTitle;
	if (project !== null) {
		const rootLabel = state.rootLabel;
		return {
			projectLabel: project.name,
			sessionTitle,
			contextLabel:
				rootLabel === null || rootLabel === ""
					? `⎇ ${sanitizeDisplay(project.name)}`
					: `⎇ ${sanitizeDisplay(project.name)} · ${sanitizeDisplay(rootLabel)}`,
			worktreeLabel,
		};
	}
	return {
		projectLabel: `⌂ ${sanitizeDisplay(projectsRoot)}`,
		sessionTitle,
		contextLabel: `⌂ ${sanitizeDisplay(projectsRoot)}`,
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
	const editorOpen = state.stored.center.editorPath !== null;
	const splitOpen = editorOpen && controller.width >= 120;
	const effectiveCenterTab =
		editorOpen && controller.width < 120 ? "editor" : state.centerTab;
	const layout: ComputedLayout = layoutFor(controller.width, {
		left: { mode: leftMode, width: state.stored.left.width },
		right: { mode: rightMode, width: state.stored.right.width },
		center: { tab: effectiveCenterTab },
		editor: { open: editorOpen, splitOpen },
		editorSplitOpen: splitOpen,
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
		state.focus === "chat" ||
		state.focus === "board" ||
		state.focus === "editor" ||
		state.focus === "terminal";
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
	const showLeft = leftMode !== "hidden" && leftWidth > 0 && !layout.left.drawer;
	const showRight =
		layout.right.mode !== "hidden" && rightWidth > 0 && layout.right.mode !== "drawer";
	const drawerWidth = Math.min(42, Math.max(0, controller.width - 10));
	const showRightDrawer = state.rightDrawerOpen && controller.width < 120;
	const showLeftDrawer = state.leftDrawerOpen && controller.width < 120;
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
					centerTab={effectiveCenterTab}
					width={layout.center.width}
					height={controller.height}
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
						diffCount={state.diff.files.length}
						projects={state.projects}
						sessions={state.sessions}
					/>
				) : null}
			</box>
			{showLeftDrawer ? (
				<box position="absolute" left={0} top={1} bottom={1} width={drawerWidth} zIndex={20}>
					<LeftSidebar
						palette={palette}
						background={leftBg}
						mode="expanded"
						width={drawerWidth}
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
				</box>
			) : null}
			{showRightDrawer ? (
				<box position="absolute" right={0} top={1} bottom={1} width={drawerWidth} zIndex={20}>
					<RightPane
						controller={controller}
						palette={palette}
						background={rightBg}
						width={drawerWidth}
						borderColor={border(rightFocused)}
						headerColor={header(rightFocused)}
						focus={state.focus}
						tab={state.rightTab}
						approvals={state.approvals}
						diffCount={state.diff.files.length}
						projects={state.projects}
						sessions={state.sessions}
					/>
				</box>
			) : null}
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
			<PaletteOverlay
				controller={controller}
				palette={palette}
				width={controller.width}
				height={controller.height}
			/>
			<ModelPickerOverlay
				controller={controller}
				palette={palette}
				width={controller.width}
				height={controller.height}
			/>
			<LeaderOverlay
				controller={controller}
				palette={palette}
				width={controller.width}
				height={controller.height}
			/>
			<FormOverlay
				controller={controller}
				palette={palette}
				width={controller.width}
				height={controller.height}
			/>
			<ConfirmOverlay
				controller={controller}
				palette={palette}
				width={controller.width}
				height={controller.height}
			/>
		</box>
	);
}
