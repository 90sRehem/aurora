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

function diffSectionsByPath(unifiedDiff: string): Map<string, string> {
	const map = new Map<string, string>();
	const lines = unifiedDiff.split("\n");
	let currentPath: string | null = null;
	let currentLines: string[] = [];
	const flush = (): void => {
		if (currentPath !== null) map.set(currentPath, currentLines.join("\n"));
	};
	for (const line of lines) {
		if (line.startsWith("diff --git ")) {
			flush();
			currentPath = null;
			currentLines = [line];
			continue;
		}
		if (currentLines.length === 0) continue;
		currentLines.push(line);
		if (line.startsWith("+++ b/")) {
			currentPath = line.slice("+++ b/".length).trim();
		} else if (line.startsWith("--- a/") && currentPath === null) {
			currentPath = line.slice("--- a/".length).trim();
		}
	}
	flush();
	return map;
}

function omittedLabel(reason: "sensitive" | "symlink" | "not_regular"): string {
	if (reason === "sensitive") return "conteúdo omitido (sensível)";
	if (reason === "symlink") return "symlink não seguido";
	return "arquivo não regular";
}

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
					{props.controller.state.files.root !== null ? (
						<text fg={palette.fg} bg={bg} wrapMode="none" truncate>
							{sanitizeDisplay(props.controller.state.files.root.path)}
						</text>
					) : null}
					{props.controller.state.files.path !== "" ? (
						<text fg={palette.fgMuted} bg={bg} wrapMode="none" truncate>
							{`/${sanitizeDisplay(props.controller.state.files.path)}`}
						</text>
					) : null}
					{props.controller.state.files.error !== null ? (
						<text fg={palette.error} bg={bg} wrapMode="word">
							{sanitizeDisplay(props.controller.state.files.error)}
						</text>
					) : (
						<scrollbox flexDirection="column" backgroundColor={bg} flexGrow={1}>
							{props.controller.state.files.entries.map((entry, index) => {
								const selected = index === props.controller.state.files.selected;
								const root = props.controller.state.files.root;
								const fullPath =
									root === null
										? ""
										: props.controller.state.files.path === ""
											? `${root.path}/${entry.name}`
											: `${root.path}/${props.controller.state.files.path}/${entry.name}`;
								const project =
									props.controller.state.files.scope === "projects_root" &&
									entry.kind === "dir"
										? (props.projects.find(
												(candidate) =>
													candidate.rootPath === fullPath ||
													candidate.rootPath.endsWith(`/${entry.name}`),
											) ?? null)
										: null;
								const suffix = entry.kind === "dir" ? "/" : "";
								const git = entry.git === null ? "" : ` ${entry.git}`;
								const sensitive = entry.sensitive ? " [sensível]" : "";
								const marker = project === null ? "" : " (projeto)";
								const prefix = entry.kind === "symlink" ? "↪ " : entry.kind === "other" ? "• " : "";
								return (
									<text
										key={`${entry.name}-${index}`}
										fg={selected ? palette.accent : palette.fg}
										bg={bg}
										wrapMode="none"
										truncate
									>
										{`${selected ? "›" : " "} ${prefix}${sanitizeDisplay(entry.name)}${suffix}${git}${sensitive}${marker}`}
									</text>
								);
							})}
						</scrollbox>
					)}
					{props.controller.state.files.scope !== null &&
					props.controller.state.files.scope !== "projects_root" &&
					props.controller.state.files.path === "" ? (
						<text fg={palette.fgMuted} bg={bg} wrapMode="none" truncate>
							{"[u] ~/Projects"}
						</text>
					) : null}
					<text fg={palette.fgDim} bg={bg} wrapMode="none" truncate>
						{"j/k mover · enter abrir · u subir · e editor"}
					</text>
				</box>
			) : null}
			{props.tab === "diff" ? (
				<box flexDirection="column" backgroundColor={bg} flexGrow={1}>
					{props.controller.state.diff.error !== null ? (
						<text fg={palette.warning} bg={bg} wrapMode="word">
							{sanitizeDisplay(props.controller.state.diff.error)}
						</text>
					) : props.controller.state.diff.loading ? (
						<text fg={palette.fgDim} bg={bg}>
							{"carregando…"}
						</text>
					) : props.controller.state.diff.files.length === 0 ? (
						<text fg={palette.fgDim} bg={bg}>
							{"Sem alterações"}
						</text>
					) : (
						<>
							<scrollbox
								flexShrink={0}
								height={Math.min(
									8,
									Math.max(2, props.controller.state.diff.files.length),
								)}
								flexDirection="column"
								backgroundColor={bg}
							>
								{props.controller.state.diff.files.map((file, index) => {
									const selected = index === props.controller.state.diff.selected;
									return (
										<text
											key={`diff-file-${file.path}-${index}`}
											fg={selected ? palette.accent : palette.fg}
											bg={bg}
											wrapMode="none"
											truncate
										>
											{`${selected ? "›" : " "} ${file.status} ${sanitizeDisplay(file.path)} +${file.added} -${file.removed}`}
										</text>
									);
								})}
							</scrollbox>
							{(() => {
								const diffState = props.controller.state.diff;
								const selected =
									diffState.files[diffState.selected] ?? diffState.files[0];
								if (selected === undefined) return null;
								if (selected.contentOmitted !== null) {
									return (
										<text fg={palette.warning} bg={bg} wrapMode="word">
											{omittedLabel(selected.contentOmitted)}
										</text>
									);
								}
								if (selected.binary) {
									return (
										<text fg={palette.fgMuted} bg={bg}>
											{"arquivo binário"}
										</text>
									);
								}
								const sections = diffSectionsByPath(diffState.unifiedDiff);
								const section = sections.get(selected.path) ?? "";
								if (section === "") {
									return (
										<text fg={palette.fgDim} bg={bg}>
											{"Sem hunk"}
										</text>
									);
								}
								return (
									<scrollbox
										flexGrow={1}
										flexDirection="column"
										backgroundColor={bg}
									>
										{section.split("\n").map((line, index) => {
											const color =
												line.startsWith("+") && !line.startsWith("+++")
													? palette.diffAdded
													: line.startsWith("-") && !line.startsWith("---")
														? palette.diffRemoved
														: line.startsWith("@@") || line.startsWith("diff --git") || line.startsWith("---") || line.startsWith("+++")
															? palette.fgDim
															: palette.fg;
											return (
												<text
													key={`diff-line-${index}`}
													fg={color}
													bg={bg}
													wrapMode="none"
													truncate
												>
													{sanitizeDisplay(line)}
												</text>
											);
										})}
									</scrollbox>
								);
							})()}
							{props.controller.state.diff.truncated ? (
								<text fg={palette.fgDim} bg={bg} wrapMode="none" truncate>
									{"… diff truncado"}
								</text>
							) : null}
						</>
					)}
					<text fg={palette.fgDim} bg={bg} wrapMode="none" truncate>
						{"j/k arquivo · e editor"}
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
