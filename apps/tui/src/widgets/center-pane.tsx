import type { Entry, ThemePalette } from "@aurora/contracts";
import { sanitizeDisplay } from "@aurora/domain";
import type { CockpitController } from "../features/cockpit";
import type { ComputedLayout } from "@aurora/domain";
import type { CenterTab, FocusPane, ShellMode } from "./widget-types";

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
	const tabsRow = (
		<text fg={palette.fgMuted} bg={bg} wrapMode="none" truncate>
			{`${tabItems.map((label) => (label === activeLabel ? `[${label}]` : label)).join("  ")}  >_ Term`}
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
		</box>
	);
}
