export {
	focusedBorderColor,
	paletteOf,
	panelBackground,
	surfaceBackground,
	themeNameOf,
	type SurfaceKey,
} from "./theme";
export {
	createHttpAuroraClient,
	ApiRequestError,
	requestId,
	type ApiError,
	type ApprovalListResponse,
	type AuroraClient,
	type CreateSessionInput,
	type DiffFileEntry,
	type DiffResponse,
	type FileContentResponse,
	type FileEntry,
	type FilesResponse,
	type FilesScope,
	type HttpAuroraClientOptions,
	type ProjectListResponse,
	type SessionListResponse,
	type UpdateSessionInput,
} from "./api";
export { parseSseBlock, readSseStream, type SseEvent } from "./sse-parse";
export { shellSignalsSuspended, suspendShellSignals } from "./shell-signal-guard";
export {
	defaultUiState,
	parseUiState,
	readUiState,
	uiStatePath,
	writeUiState,
	type StoredUiState,
} from "./state-file";
