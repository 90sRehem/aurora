import type {
	Approval,
	ConfigView,
	HealthResponse,
	MessageReceipt,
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
	updateSession(id: string, input: UpdateSessionInput): Promise<Session>;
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
		async updateSession(id, input) {
			const body = await request<{ session: Session }>(
				"PATCH",
				`/api/sessions/${encodeURIComponent(id)}`,
				input,
			);
			return body.session;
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
