export {
	auditAuroraPath,
	nearestExistingAncestor,
	resolveAuroraPaths,
	type AuroraPaths,
	type PathAuditHook,
} from "./paths";
export {
	readDaemonDiscovery,
	type DiscoveryReadResult,
	type ReadDiscoveryOptions,
} from "./discovery";
export {
	ensureDaemon,
	type EnsureDaemonOptions,
	type EnsureDaemonResult,
} from "./ensure-daemon";
export { stopDaemon, type StopDaemonOptions, type StopDaemonResult } from "./stop-daemon";
export type RunnerPackage = "@aurora/runner";
