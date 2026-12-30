import type { ThemePalette } from "@aurora/contracts";
import { sanitizeDisplay } from "@aurora/domain";
import type { CockpitController } from "../features/cockpit";

export type PaletteOverlayProps = {
	readonly controller: CockpitController;
	readonly palette: ThemePalette;
	readonly width: number;
	readonly height: number;
};

export function PaletteOverlay(props: PaletteOverlayProps) {
	const controller = props.controller;
	const { palette } = props;
	const overlay = controller.state.overlay;
	if (overlay.kind !== "palette") return null;
	const bg = palette.surfaceAlt;
	const width = Math.min(82, Math.max(48, props.width - 24));
	const height = Math.min(20, Math.max(8, props.height - 8));
	const items = controller.paletteVisibleItems;
	const maxRows = Math.max(1, height - 5);
	const start = Math.max(0, Math.min(overlay.selected - maxRows + 2, items.length - maxRows));
	const visible = items.slice(Math.max(0, start), Math.max(0, start) + maxRows);
	return (
		<box
			position="absolute"
			left={Math.max(1, Math.floor((props.width - width) / 2))}
			top={4}
			width={width}
			height={height}
			zIndex={50}
			border
			borderStyle="single"
			borderColor={palette.accent}
			backgroundColor={bg}
			flexDirection="column"
			overflow="hidden"
		>
			<text fg={palette.accent} bg={bg} wrapMode="none" truncate>
				{"Ctrl+P"}
			</text>
			<text fg={palette.fgDim} bg={bg} wrapMode="none" truncate>
				{"Esc fechar · Tab escopo"}
			</text>
			<text fg={palette.fgMuted} bg={bg} wrapMode="none" truncate>
				{controller.paletteScopes
					.map((scope, index) =>
						index === overlay.scopeIndex ? `[${scope}]` : scope,
					)
					.join("  ")}
			</text>
			<text fg={palette.fg} bg={bg} wrapMode="none" truncate>
				{`› ${sanitizeDisplay(overlay.query)}`}
			</text>
			{visible.length === 0 ? (
				<text fg={palette.fgDim} bg={bg} wrapMode="none" truncate>
					{"Nenhum resultado"}
				</text>
			) : (
				visible.map((item, index) => {
					const actualIndex = Math.max(0, start) + index;
					const selected = actualIndex === overlay.selected;
					return (
						<box key={item.id} flexDirection="row" backgroundColor={bg}>
							<text
								fg={selected ? palette.accent : palette.fg}
								bg={bg}
								wrapMode="none"
								truncate
							>
								{`${selected ? "›" : " "} ${sanitizeDisplay(item.label)}`}
							</text>
							<box flexGrow={1} backgroundColor={bg} />
							<text fg={palette.fgDim} bg={bg} wrapMode="none">
								{item.chord}
							</text>
						</box>
					);
				})
			)}
		</box>
	);
}

export type ModelPickerOverlayProps = {
	readonly controller: CockpitController;
	readonly palette: ThemePalette;
	readonly width: number;
	readonly height: number;
};

export function ModelPickerOverlay(props: ModelPickerOverlayProps) {
	const { controller, palette } = props;
	const overlay = controller.state.overlay;
	if (overlay.kind !== "model_picker") return null;
	const picker = overlay.picker;
	const bg = palette.surfaceAlt;
	const chosen = picker.models[picker.selectedModel];
	const width = Math.min(84, Math.max(48, props.width - 24));
	return (
		<box
			position="absolute"
			left={Math.max(1, Math.floor((props.width - width) / 2))}
			top={4}
			width={width}
			height={Math.min(22, Math.max(10, props.height - 10))}
			zIndex={65}
			border
			borderStyle="single"
			borderColor={palette.accent}
			backgroundColor={bg}
			flexDirection="column"
			overflow="hidden"
		>
			<text fg={palette.info} bg={bg} wrapMode="none" truncate>
				{"⚡ Modelo, Thinking & Modo (Ctrl+M)"}
			</text>
			{picker.loading ? (
				<text fg={palette.fgDim} bg={bg}>
					{"carregando…"}
				</text>
			) : picker.models.length === 0 ? (
				<text fg={palette.fgDim} bg={bg}>
					{"Nenhum modelo disponível"}
				</text>
			) : (
				picker.models.map((model, index) => {
					const selected = index === picker.selectedModel;
					return (
						<text
							key={`${model.ref}-${index}`}
							fg={selected ? palette.accent : model.available ? palette.fg : palette.fgDim}
							bg={bg}
							wrapMode="none"
							truncate
						>
							{`${selected ? "›" : " "} ${model.ref} (${model.provider})${model.available ? "" : " · indisponível"}`}
						</text>
					);
				})
			)}
			<box flexGrow={1} backgroundColor={bg} />
			<text fg={palette.fgMuted} bg={bg} wrapMode="none" truncate>
				{picker.models.length === 0
					? "Thinking: —"
					: `Thinking: ${(chosen?.thinkingLevels ?? [])
							.map((level, index) =>
								index === picker.selectedThinking ? `[${level}]` : level,
							)
							.join(" ")}`}
			</text>
			<text fg={palette.fgMuted} bg={bg} wrapMode="none" truncate>
				{`Edits: ${picker.selectedPermission === "ask" ? "[ask]" : "ask"} / ${picker.selectedPermission === "auto" ? "[auto-edits]" : "auto-edits"}`}
			</text>
			<text fg={palette.fgDim} bg={bg} wrapMode="none" truncate>
				{"shell: sempre once por chamada"}
			</text>
			{picker.error !== null ? (
				<text fg={palette.error} bg={bg} wrapMode="word">
					{sanitizeDisplay(picker.error)}
				</text>
			) : null}
			<text fg={palette.fgDim} bg={bg} wrapMode="none" truncate>
				{"↑/↓ modelo · ←/→ thinking · Tab edits · Enter aplicar · Esc fechar"}
			</text>
		</box>
	);
}

export type LeaderOverlayProps = {
	readonly controller: CockpitController;
	readonly palette: ThemePalette;
	readonly width: number;
	readonly height: number;
};

export function LeaderOverlay(props: LeaderOverlayProps) {
	const controller = props.controller;
	const { palette } = props;
	if (controller.state.overlay.kind !== "leader") return null;
	const bg = palette.surfaceAlt;
	const ui = controller.leaderUi;
	const help = controller.leaderHelp;
	const hints = ui === "both" || ui === "hints";
	const whichKey = ui === "both" || ui === "which-key";
	const leftHints = help.filter((entry) =>
		["focus_sessions", "focus_projects", "open_board", "cycle_left_sidebar"].includes(entry.action),
	);
	const centerHints = help.filter((entry) =>
		[
			"focus_chat",
			"focus_editor",
			"select_model",
			"toggle_terminal",
			"handoff",
			"toggle_smart_zone",
			"center_chat",
			"center_board",
			"center_editor",
		].includes(entry.action),
	);
	const rightHints = help.filter((entry) =>
		["focus_approvals", "focus_files", "open_diff", "open_limits"].includes(entry.action),
	);
	return (
		<>
			{hints ? (
				<>
					<box
						position="absolute"
						left={1}
						top={2}
						zIndex={55}
						backgroundColor={bg}
						flexDirection="column"
					>
						{leftHints.map((entry) => (
							<text key={entry.action} fg={palette.accent} bg={bg} wrapMode="none">
								{`[${entry.chord}] ${entry.label}`}
							</text>
						))}
					</box>
					<box
						position="absolute"
						left={Math.min(30, Math.floor(props.width / 3))}
						top={2}
						zIndex={55}
						backgroundColor={bg}
						flexDirection="column"
					>
						{centerHints.map((entry) => (
							<text key={entry.action} fg={palette.accent} bg={bg} wrapMode="none">
								{`[${entry.chord}] ${entry.label}`}
							</text>
						))}
					</box>
					<box
						position="absolute"
						right={1}
						top={2}
						zIndex={55}
						backgroundColor={bg}
						flexDirection="column"
					>
						{rightHints.map((entry) => (
							<text key={entry.action} fg={palette.accent} bg={bg} wrapMode="none">
								{`[${entry.chord}] ${entry.label}`}
							</text>
						))}
					</box>
				</>
			) : null}
			{whichKey ? (
				<box
					position="absolute"
					right={1}
					bottom={2}
					width={Math.min(46, Math.max(28, props.width - 20))}
					height={help.length + 2}
					zIndex={60}
					border
					borderStyle="single"
					borderColor={palette.accent}
					backgroundColor={bg}
					flexDirection="column"
					overflow="hidden"
				>
					<text fg={palette.accent} bg={bg} wrapMode="none" truncate>
						{"⎵ LEADER (flutuante)"}
					</text>
					<text fg={palette.fgDim} bg={bg} wrapMode="none" truncate>
						{"Esc"}
					</text>
					{help.map((entry) => (
						<text key={entry.action} fg={palette.fg} bg={bg} wrapMode="none" truncate>
							{`${entry.chord}  ${entry.label}`}
						</text>
					))}
				</box>
			) : null}
		</>
	);
}

export type FormOverlayProps = {
	readonly controller: CockpitController;
	readonly palette: ThemePalette;
	readonly width: number;
	readonly height: number;
};

export function FormOverlay(props: FormOverlayProps) {
	const { controller, palette } = props;
	const form = controller.state.form;
	if (form.kind === "none") return null;
	const bg = palette.surfaceAlt;
	const project =
		form.kind === "new_session" && form.projectId !== null
			? (controller.state.projects.find((candidate) => candidate.id === form.projectId) ?? null)
			: null;
	const lines: Array<{ text: string; active: boolean }> =
		form.kind === "new_session"
			? [
					{
						text: `Projeto: ${project === null ? "nenhum (avulso)" : sanitizeDisplay(project.name)}`,
						active: form.field === "project",
					},
					{ text: `Título: ${sanitizeDisplay(form.title)}`, active: form.field === "title" },
					{
						text: `Worktree isolada (fob)? [y/N] ${form.isolated ? "y" : "n"}`,
						active: form.field === "isolated",
					},
				]
			: [
					{ text: `rootPath: ${sanitizeDisplay(form.rootPath)}`, active: form.field === "rootPath" },
					{ text: `name: ${sanitizeDisplay(form.name)}`, active: form.field === "name" },
				];
	const error = form.error;
	return (
		<box
			position="absolute"
			left={Math.max(2, Math.floor(props.width / 2) - 26)}
			top={6}
			width={Math.min(64, Math.max(40, props.width - 16))}
			height={7 + (error === null ? 0 : 1)}
			zIndex={70}
			border
			borderStyle="single"
			borderColor={palette.accent}
			backgroundColor={bg}
			flexDirection="column"
		>
			<text fg={palette.accent} bg={bg} wrapMode="none" truncate>
				{form.kind === "new_session" ? "Nova sessão" : "Registrar projeto"}
			</text>
			{lines.map((line, index) => (
				<text
					key={`${index}-${line.text}`}
					fg={line.active ? palette.accent : palette.fg}
					bg={bg}
					wrapMode="none"
					truncate
				>
					{`${line.active ? "›" : " "} ${line.text}`}
				</text>
			))}
			<text fg={palette.fgDim} bg={bg} wrapMode="none" truncate>
				{"Tab campo · Enter confirmar · Esc cancelar"}
			</text>
			{error !== null ? (
				<text fg={palette.error} bg={bg} wrapMode="none" truncate>
					{sanitizeDisplay(error)}
				</text>
			) : null}
		</box>
	);
}

export type ConfirmOverlayProps = {
	readonly controller: CockpitController;
	readonly palette: ThemePalette;
	readonly width: number;
	readonly height: number;
};

export function ConfirmOverlay(props: ConfirmOverlayProps) {
	const { controller, palette } = props;
	const confirm = controller.state.confirm;
	if (confirm.kind === "none") return null;
	const bg = palette.surfaceAlt;
	const visibleLines = confirm.lines.slice(0, 12);
	return (
		<box
			position="absolute"
			left={Math.max(2, Math.floor(props.width / 2) - 30)}
			top={5}
			width={Math.min(72, Math.max(44, props.width - 16))}
			height={Math.min(20, 5 + visibleLines.length + (confirm.error === null ? 0 : 1))}
			zIndex={75}
			border
			borderStyle="single"
			borderColor={palette.warning}
			backgroundColor={bg}
			flexDirection="column"
			overflow="hidden"
		>
			<text fg={palette.warning} bg={bg} wrapMode="none" truncate>
				{sanitizeDisplay(confirm.title)}
			</text>
			{visibleLines.map((line, index) => (
				<text
					key={`${index}-${line}`}
					fg={palette.fg}
					bg={bg}
					wrapMode="none"
					truncate
				>
					{sanitizeDisplay(line)}
				</text>
			))}
			<text fg={palette.fgDim} bg={bg} wrapMode="none" truncate>
				{"[y] confirmar · [n/Esc] cancelar"}
			</text>
			{confirm.error !== null ? (
				<text fg={palette.error} bg={bg} wrapMode="none" truncate>
					{sanitizeDisplay(confirm.error)}
				</text>
			) : null}
		</box>
	);
}
