import type {
	Approval,
	ConfigView,
	HealthResponse,
	MessageReceipt,
	ModelInfo,
	Project,
	Session,
	ThinkingLevel,
	UpdateThemeRequest,
} from "@aurora/contracts";
import { readSseStream, type SseEvent } from "./sse-parse";

export type ApiError = {
	readonly status: number;
	readonly code: string;
	readonly message: string;
	readonly body: Record<string, unknown>;
};

export class ApiRequestError extends Error {
	readonly status: number;
	readonly code: string;
	readonly body: Record<string, unknown>;
	constructor(status: number, code: string, message: string, body: Record<string, unknown>) {
		super(message);
		this.name = "ApiRequestError";
		this.status = status;
		this.code = code;
		this.body = body;
	}
}

export type SessionServiceEvent = SseEvent;

export type SessionListResponse = { readonly sessions: readonly Session[] };
export type ProjectListResponse = { readonly projects: readonly Project[] };
export type ApprovalListResponse = { readonly approvals: readonly Approval[]; readonly pendingCount: number; readonly rev: number };

export type CreateSessionInput = {
	readonly cwd?: string;
	readonly projectId?: string;
	readonly title?: string;
	readonly modelRef?: string;
	readonly thinkingLevel?: ThinkingLevel;
	readonly worktree?: "none" | "isolated";
};

export type FileEntry = {
	readonly name: string;
	readonly kind: "file" | "dir" | "symlink" | "other";
	readonly size: number;
	readonly git: "M" | "A" | "?" | null;
	readonly sensitive: boolean;
};

export type FilesScope = "projects_root" | "project" | "session";

export type FilesResponse = {
	readonly root: { readonly kind: string; readonly label: string; readonly path: string };
	readonly path: string;
	readonly entries: readonly FileEntry[];
	readonly truncated: boolean;
};

export type FileContentResponse = {
	readonly path: string;
	readonly size: number;
	readonly binary: boolean;
	readonly contentOmitted: string | null;
	readonly truncated: boolean;
	readonly text: string;
};

export type DiffFileEntry = {
	readonly path: string;
	readonly status: "M" | "A" | "D" | "R" | "?";
	readonly added: number;
	readonly removed: number;
	readonly binary: boolean;
	readonly contentOmitted: "sensitive" | "symlink" | "not_regular" | null;
};

export type DiffResponse = {
	readonly files: readonly DiffFileEntry[];
	readonly unifiedDiff: string;
	readonly truncated: boolean;
	readonly worktreePath: string | null;
	readonly root: { readonly kind: string; readonly path: string; readonly label: string };
	readonly base: { readonly sha: string };
	readonly head: { readonly sha: string };
};

export type UpdateSessionInput = Partial<{
	readonly title: string;
	readonly modelRef: string;
	readonly thinkingLevel: ThinkingLevel;
	readonly permissionMode: "ask" | "auto";
	readonly settled: boolean;
}>;

export type AuroraClient = {
	getHealth(): Promise<HealthResponse>;
	getConfig(): Promise<ConfigView>;
	getSessions(): Promise<readonly Session[]>;
	getProjects(): Promise<readonly Project[]>;
	getApprovals(): Promise<ApprovalListResponse>;
	createSession(input: CreateSessionInput): Promise<Session>;
	createProject(input: { readonly name: string; readonly rootPath: string }): Promise<Project>;
	getFiles(input: { readonly scope: FilesScope; readonly id?: string; readonly path?: string }): Promise<FilesResponse>;
	getFilesContent(input: { readonly scope: FilesScope; readonly id?: string; readonly path: string }): Promise<FileContentResponse>;
	getSessionRoot(sessionId: string): Promise<{ readonly root: { readonly kind: string; readonly path: string; readonly label: string } }>;
	getSessionDiff?(sessionId: string): Promise<DiffResponse>;
	getModels?(): Promise<{ readonly models: readonly ModelInfo[] }>;
	handoffSession?(sessionId: string, input: { readonly requestId: string }): Promise<{ readonly turnId: string }>;
	runYourself?(
		sessionId: string,
		input: {
			readonly requestId: string;
			readonly seq: number;
			readonly commandSha256: string;
			readonly root: string;
		},
	): Promise<{
		readonly operationId: string;
		readonly command: string;
		readonly root: string;
	}>;
	runYourselfResult?(
		sessionId: string,
		operationId: string,
		input: { readonly exitCode: number },
	): Promise<{ readonly outcome: "completed" | "failed" }>;
	updateSession(id: string, input: UpdateSessionInput): Promise<Session>;
	releaseWorktree?(
		id: string,
		input: { readonly discardIgnored?: boolean; readonly confirmDigest?: string },
	): Promise<Session>;
	discardWorktree?(
		id: string,
		input: {
			readonly requestId: string;
			readonly confirmPath?: string;
			readonly confirmDigest?: string;
		},
	): Promise<{ readonly session: Session; readonly recoveryRef: string }>;
	resolveApproval(id: string, input: {
		readonly action: "approve" | "deny" | "reply";
		readonly digest: string;
		readonly grantScope?: "once" | "session" | "always";
		readonly note?: string;
		readonly optionId?: string;
	}): Promise<Approval>;
	sendMessage(id: string, input: { requestId: string; content: string; mode?: "send" | "steer"; turnId?: string }): Promise<MessageReceipt>;
	abortSession(id: string): Promise<void>;
	closeSession(id: string): Promise<Session>;
	forkSession(id: string, input?: { atSeq?: number }): Promise<Session>;
	updateTheme(input: UpdateThemeRequest): Promise<void>;
	openSessionEvents(
		sessionId: string,
		afterSeq: number | null,
		onEvent: (event: SseEvent) => void,
		signal: AbortSignal,
	): Promise<void>;
	openApprovalEvents(onEvent: (event: SseEvent) => void, signal: AbortSignal): Promise<void>;
	openDaemonEvents(onEvent: (event: SseEvent) => void, signal: AbortSignal): Promise<void>;
};

export type HttpAuroraClientOptions = {
	readonly baseUrl: string;
	readonly token: string;
	readonly fetchImpl?: typeof fetch;
};

export function createHttpAuroraClient(options: HttpAuroraClientOptions): AuroraClient {
	const fetchImpl = options.fetchImpl ?? fetch;
	const base = options.baseUrl.replace(/\/$/, "");

	function headers(json: boolean): Record<string, string> {
		const head: Record<string, string> = { authorization: `Bearer ${options.token}` };
		if (json) {
			head["content-type"] = "application/json";
		}
		return head;
	}

	async function request<T>(
		method: string,
		path: string,
		body?: unknown,
		signal?: AbortSignal,
	): Promise<T> {
		const init: RequestInit = {
			method,
			headers: headers(body !== undefined),
		};
		if (body !== undefined) {
			init.body = JSON.stringify(body);
		}
		if (signal !== undefined) {
			init.signal = signal;
		}
		const response = await fetchImpl(`${base}${path}`, init);
		const raw = await response.text();
		let parsed: unknown = null;
		if (raw !== "") {
			try {
				parsed = JSON.parse(raw) as unknown;
			} catch {
				parsed = null;
			}
		}
		const record =
			parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: {};
		if (!response.ok) {
			const code = typeof record.error === "string" ? record.error : `http_${response.status}`;
			const message = typeof record.message === "string" ? record.message : `HTTP ${response.status}`;
			throw new ApiRequestError(response.status, code, message, record);
		}
		return parsed as T;
	}

	async function stream(
		path: string,
		onEvent: (event: SseEvent) => void,
		signal: AbortSignal,
	): Promise<void> {
		const response = await fetchImpl(`${base}${path}`, {
			method: "GET",
			headers: headers(false),
			signal,
		});
		if (!response.ok) {
			let code = `http_${response.status}`;
			let message = `HTTP ${response.status}`;
			try {
				const body = (await response.json()) as Record<string, unknown>;
				if (typeof body.error === "string") code = body.error;
				if (typeof body.message === "string") message = body.message;
			} catch {
				// The body was not JSON.
			}
			throw new ApiRequestError(response.status, code, message, {});
		}
		await readSseStream(response, onEvent);
	}

	return {
		async getHealth() {
			return await request<HealthResponse>("GET", "/api/health");
		},
		async getConfig() {
			return await request<ConfigView>("GET", "/api/config");
		},
		async getSessions() {
			const body = await request<SessionListResponse>("GET", "/api/sessions");
			return body.sessions;
		},
		async getProjects() {
			const body = await request<ProjectListResponse>("GET", "/api/projects");
			return body.projects;
		},
		async getApprovals() {
			return await request<ApprovalListResponse>("GET", "/api/approvals?status=pending");
		},
		async createSession(input) {
			const body = await request<{ session: Session }>("POST", "/api/sessions", input);
			return body.session;
		},
		async createProject(input) {
			const body = await request<{ project: Project }>("POST", "/api/projects", input);
			return body.project;
		},
		async getFiles(input) {
			const params = new URLSearchParams();
			params.set("scope", input.scope);
			if (input.id !== undefined) params.set("id", input.id);
			if (input.path !== undefined) params.set("path", input.path);
			return await request<FilesResponse>("GET", `/api/files?${params.toString()}`);
		},
		async getFilesContent(input) {
			const params = new URLSearchParams();
			params.set("scope", input.scope);
			if (input.id !== undefined) params.set("id", input.id);
			params.set("path", input.path);
			return await request<FileContentResponse>("GET", `/api/files/content?${params.toString()}`);
		},
		async getSessionRoot(sessionId) {
			return await request<{ root: { kind: string; path: string; label: string } }>(
				"GET",
				`/api/sessions/${encodeURIComponent(sessionId)}/root`,
			);
		},
		async getSessionDiff(sessionId) {
			return await request<DiffResponse>(
				"GET",
				`/api/sessions/${encodeURIComponent(sessionId)}/diff`,
			);
		},
		async getModels() {
			return await request<{ readonly models: readonly ModelInfo[] }>("GET", "/api/models");
		},
		async handoffSession(sessionId, input) {
			return await request<{ readonly turnId: string }>(
				"POST",
				`/api/sessions/${encodeURIComponent(sessionId)}/handoff`,
				input,
			);
		},
		async runYourself(sessionId, input) {
			return await request<{
				readonly operationId: string;
				readonly command: string;
				readonly root: string;
			}>(
				"POST",
				`/api/sessions/${encodeURIComponent(sessionId)}/run-yourself`,
				input,
			);
		},
		async runYourselfResult(sessionId, operationId, input) {
			return await request<{ readonly outcome: "completed" | "failed" }>(
				"POST",
				`/api/sessions/${encodeURIComponent(sessionId)}/run-yourself/${encodeURIComponent(operationId)}/result`,
				input,
			);
		},
		async updateSession(id, input) {
			const body = await request<{ session: Session }>(
				"PATCH",
				`/api/sessions/${encodeURIComponent(id)}`,
				input,
			);
			return body.session;
		},
		async releaseWorktree(id, input) {
			const body = await request<{ session: Session }>(
				"POST",
				`/api/sessions/${encodeURIComponent(id)}/worktree/release`,
				input,
			);
			return body.session;
		},
		async discardWorktree(id, input) {
			return await request<{ session: Session; recoveryRef: string }>(
				"POST",
				`/api/sessions/${encodeURIComponent(id)}/worktree/discard`,
				input,
			);
		},
		async resolveApproval(id, input) {
			const body = await request<{ approval: Approval }>(
				"POST",
				`/api/approvals/${encodeURIComponent(id)}/resolve`,
				input,
			);
			return body.approval;
		},
		async sendMessage(id, input) {
			return await request<MessageReceipt>(
				"POST",
				`/api/sessions/${encodeURIComponent(id)}/messages`,
				input,
			);
		},
		async abortSession(id) {
			await request<{ aborted: true }>(
				"POST",
				`/api/sessions/${encodeURIComponent(id)}/abort`,
				{},
			);
		},
		async closeSession(id) {
			const body = await request<{ session: Session }>(
				"POST",
				`/api/sessions/${encodeURIComponent(id)}/close`,
				{},
			);
			return body.session;
		},
		async forkSession(id, input) {
			const body = await request<{ session: Session }>(
				"POST",
				`/api/sessions/${encodeURIComponent(id)}/fork`,
				input ?? {},
			);
			return body.session;
		},
		async updateTheme(input) {
			await request<unknown>("PUT", "/api/config/theme", input);
		},
		async openSessionEvents(sessionId, afterSeq, onEvent, signal) {
			const query = afterSeq === null ? "" : `?after=${afterSeq}`;
			await stream(
				`/api/sessions/${encodeURIComponent(sessionId)}/events${query}`,
				onEvent,
				signal,
			);
		},
		async openApprovalEvents(onEvent, signal) {
			await stream("/api/approvals/events", onEvent, signal);
		},
		async openDaemonEvents(onEvent, signal) {
			await stream("/api/events", onEvent, signal);
		},
	};
}

export function requestId(prefix: string): string {
	const random = Math.random().toString(36).slice(2, 10);
	return `${prefix}-${Date.now()}-${random}`;
}
