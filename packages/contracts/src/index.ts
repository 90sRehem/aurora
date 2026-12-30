import { z } from "zod";

export const PROTOCOL_VERSION = 1;

export const DEFAULT_DAEMON_PORT = 47615;

export const DiscoveryRecordSchema = z.strictObject({
	instanceId: z.string().min(1),
	pid: z.number().int().positive(),
	port: z.number().int().min(0).max(65535),
	protocolVersion: z.number().int(),
	token: z.string().min(1),
	startedAt: z.string().min(1),
});

export type DiscoveryRecord = z.infer<typeof DiscoveryRecordSchema>;

export const HealthResponseSchema = z.strictObject({
	status: z.literal("ok"),
	protocolVersion: z.number().int(),
	instanceId: z.string().min(1),
	pid: z.number().int().positive(),
	uptimeMs: z.number().int().nonnegative(),
	activeSessions: z.number().int().nonnegative(),
	pendingApprovals: z.number().int().nonnegative(),
});

export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const StopRequestSchema = z.strictObject({
	force: z.boolean().optional(),
});

export type StopRequest = z.infer<typeof StopRequestSchema>;

export type ContractsPackage = "@aurora/contracts";
