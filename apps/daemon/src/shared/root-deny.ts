import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

function realpathOrResolve(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

function isSameOrAncestor(ancestor: string, candidate: string): boolean {
	return ancestor === candidate || candidate.startsWith(`${ancestor}/`);
}

export function isDeniedRootPath(realRoot: string, profileDir: string): boolean {
	const realHome = realpathOrResolve(resolve(process.env.HOME ?? homedir()));
	const profileReal = realpathOrResolve(profileDir);
	if (realRoot === "/") return true;
	if (realRoot === realHome || isSameOrAncestor(realRoot, realHome)) return true;
	if (
		realRoot === profileReal ||
		isSameOrAncestor(realRoot, profileReal) ||
		isSameOrAncestor(profileReal, realRoot)
	) {
		return true;
	}
	for (const sensitive of [
		join(realHome, ".ssh"),
		join(realHome, ".aws"),
		join(realHome, ".gnupg"),
		join(realHome, ".pi"),
		join(realHome, ".config", "aurora"),
	]) {
		if (isSameOrAncestor(realRoot, sensitive) || isSameOrAncestor(sensitive, realRoot)) {
			return true;
		}
	}
	return false;
}
