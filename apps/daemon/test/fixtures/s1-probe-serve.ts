import { resolveAuroraPaths } from "@aurora/runner";
import { resolveDaemonPort, startDaemon } from "../../src/app/daemon-lifecycle";

try {
	const paths = resolveAuroraPaths(process.env);
	const port = resolveDaemonPort(process.env);
	const daemon = startDaemon({
		paths,
		port,
		prepare: (context) => {
			context.admission.registerProbe("activeSessions", () => 1);
			return {};
		},
	});
	await daemon.whenStopped;
	process.exit(0);
} catch (error) {
	const code =
		typeof error === "object" && error !== null && "code" in error
			? String((error as { code: unknown }).code)
			: "startup_failed";
	const exitCode =
		typeof error === "object" && error !== null && "exitCode" in error
			? Number((error as { exitCode: unknown }).exitCode)
			: 1;
	const message = error instanceof Error ? error.message : String(error);
	process.stderr.write(`error ${code}: ${message}\n`);
	process.exit(Number.isInteger(exitCode) ? exitCode : 1);
}
