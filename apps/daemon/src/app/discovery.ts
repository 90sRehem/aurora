import {
	chmodSync,
	closeSync,
	constants as fsConstants,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DiscoveryRecordSchema, type DiscoveryRecord } from "@aurora/contracts";
import { acquireExclusiveLock, type ExclusiveLock } from "../shared/store";

export type ProfileLock = ExclusiveLock;

export function ensureProfileDir(dataDir: string): string {
	mkdirSync(dataDir, { recursive: true, mode: 0o700 });
	const profileDir = realpathSync(dataDir);
	chmodSync(profileDir, 0o700);
	return profileDir;
}

export function acquireProfileLock(profileDir: string): ProfileLock | null {
	return acquireExclusiveLock(join(profileDir, "daemon.lock"));
}

export function publishDiscovery(profileDir: string, record: DiscoveryRecord): string {
	const target = join(profileDir, "daemon.json");
	const temp = join(profileDir, `.daemon.json.${record.instanceId}.tmp`);
	const payload = JSON.stringify(record);
	let fd: number | null = null;
	try {
		fd = openSync(
			temp,
			fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
			0o600,
		);
		writeFileSync(fd, payload, "utf8");
		fsyncSync(fd);
		closeSync(fd);
		fd = null;
		renameSync(temp, target);
		const dirFd = openSync(profileDir, "r");
		try {
			fsyncSync(dirFd);
		} finally {
			closeSync(dirFd);
		}
		return target;
	} catch (error) {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				// Keep the original failure.
			}
		}
		try {
			unlinkSync(temp);
		} catch {
			// The temp file may not exist.
		}
		throw error;
	}
}

export function removeOwnDiscovery(profileDir: string, instanceId: string): void {
	const target = join(profileDir, "daemon.json");
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(target, "utf8"));
	} catch {
		return;
	}
	const result = DiscoveryRecordSchema.safeParse(parsed);
	if (!result.success || result.data.instanceId !== instanceId) {
		return;
	}
	try {
		unlinkSync(target);
	} catch {
		// Another actor may already have removed it; the lock is released afterwards.
	}
}
