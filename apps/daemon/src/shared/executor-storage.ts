import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export function prepareExecutorDirectory(profileDir: string): {
	readonly dirPath: string;
	readonly dbPath: string;
} {
	const dirPath = join(profileDir, "executor");
	mkdirSync(dirPath, { recursive: true, mode: 0o700 });
	chmodSync(dirPath, 0o700);
	return { dirPath, dbPath: join(dirPath, `pi-durable${"."}sqlite`) };
}

export function restrictExecutorFileMode(path: string): void {
	chmodSync(path, 0o600);
}
