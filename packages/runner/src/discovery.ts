import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DiscoveryRecordSchema, type DiscoveryRecord } from "@aurora/contracts";

export type DiscoveryReadResult =
	| { readonly status: "ok"; readonly record: DiscoveryRecord }
	| { readonly status: "missing" }
	| { readonly status: "insecure"; readonly reason: string }
	| { readonly status: "invalid"; readonly reason: string };

export type ReadDiscoveryOptions = {
	readonly ownerUid?: number;
};

export function readDaemonDiscovery(
	profileDir: string,
	options: ReadDiscoveryOptions = {},
): DiscoveryReadResult {
	const path = join(profileDir, "daemon.json");
	let stats;
	try {
		stats = lstatSync(path);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") {
			return { status: "missing" };
		}
		throw error;
	}

	if (!stats.isFile()) {
		return { status: "insecure", reason: "discovery_not_regular_file" };
	}
	const ownerUid =
		options.ownerUid ?? (typeof process.getuid === "function" ? process.getuid() : -1);
	if (stats.uid !== ownerUid) {
		return { status: "insecure", reason: "discovery_wrong_owner" };
	}
	if ((stats.mode & 0o077) !== 0) {
		return { status: "insecure", reason: "discovery_mode_insecure" };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return { status: "invalid", reason: "discovery_unreadable" };
	}
	const result = DiscoveryRecordSchema.safeParse(parsed);
	if (!result.success) {
		return { status: "invalid", reason: "discovery_malformed" };
	}
	return { status: "ok", record: result.data };
}
