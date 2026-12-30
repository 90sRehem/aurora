import type { ConfigView } from "@aurora/contracts";
import { AppError } from "../../shared/errors";
import type { RouteDefinition } from "../../shared/http";
import type { Redactor } from "../../shared/redaction";
import {
	jsonSseFrame,
	type SseHub,
	type SseInitialSource,
	type SsePublishedEvent,
} from "../../shared/sse";

export type DaemonEventsDeps = {
	readonly hub: SseHub;
	readonly redactor: Redactor;
	readonly getConfig: () => ConfigView;
	readonly getSessionsSnapshot: () => readonly unknown[];
	readonly countPendingApprovals: () => number;
};

function redactConfig(config: ConfigView, redactor: Redactor): ConfigView {
	return {
		...config,
		errors: config.errors.map((error) => ({
			...error,
			message: redactor.redact(error.message),
		})),
	};
}

export function createDaemonEventsRoute(deps: DaemonEventsDeps): RouteDefinition {
	return {
		method: "GET",
		path: "/api/events",
		mutating: false,
		stream: true,
		allowedDetails: [],
		handler: ({ url, request }) => {
			for (const key of url.searchParams.keys()) {
				if (key !== "") {
					throw new AppError(
						"invalid_query",
						"The events stream accepts no query parameters.",
						400,
					);
				}
			}
			const channel = deps.hub.acquire("daemon");
			let attached = false;
			const early: SsePublishedEvent[] = [];
			const unsubscribe = deps.hub.subscribe("daemon", (event) => {
				if (!attached) {
					early.push(event);
					return;
				}
				channel.enqueuePublished(event);
			});
			channel.setUnsubscribe(unsubscribe);
			try {
				const config = redactConfig(deps.getConfig(), deps.redactor);
				const snapshot = {
					config,
					sessions: deps.getSessionsSnapshot(),
					pendingCount: deps.countPendingApprovals(),
				};
				let snapshotSent = false;
				const source: SseInitialSource = {
					next() {
						if (snapshotSent) {
							return null;
						}
						snapshotSent = true;
						return jsonSseFrame(deps.redactor, "snapshot", snapshot);
					},
				};
				channel.setInitialSource(source);
				attached = true;
				const snapshotRevision = config.revision;
				for (const event of early) {
					if (
						event.event === "config" &&
						typeof event.data === "object" &&
						event.data !== null &&
						typeof (event.data as { revision?: unknown }).revision === "number" &&
						(event.data as { revision: number }).revision <= snapshotRevision
					) {
						continue;
					}
					channel.enqueuePublished(event);
				}
				return channel.createResponse(request.signal);
			} catch (error) {
				attached = true;
				channel.cancel();
				throw error;
			}
		},
	};
}
