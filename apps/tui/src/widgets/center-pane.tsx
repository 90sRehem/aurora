import type { Entry, ThemePalette } from "@aurora/contracts";
import { sanitizeDisplay } from "@aurora/domain";
import type { CockpitController } from "../features/cockpit";
import type { ComputedLayout } from "@aurora/domain";
import type { CenterTab, FocusPane, ShellMode } from "./widget-types";
import { trimTerminalInputRows, wrapTerminalText } from "../features/cockpit";

export type CenterPaneProps = {
	readonly controller: CockpitController;
	readonly palette: ThemePalette;
	readonly background: string | undefined;
	readonly layout: ComputedLayout;
	readonly borderColor: string;
	readonly headerColor: string;
	readonly projectLabel: string;
	readonly sessionTitle: string;
	readonly focus: FocusPane;
	readonly mode: ShellMode;
	readonly centerTab: CenterTab;
	readonly width: number;
	readonly height: number;
};

function payloadText(entry: Entry): string {
	const payload = entry.payload as Record<string, unknown>;
	if (entry.kind === "message" || entry.kind === "follow_up") {
		return typeof payload.text === "string" ? payload.text : "";
	}
	if (entry.kind === "tool_call") {
		return `${typeof payload.tool === "string" ? payload.tool : "tool"} ${typeof payload.argsPreview === "string" ? payload.argsPreview : ""}`;
	}
	if (entry.kind === "tool_result") {
		return typeof payload.outputPreview === "string" ? payload.outputPreview : "";
	}
	if (entry.kind === "notice" || entry.kind === "interrupt") {
		return typeof payload.text === "string" ? payload.text : "";
	}
	return "";
}

function diffCardOf(entry: Entry): {
	readonly title: string;
	readonly diff: string;
	readonly truncated: boolean;
	readonly added: number;
	readonly removed: number;
} {
	const payload = entry.payload as Record<string, unknown>;
	const diff = typeof payload.diff === "string" ? payload.diff : "";
	let added = 0;
	let removed = 0;
	for (const line of diff.split("\n")) {
		if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
		if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
	}
	return {
		title: typeof payload.title === "string" ? payload.title : "arquivos alterados",
		diff,
		truncated: payload.truncated === true,
		added,
		removed,
	};
}

function entryGlyph(entry: Entry): string {
	if (entry.role === "user") return "você";
	if (entry.role === "assistant") return "◆";
	if (entry.role === "tool") return "⚙";
	return "·";
}

function isRecordPayload(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function smartZoneSegments(percent: number): readonly string[] {
	const width = 20;
	const clamped = Math.max(0, Math.min(100, percent));
	const filled = Math.floor((clamped * width) / 100);
	const total = Array.from({ length: width }, (_unused, index) => (index < filled ? "█" : "░"));
	return [total.slice(0, 8).join(""), total.slice(8, 14).join(""), total.slice(14, 20).join("")];
}

function smartZoneColor(palette: ThemePalette, zone: "smart" | "warm" | "dumb"): string {
	if (zone === "smart") return palette.success;
	if (zone === "warm") return palette.warning;
	return palette.error;
}

function SmartZone(props: {
	readonly palette: ThemePalette;
	readonly bg: string | undefined;
	readonly session: { readonly context: { readonly tokens: number; readonly window: number; readonly percent: number; readonly zone: "smart" | "warm" | "dumb" } | null } | null;
	readonly collapsed: boolean;
}) {
	const palette = props.palette;
	const bg = props.bg;
	const context = props.session?.context ?? null;
	if (context === null) {
		return (
			<text fg={palette.fgDim} bg={bg} wrapMode="none">
				{"🧠 —"}
			</text>
		);
	}
	const icon = context.zone === "smart" ? "🧠" : context.zone === "warm" ? "⚠️" : "🧟";
	const zoneColor = smartZoneColor(palette, context.zone);
	if (props.collapsed) {
		return (
			<text fg={zoneColor} bg={bg} wrapMode="none">
				{icon}
			</text>
		);
	}
	const [first, second, third] = smartZoneSegments(context.percent);
	return (
		<box flexDirection="row" backgroundColor={bg} flexShrink={0}>
			<text fg={palette.success} bg={bg} wrapMode="none">{first ?? ""}</text>
			<text fg={palette.fgDim} bg={bg} wrapMode="none">{"│"}</text>
			<text fg={palette.warning} bg={bg} wrapMode="none">{second ?? ""}</text>
			<text fg={palette.fgDim} bg={bg} wrapMode="none">{"│"}</text>
			<text fg={palette.error} bg={bg} wrapMode="none">{third ?? ""}</text>
			<text fg={zoneColor} bg={bg} wrapMode="none">
				{` ${icon} ${context.zone} ${Math.max(0, 100 - context.percent)}% left`}
			</text>
		</box>
	);
}

function EditorPreview(props: {
	readonly controller: CockpitController;
	readonly palette: ThemePalette;
	readonly background: string | undefined;
	readonly borderColor: string;
	readonly headerColor: string;
	readonly visibleRows: number;
	readonly fullWidth: boolean;
}) {
	const controller = props.controller;
	const palette = props.palette;
	const bg = props.background;
	const editor = controller.state.editor;
	const path = editor.path !== "" ? editor.path : (controller.state.stored.center.editorPath ?? "");
	const focused = controller.state.focus === "editor";
	let body: React.ReactNode;
	if (editor.loading) {
		body = (
			<text fg={palette.fgDim} bg={bg}>
				{"carregando…"}
			</text>
		);
	} else if (editor.error !== null) {
		body = (
			<text fg={palette.error} bg={bg} wrapMode="word">
				{sanitizeDisplay(editor.error)}
			</text>
		);
	} else if (editor.contentOmitted === "sensitive") {
		body = (
			<text fg={palette.warning} bg={bg}>
				{"conteúdo omitido (sensível)"}
			</text>
		);
	} else if (editor.binary) {
		body = (
			<text fg={palette.fgMuted} bg={bg}>
				{"arquivo binário"}
			</text>
		);
	} else {
		const lines = editor.text.split("\n");
		const start = Math.max(0, Math.min(editor.scroll, Math.max(0, lines.length - 1)));
		const visible = lines.slice(start, start + Math.max(1, props.visibleRows));
		body = (
			<box flexDirection="column" backgroundColor={bg}>
				{visible.map((line, index) => {
					const lineNumber = start + index + 1;
					return (
						<box key={`line-${lineNumber}`} flexDirection="row" backgroundColor={bg}>
							<text fg={palette.fgDim} bg={bg}>
								{`${String(lineNumber).padStart(4, " ")} `}
							</text>
							<text fg={palette.fg} bg={bg} wrapMode="none" truncate>
								{sanitizeDisplay(line)}
							</text>
						</box>
					);
				})}
				{editor.truncated ? (
					<text fg={palette.fgDim} bg={bg}>
						{"… truncado"}
					</text>
				) : null}
			</box>
		);
	}
	const title = `${sanitizeDisplay(path)} · somente leitura`;
	return (
		<box
			flexGrow={1}
			flexDirection="column"
			border
			borderStyle="single"
			borderColor={focused ? props.headerColor : props.borderColor}
			backgroundColor={bg}
			overflow="hidden"
		>
			<text fg={focused ? props.headerColor : palette.fgMuted} bg={bg} wrapMode="none" truncate>
				{title}
			</text>
			{body}
			<text fg={palette.fgDim} bg={bg} wrapMode="none" truncate>
				{"j/k rolar · ctrl+d/u · g/G · e editor · q fechar"}
			</text>
		</box>
	);
}

function TerminalDrawer(props: {
	readonly controller: CockpitController;
	readonly palette: ThemePalette;
	readonly background: string | undefined;
	readonly width: number;
	readonly focused: boolean;
	readonly borderColor: string;
	readonly headerColor: string;
}) {
	const terminal = props.controller.state.terminal;
	const bg = props.background;
	const palette = props.palette;
	const rootPath = terminal.rootPath ?? "";
	const rootLabel =
		terminal.rootLabel !== null && terminal.rootLabel !== ""
			? ` (${sanitizeDisplay(terminal.rootLabel)})`
			: " (global)";
	const inputWidth = Math.max(8, props.width - 4);
	const inputRows = trimTerminalInputRows(wrapTerminalText(terminal.input, inputWidth));
	const outputRows: string[] = [];
	if (terminal.omittedBytes > 0) {
		outputRows.push(`… ${Math.ceil(terminal.omittedBytes / 1024)} KiB omitidos`);
	}
	outputRows.push(...terminal.lines.slice(-Math.max(1, 4 - outputRows.length)));
	const visibleOutput = outputRows.slice(-4);
	return (
		<box
			height={12}
			flexShrink={0}
			border
			borderStyle="single"
			borderColor={props.focused ? props.headerColor : palette.borderMuted}
			backgroundColor={bg}
			flexDirection="column"
			overflow="hidden"
		>
			<text
				fg={props.focused ? props.headerColor : palette.fgMuted}
				bg={bg}
				wrapMode="none"
				truncate
			>
				{`>_ Terminal · ${sanitizeDisplay(rootPath)}${rootLabel}`}
			</text>
			<text fg={palette.fgMuted} bg={bg} wrapMode="none" truncate>
				{"[git status]  [bun test]  [gh pr view]"}
			</text>
			<box flexGrow={1} flexDirection="column" backgroundColor={bg} overflow="hidden">
				{terminal.unavailable !== null ? (
					<text fg={palette.warning} bg={bg} wrapMode="word">
						{sanitizeDisplay(terminal.unavailable)}
					</text>
				) : (
					visibleOutput.map((line, index) => (
						<text
							key={`term-line-${index}-${line}`}
							fg={palette.fg}
							bg={bg}
							wrapMode="none"
							truncate
						>
							{sanitizeDisplay(line)}
						</text>
					))
				)}
			</box>
			{terminal.status !== null ? (
				<text fg={palette.warning} bg={bg} wrapMode="none" truncate>
					{sanitizeDisplay(terminal.status)}
				</text>
			) : null}
			{inputRows.map((row, index) => (
				<text
					key={`term-input-${index}-${row}`}
					fg={palette.fg}
					bg={bg}
					wrapMode="none"
					truncate
				>
					{`${index === 0 ? "$ " : "  "}${sanitizeDisplay(row)}${index === inputRows.length - 1 ? "▌" : ""}`}
				</text>
			))}
			<text fg={palette.fgDim} bg={bg} wrapMode="none" truncate>
				{"Tab chip · Enter executa · Esc NORMAL · Ctrl+C interrompe"}
			</text>
		</box>
	);
}

export function CenterPane(props: CenterPaneProps) {
	const { controller, palette } = props;
	const state = controller.state;
	const bg = props.background;
	const composerFocused =
		props.mode === "INSERT" &&
		props.focus === "chat" &&
		props.centerTab === "chat" &&
		state.overlay.kind === "none" &&
		state.form.kind === "none" &&
		state.confirm.kind === "none";
	const tabItems = ["1 Chat", "2 Board", "3 Editor"];
	const activeLabel =
		props.centerTab === "chat" ? "1 Chat" : props.centerTab === "board" ? "2 Board" : "3 Editor";
	const terminalTab = `>_ Term${state.terminal.running ? " ●" : ""}`;
	const terminalTabLabel = props.focus === "terminal" ? `[${terminalTab}]` : terminalTab;
	const tabsRow = (
		<text fg={palette.fgMuted} bg={bg} wrapMode="none" truncate>
			{`${tabItems.map((label) => (label === activeLabel ? `[${label}]` : label)).join("  ")}  ${terminalTabLabel}`}
		</text>
	);
	const chatBody = (
		<>
			<scrollbox
				flexGrow={1}
				flexDirection="column"
				backgroundColor={bg}
				stickyScroll
				stickyStart="bottom"
			>
				{state.entries.map((entry) => {
					if (entry.kind === "run_yourself") {
						const payload = (isRecordPayload(entry.payload) ? entry.payload : {}) as Record<string, unknown>;
						const command = typeof payload.command === "string" ? payload.command : "";
						const explanation =
							typeof payload.explanation === "string" ? payload.explanation : "";
						const focused = state.focusedCardSeq === entry.seq;
						return (
							<box key={`entry-${entry.seq}`} flexDirection="column" backgroundColor={bg} flexShrink={0}>
								<text
									fg={focused ? palette.accent : palette.fg}
									bg={bg}
									wrapMode="none"
									truncate
								>
									{"Execute você mesmo  [y] copiar · [e] executar"}
								</text>
								{explanation !== "" ? (
									<text fg={palette.fgMuted} bg={bg} wrapMode="word">
										{sanitizeDisplay(explanation)}
									</text>
								) : null}
								<text fg={palette.fg} bg={bg} wrapMode="none" truncate>
									{`$ ${sanitizeDisplay(command)}`}
								</text>
							</box>
						);
					}
					if (entry.kind === "notice" && isRecordPayload(entry.payload)) {
						const payload = entry.payload as Record<string, unknown>;
						if (payload.code === "handoff_to") {
							const targetId = typeof payload.sessionId === "string" ? payload.sessionId : "";
							const targetSession = state.sessions.find((candidate) => candidate.id === targetId);
							const targetTitle =
								targetSession === undefined || targetSession.title === ""
									? "Nova sessão"
									: targetSession.title;
							return (
								<text key={`entry-${entry.seq}`} fg={palette.accent} bg={bg} wrapMode="none" truncate>
									{`→ sessão ${sanitizeDisplay(targetTitle)}`}
								</text>
							);
						}
					}
					if (entry.kind === "diff_card") {
						const card = diffCardOf(entry);
						const expanded = state.expandedDiffSeqs.includes(entry.seq);
						if (!expanded) {
							return (
								<text key={`entry-${entry.seq}`} fg={palette.fg} bg={bg} wrapMode="none" truncate>
									{`▸ ${sanitizeDisplay(card.title)}  +${card.added} -${card.removed} · [abrir Diff →] · [e] editor`}
								</text>
							);
						}
						return (
							<box key={`entry-${entry.seq}`} flexDirection="column" backgroundColor={bg} flexShrink={0}>
								<text fg={palette.accent} bg={bg} wrapMode="none" truncate>
									{`▾ ${sanitizeDisplay(card.title)}  +${card.added} -${card.removed} · [abrir Diff →] · [e] editor`}
								</text>
								{card.diff.split("\n").slice(0, 80).map((line, index) => (
									<text
										key={`card-${entry.seq}-${index}`}
										fg={
											line.startsWith("+") && !line.startsWith("+++")
												? palette.diffAdded
												: line.startsWith("-") && !line.startsWith("---")
													? palette.diffRemoved
													: palette.fgMuted
										}
										bg={bg}
										wrapMode="none"
										truncate
									>
										{sanitizeDisplay(line)}
									</text>
								))}
								{card.truncated ? (
									<text fg={palette.fgDim} bg={bg}>
										{"… truncado"}
									</text>
								) : null}
							</box>
						);
					}
					return (
						<text key={`entry-${entry.seq}`} fg={palette.fg} bg={bg}>
							{`${entryGlyph(entry)} ${sanitizeDisplay(payloadText(entry))}`}
						</text>
					);
				})}
				{state.fragment !== null ? (
					<text fg={palette.fg} bg={bg}>
						{`◆ ${sanitizeDisplay(state.fragment.text)}`}
					</text>
				) : null}
			</scrollbox>
			<box flexDirection="column" backgroundColor={bg} flexShrink={0}>
				<textarea
					key={state.composerRevision}
					ref={controller.composerRef}
					focused={composerFocused}
					initialValue={state.draft}
					placeholder="Digite sua mensagem…"
					height={3}
					textColor={palette.fg}
					backgroundColor={bg}
					placeholderColor={palette.fgDim}
					cursorColor={palette.accent}
					selectionBg={palette.selectionBg}
					selectionFg={palette.selectionFg}
					onContentChange={() => {
						controller.actions.setDraft(controller.composerRef.current?.plainText ?? "");
					}}
				/>
				<box flexDirection="column" backgroundColor={bg} flexShrink={0}>
					<box flexDirection="row" backgroundColor={bg} flexShrink={0}>
						<SmartZone
							palette={palette}
							bg={bg}
							session={state.sessions.find((session) => session.id === state.activeSessionId) ?? null}
							collapsed={props.layout.smartZone === "icon"}
						/>
						{(() => {
							const active =
								state.sessions.find((session) => session.id === state.activeSessionId) ?? null;
							const zone = active?.context?.zone ?? null;
							if (zone !== "warm" && zone !== "dumb") return null;
							return (
								<text
									fg={zone === "warm" ? palette.warning : palette.error}
									bg={bg}
									wrapMode="none"
								>
									{"  ↻ [H] Handoff"}
								</text>
							);
						})()}
						{(() => {
							const queued = state.turns.filter((turn) => turn.status === "queued").length;
							if (queued === 0) return null;
							return (
								<text fg={palette.warning} bg={bg} wrapMode="none">
									{`  fila: ${queued}`}
								</text>
							);
						})()}
						<box flexGrow={1} backgroundColor={bg} />
					</box>
					<box flexDirection="row" backgroundColor={bg} flexShrink={0}>
						<box flexGrow={1} backgroundColor={bg} />
						{(() => {
							const active =
								state.sessions.find((session) => session.id === state.activeSessionId) ?? null;
							if (active === null) return null;
							return (
								<text fg={palette.fgMuted} bg={bg} wrapMode="none" truncate>
									{`${active.permissionMode} · ${active.modelRef} · ${active.thinkingLevel}`}
								</text>
							);
						})()}
					</box>
				</box>
				<text fg={palette.fgDim} bg={bg} wrapMode="none" truncate>
					{"Alt+Enter nova linha · Enter envia"}
				</text>
			</box>
		</>
	);
	if (props.centerTab === "chat") {
		const splitOpen = props.layout.center.splitOpen && state.stored.center.editorPath !== null;
		return (
			<box
				flexGrow={1}
				flexDirection="column"
				border
				borderStyle="single"
				borderColor={props.borderColor}
				backgroundColor={bg}
				overflow="hidden"
			>
				<text fg={props.headerColor} bg={bg} wrapMode="none" truncate>
					{`CHAT · ${sanitizeDisplay(props.projectLabel)} / ${sanitizeDisplay(props.sessionTitle)}`}
				</text>
				{tabsRow}
				<box flexGrow={1} flexDirection="row" backgroundColor={bg}>
					<box flexGrow={1} flexDirection="column" backgroundColor={bg}>
						{chatBody}
					</box>
					{splitOpen ? (
						<box flexGrow={1} backgroundColor={bg}>
							<EditorPreview
								controller={controller}
								palette={palette}
								background={bg}
								borderColor={palette.borderMuted}
								headerColor={props.headerColor}
								visibleRows={Math.max(3, props.height - 12)}
								fullWidth={false}
							/>
						</box>
					) : null}
				</box>
				{state.terminal.open ? (
					<TerminalDrawer
						controller={controller}
						palette={palette}
						background={bg}
						width={props.width}
						focused={props.focus === "terminal"}
						borderColor={props.borderColor}
						headerColor={props.headerColor}
					/>
				) : null}
			</box>
		);
	}
	if (props.centerTab === "board") {
		const activeFilter = state.stored.boardFilter;
		const pills: Array<{ id: string | null; label: string }> = [
			{ id: null, label: "Todos os projetos" },
			...state.projects.map((project) => ({ id: project.id, label: sanitizeDisplay(project.name) })),
		];
		return (
			<box
				flexGrow={1}
				flexDirection="column"
				border
				borderStyle="single"
				borderColor={props.borderColor}
				backgroundColor={bg}
				overflow="hidden"
			>
				<text fg={props.headerColor} bg={bg} wrapMode="none" truncate>
					{"▤ Board"}
				</text>
				{tabsRow}
				<text fg={palette.fgMuted} bg={bg} wrapMode="none" truncate>
					{`${pills
						.map((pill) => (pill.id === activeFilter ? `[${pill.label}]` : pill.label))
						.join("  ")}  [f]`}
				</text>
				<text fg={palette.fgDim} bg={bg} wrapMode="none" truncate>
					{"[f] alternar pill"}
				</text>
				<text fg={palette.fg} bg={bg} wrapMode="none">
					{"Board do FactoryRun - disponível no slice FactoryRun"}
				</text>
				{state.terminal.open ? (
					<TerminalDrawer
						controller={controller}
						palette={palette}
						background={bg}
						width={props.width}
						focused={props.focus === "terminal"}
						borderColor={props.borderColor}
						headerColor={props.headerColor}
					/>
				) : null}
			</box>
		);
	}
	return (
		<box
			flexGrow={1}
			flexDirection="column"
			border
			borderStyle="single"
			borderColor={props.borderColor}
			backgroundColor={bg}
			overflow="hidden"
		>
			{tabsRow}
			<EditorPreview
				controller={controller}
				palette={palette}
				background={bg}
				borderColor={props.borderColor}
				headerColor={props.headerColor}
				visibleRows={Math.max(3, props.height - 10)}
				fullWidth
			/>
			{state.terminal.open ? (
				<TerminalDrawer
					controller={controller}
					palette={palette}
					background={bg}
					width={props.width}
					focused={props.focus === "terminal"}
					borderColor={props.borderColor}
					headerColor={props.headerColor}
				/>
			) : null}
		</box>
	);
}
