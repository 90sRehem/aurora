import { timingSafeEqual } from "node:crypto";
import { AppError, errorBody, sanitizeMessage } from "../errors";

export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE";

export type IssueLike = {
	readonly path?: readonly PropertyKey[];
	readonly keys?: readonly string[];
	readonly message?: string;
	readonly code?: string;
};

export type BodySchema<T = unknown> = {
	safeParse(input: unknown):
		| { readonly success: true; readonly data: T }
		| {
				readonly success: false;
				readonly error: { readonly issues: readonly IssueLike[] };
		  };
};

export type RouteContext = {
	readonly request: Request;
	readonly params: Readonly<Record<string, string>>;
	readonly url: URL;
	readonly body: unknown;
};

export type RouteHandler = (context: RouteContext) => Response | Promise<Response>;

export type RouteDefinition = {
	readonly method: HttpMethod;
	readonly path: string;
	readonly auth?: boolean;
	readonly mutating?: boolean;
	readonly exemptFromAdmission?: boolean;
	readonly bodySchema?: BodySchema;
	readonly handler: RouteHandler;
};

export type HttpGuard = {
	readonly allowedHosts: readonly string[];
	readonly allowedOrigins: readonly string[];
};

export type AdmissionTicket = {
	release(): void;
};

export type AdmissionGate = {
	admit(): AdmissionTicket | null;
	isOpen(): boolean;
	close(): void;
	registerProbe(name: string, probe: () => number): () => void;
	probeValue(name: string): number;
	activeTickets(): number;
	activeRuns(): number;
	waitForTickets(deadlineMs: number): Promise<boolean>;
};

export function createAdmissionGate(): AdmissionGate {
	let open = true;
	let tickets = 0;
	const probes = new Map<string, () => number>();
	const releaseWaiters = new Set<() => void>();

	function notify(): void {
		for (const waiter of Array.from(releaseWaiters)) {
			waiter();
		}
	}

	function probeSum(name?: string): number {
		let total = 0;
		for (const [probeName, probe] of probes) {
			if (name !== undefined && probeName !== name) {
				continue;
			}
			const value = probe();
			if (Number.isFinite(value) && value > 0) {
				total += Math.floor(value);
			}
		}
		return total;
	}

	return {
		admit() {
			if (!open) {
				return null;
			}
			tickets += 1;
			let released = false;
			return {
				release() {
					if (released) {
						return;
					}
					released = true;
					tickets -= 1;
					notify();
				},
			};
		},
		isOpen() {
			return open;
		},
		close() {
			open = false;
		},
		registerProbe(name, probe) {
			probes.set(name, probe);
			return () => {
				if (probes.get(name) === probe) {
					probes.delete(name);
				}
			};
		},
		probeValue(name) {
			return probeSum(name);
		},
		activeTickets() {
			return tickets;
		},
		activeRuns() {
			return probeSum() + tickets;
		},
		async waitForTickets(deadlineMs) {
			if (tickets === 0) {
				return true;
			}
			const remaining = Math.max(0, deadlineMs - Date.now());
			return await new Promise<boolean>((resolve) => {
				let settled = false;
				const finish = (value: boolean): void => {
					if (settled) {
						return;
					}
					settled = true;
					clearTimeout(timer);
					releaseWaiters.delete(check);
					resolve(value);
				};
				const check = (): void => {
					if (tickets === 0) {
						finish(true);
					}
				};
				const timer = setTimeout(() => finish(tickets === 0), remaining);
				releaseWaiters.add(check);
				check();
			});
		},
	};
}

export type RequestHandlerOptions = {
	readonly guard: HttpGuard;
	readonly gate: AdmissionGate;
	readonly token: string;
	readonly routes: readonly RouteDefinition[];
	readonly onError?: (error: unknown) => void;
};

export type RequestHandler = (request: Request) => Promise<Response>;

export const MAX_BODY_BYTES = 65536;

export function jsonResponse(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json; charset=utf-8" },
	});
}

export function errorResponse(
	status: number,
	code: string,
	message: string,
	details: Record<string, unknown> = {},
): Response {
	return jsonResponse(status, errorBody(code, message, details));
}

function shapeIssues(issues: readonly IssueLike[]): Array<{ path: string; message: string }> {
	const shaped: Array<{ path: string; message: string }> = [];
	for (const issue of issues) {
		const parts = (issue.path ?? []).map((part) => String(part));
		const message = sanitizeMessage(issue.message ?? "Invalid value.");
		if (issue.code === "unrecognized_keys" && Array.isArray(issue.keys)) {
			for (const key of issue.keys) {
				shaped.push({ path: [...parts, key].join("."), message });
			}
			continue;
		}
		shaped.push({ path: parts.join("."), message });
	}
	return shaped;
}

function bearerMatches(request: Request, token: string): boolean {
	const header = request.headers.get("authorization");
	if (header === null) {
		return false;
	}
	const expected = `Bearer ${token}`;
	const actualBuffer = Buffer.from(header, "utf8");
	const expectedBuffer = Buffer.from(expected, "utf8");
	if (actualBuffer.length !== expectedBuffer.length) {
		return false;
	}
	return timingSafeEqual(actualBuffer, expectedBuffer);
}

function contentTypeAllowed(request: Request): boolean {
	const header = request.headers.get("content-type");
	if (header === null) {
		return false;
	}
	return /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(header.trim());
}

function matchPath(
	pattern: string,
	pathname: string,
): Record<string, string> | null {
	const patternSegments = pattern.split("/").filter((segment) => segment !== "");
	const pathSegments = pathname.split("/").filter((segment) => segment !== "");
	if (patternSegments.length !== pathSegments.length) {
		return null;
	}
	const params: Record<string, string> = {};
	for (let index = 0; index < patternSegments.length; index += 1) {
		const patternSegment = patternSegments[index] ?? "";
		const pathSegment = pathSegments[index] ?? "";
		if (patternSegment.startsWith(":")) {
			const name = patternSegment.slice(1);
			try {
				params[name] = decodeURIComponent(pathSegment);
			} catch {
				return null;
			}
			continue;
		}
		if (patternSegment !== pathSegment) {
			return null;
		}
	}
	return params;
}

export function createRequestHandler(options: RequestHandlerOptions): RequestHandler {
	const { guard, gate, token, routes } = options;
	const onError = options.onError ?? (() => {});

	return async function handleRequest(request: Request): Promise<Response> {
		const host = request.headers.get("host");
		if (host === null || !guard.allowedHosts.includes(host)) {
			return errorResponse(403, "forbidden_origin", "The Host header is not allowed.");
		}
		const origin = request.headers.get("origin");
		if (origin !== null && !guard.allowedOrigins.includes(origin)) {
			return errorResponse(403, "forbidden_origin", "The Origin header is not allowed.");
		}

		const url = new URL(request.url);
		let matchedRoute: RouteDefinition | null = null;
		let matchedParams: Record<string, string> | null = null;
		for (const route of routes) {
			if (route.method !== request.method) {
				continue;
			}
			const params = matchPath(route.path, url.pathname);
			if (params !== null) {
				matchedRoute = route;
				matchedParams = params;
				break;
			}
		}
		if (matchedRoute === null || matchedParams === null) {
			return errorResponse(404, "not_found", "The requested route was not found.");
		}

		if (matchedRoute.auth !== false && !bearerMatches(request, token)) {
			return errorResponse(401, "unauthorized", "A valid operator bearer token is required.");
		}

		const mutating = matchedRoute.mutating ?? matchedRoute.method !== "GET";
		let ticket: AdmissionTicket | null = null;
		if (mutating && matchedRoute.exemptFromAdmission !== true) {
			ticket = gate.admit();
			if (ticket === null) {
				return errorResponse(503, "daemon_stopping", "The daemon is stopping.");
			}
		}

		try {
			let body: unknown = undefined;
			if (matchedRoute.method === "POST" || matchedRoute.method === "PUT") {
				if (!contentTypeAllowed(request)) {
					return errorResponse(
						415,
						"unsupported_media_type",
						"Content-Type must be application/json.",
					);
				}
				const buffer = await request.arrayBuffer();
				if (buffer.byteLength > MAX_BODY_BYTES) {
					return errorResponse(413, "payload_too_large", "The request body is too large.");
				}
				let parsed: unknown;
				try {
					parsed = JSON.parse(new TextDecoder().decode(buffer));
				} catch {
					return errorResponse(400, "invalid_json", "The request body is not valid JSON.");
				}
				if (matchedRoute.bodySchema !== undefined) {
					const result = matchedRoute.bodySchema.safeParse(parsed);
					if (!result.success) {
						return errorResponse(400, "invalid_request", "The request body is invalid.", {
							issues: shapeIssues(result.error.issues),
						});
					}
					body = result.data;
				} else {
					body = parsed;
				}
			}

			const response = await matchedRoute.handler({
				request,
				params: matchedParams,
				url,
				body,
			});
			return response;
		} catch (error) {
			if (error instanceof AppError) {
				return errorResponse(error.httpStatus, error.code, error.message, error.details);
			}
			onError(error);
			return errorResponse(500, "internal", "An internal error occurred.");
		} finally {
			ticket?.release();
		}
	};
}
